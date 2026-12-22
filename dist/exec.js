// src/exec.ts
import { closeSync, mkdtempSync, openSync, writeSync } from "node:fs";
import { join, posix } from "node:path";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { formatSize, truncateHead, truncateTail } from "./truncate.js";
import { MIN_MODEL_OUTPUT_BYTES } from "./catalog.js";
import { quote } from "./shell.js";
var OUTPUT_FOOTER_RESERVE_BYTES = 512;
var DEFAULT_REMOTE_TIMEOUT_SECONDS = 30;
var REMOTE_SEARCH_TIMEOUT_SECONDS = 60;
var MAX_REMOTE_TIMEOUT_SECONDS = 2147483647 / 1e3;
function parseRemoteTimeout(value) {
  const seconds = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_REMOTE_TIMEOUT_SECONDS) {
    throw new Error(`Timeout must be a positive number no greater than ${MAX_REMOTE_TIMEOUT_SECONDS} seconds`);
  }
  return seconds;
}
function withRemoteTimeout(command, timeoutSeconds) {
  return `timeout --signal=TERM --kill-after=5s ${timeoutSeconds}s bash -lc ${quote(command)}`;
}
function remoteCommandLine(command, timeoutSeconds, cwd, options = {}) {
  return `${cwd === void 0 ? "" : `cd -- ${quote(cwd)} && `}exec ${withRemoteTimeout(command, timeoutSeconds)}${options.mergeStderr ? " 2>&1" : ""}`;
}
function createOutputFile() {
  const outputDir = mkdtempSync(join(tmpdir(), "pi-ssh-remote-output-"));
  const path = join(outputDir, "output.log");
  return { path, fd: openSync(path, "w", 384) };
}
function saveOutput(output) {
  const file = createOutputFile();
  try {
    writeSync(file.fd, output);
  } finally {
    closeSync(file.fd);
  }
  return file.path;
}
var RemoteExecAccumulator = class {
  chunks = [];
  tail = Buffer.alloc(0);
  stderrTail = Buffer.alloc(0);
  outputFile;
  totalBytes = 0;
  newlineCount = 0;
  lastByte;
  maxLines;
  maxBytes;
  constructor(maxLines, maxBytes) {
    this.maxLines = maxLines;
    this.maxBytes = maxBytes;
  }
  append(chunk) {
    if (!chunk.length) return;
    this.totalBytes += chunk.length;
    for (const byte of chunk) if (byte === 10) this.newlineCount++;
    this.lastByte = chunk[chunk.length - 1];
    if (!this.outputFile && this.totalBytes > this.maxBytes) {
      this.outputFile = createOutputFile();
      for (const previous of this.chunks) writeSync(this.outputFile.fd, previous);
      this.chunks = [];
    }
    if (this.outputFile) writeSync(this.outputFile.fd, chunk);
    else this.chunks.push(chunk);
    this.tail = Buffer.concat([this.tail, chunk]);
    const tailBytes = this.maxBytes + OUTPUT_FOOTER_RESERVE_BYTES + 4096;
    if (this.tail.length > tailBytes) this.tail = this.tail.subarray(this.tail.length - tailBytes);
  }
  appendStderr(chunk) {
    this.stderrTail = Buffer.concat([this.stderrTail, chunk]);
    if (this.stderrTail.length > this.maxBytes) this.stderrTail = this.stderrTail.subarray(this.stderrTail.length - this.maxBytes);
  }
  ensureOutputFile() {
    if (!this.outputFile) {
      this.outputFile = createOutputFile();
      for (const chunk of this.chunks) writeSync(this.outputFile.fd, chunk);
      this.chunks = [];
    }
    return this.outputFile.path;
  }
  finish() {
    const totalLines = this.totalBytes ? this.newlineCount + (this.lastByte === 10 ? 0 : 1) : 0;
    const source = this.outputFile ? this.tail.toString("utf8") : Buffer.concat(this.chunks).toString("utf8");
    const contentBudget = Math.max(1, this.maxBytes - OUTPUT_FOOTER_RESERVE_BYTES);
    const base = truncateTail(source, { maxLines: this.maxLines, maxBytes: contentBudget });
    const truncated = this.totalBytes > contentBudget || totalLines > this.maxLines || base.truncated;
    const truncation = {
      ...base,
      truncated,
      totalLines,
      totalBytes: this.totalBytes,
      maxLines: this.maxLines,
      maxBytes: this.maxBytes
    };
    const content = base.content || "Remote command completed.";
    let fullOutputPath;
    let text = content;
    if (truncated) {
      fullOutputPath = this.ensureOutputFile();
      const startLine = Math.max(1, totalLines - base.outputLines + 1);
      text += `

[Showing lines ${startLine}-${totalLines} of ${totalLines} (${formatSize(this.maxBytes)} model-output limit). Full output: ${fullOutputPath}]`;
    }
    this.close();
    return { text, content, truncation, fullOutputPath };
  }
  errorMessage() {
    return this.stderrTail.toString("utf8").trim();
  }
  close() {
    if (!this.outputFile) return;
    const file = this.outputFile;
    this.outputFile = void 0;
    closeSync(file.fd);
  }
};
function execRemote(client, command, allowFailure = false, timeoutSeconds = DEFAULT_REMOTE_TIMEOUT_SECONDS) {
  const resolvedTimeout = parseRemoteTimeout(timeoutSeconds);
  return new Promise((resolve, reject) => {
    client.exec(remoteCommandLine(command, resolvedTimeout), (error, stream) => {
      if (error) return reject(error);
      const stdout = [];
      const stderr = [];
      let locallyTimedOut = false;
      const timer = setTimeout(() => {
        locallyTimedOut = true;
        stopRemoteProcess(stream);
      }, (resolvedTimeout + 8) * 1e3);
      const cleanup = () => clearTimeout(timer);
      stream.on("data", (chunk) => stdout.push(chunk));
      stream.stderr.on("data", (chunk) => stderr.push(chunk));
      stream.once("error", (streamError) => {
        cleanup();
        reject(streamError);
      });
      stream.on("close", (code) => {
        cleanup();
        if (locallyTimedOut || code === 124 || code === 137) reject(new Error(`Remote command timed out after ${resolvedTimeout} seconds`));
        else if (!allowFailure && code !== 0) reject(new Error(Buffer.concat(stderr).toString().trim() || `Remote command exited with code ${code}`));
        else resolve(Buffer.concat(stdout));
      });
    });
  });
}
var abortedError = () => new Error("aborted");
function untilAborted(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortedError());
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortedError());
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      }
    );
  });
}
function openAbortableExec(client, command, signal) {
  if (signal?.aborted) return Promise.reject(abortedError());
  return untilAborted(new Promise((resolve, reject) => client.exec(command, (error, stream) => {
    if (error) return reject(error);
    if (signal?.aborted) {
      try {
        stream.close();
      } catch {
      }
      return reject(abortedError());
    }
    resolve(stream);
  })), signal);
}
function stopRemoteProcess(stream) {
  try {
    stream.signal("TERM");
  } catch {
  }
  try {
    stream.close();
  } catch {
  }
}
function runExecChannel(stream, timeoutSeconds, onStdout, onStderr, signal) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stopRemoteProcess(stream);
    }, (timeoutSeconds + 8) * 1e3);
    const settle = (finish) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      stream.off("data", onStdout);
      stream.stderr.off("data", onStderr);
      finish();
    };
    const abort = () => {
      stopRemoteProcess(stream);
      settle(() => reject(abortedError()));
    };
    stream.on("data", onStdout);
    stream.stderr.on("data", onStderr);
    stream.once("error", (error) => settle(() => reject(error)));
    stream.on("close", (code) => settle(() => signal?.aborted ? reject(abortedError()) : resolve({ code, timedOut })));
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}
async function execRemoteLimited(client, command, timeoutSeconds, maxLines, maxBytes, signal, cwd) {
  const resolvedTimeout = parseRemoteTimeout(timeoutSeconds);
  const stream = await openAbortableExec(client, remoteCommandLine(command, resolvedTimeout, cwd), signal);
  const accumulator = new RemoteExecAccumulator(maxLines, maxBytes);
  let result;
  try {
    result = await runExecChannel(
      stream,
      resolvedTimeout,
      (chunk) => accumulator.append(chunk),
      (chunk) => accumulator.appendStderr(chunk),
      signal
    );
  } catch (error) {
    accumulator.close();
    throw error;
  }
  const { code, timedOut } = result;
  if (timedOut || code === 124 || code === 137) {
    accumulator.close();
    throw new Error(`Remote command timed out after ${resolvedTimeout} seconds`);
  }
  if (code !== 0) {
    const message = accumulator.errorMessage() || `Remote command exited with code ${code}`;
    accumulator.close();
    throw new Error(message);
  }
  return accumulator.finish();
}
function getSftp(client) {
  return new Promise((resolve, reject) => client.sftp((error, sftp) => error ? reject(error) : resolve(sftp)));
}
async function withSftp(client, operation) {
  const sftp = await getSftp(client);
  try {
    return await operation(sftp);
  } finally {
    sftp.end();
  }
}
var sftpCall = (start) => new Promise((resolve, reject) => start((error, result) => error ? reject(error) : resolve(result)));
var remoteTempPath = (target) => posix.join(posix.dirname(target), `.${posix.basename(target)}.pi-tmp-${randomBytes(6).toString("hex")}`);
async function renameOverRemote(client, sftp, temp, target) {
  try {
    await sftpCall((done) => sftp.ext_openssh_rename(temp, target, done));
  } catch (error) {
    if (!/does not support/i.test(error.message)) throw error;
    await execRemote(client, `mv -f -- ${quote(temp)} ${quote(target)}`);
  }
}
async function writeRemoteFileAtomic(client, sftp, target, content) {
  const writeInPlace = () => sftpCall((done) => sftp.writeFile(target, content, done));
  let mode;
  try {
    const attrs = await sftpCall((done) => sftp.lstat(target, done));
    if ((attrs.mode & 61440) !== 32768) return writeInPlace();
    mode = attrs.mode & 4095;
  } catch {
  }
  const temp = remoteTempPath(target);
  const tempOptions = mode === void 0 ? { mode: 438 } : { mode: 384 };
  try {
    await sftpCall((done) => sftp.writeFile(temp, content, tempOptions, done));
  } catch (error) {
    await sftpCall((done) => sftp.unlink(temp, done)).catch(() => {
    });
    if (error.code === 3) return writeInPlace();
    throw error;
  }
  try {
    if (mode !== void 0) await sftpCall((done) => sftp.chmod(temp, mode, done));
    await renameOverRemote(client, sftp, temp, target);
  } catch (error) {
    await sftpCall((done) => sftp.unlink(temp, done)).catch(() => {
    });
    throw error;
  }
}
function isReconnectable(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /channel open failure|open failed|not connected|no response|econnreset|econnrefused|etimedout|ehostunreach|epipe|connection (?:lost|closed)|socket.*closed|client is not connected/i.test(message);
}
var isDirectoryMode = (mode) => (mode & 61440) === 16384;
var sftpStat = (sftp, path) => sftpCall((done) => sftp.stat(path, done));
var missingAsFalse = (error) => {
  if (error?.code === 2) return false;
  throw error;
};
function limitRemoteToolResult(result, kind, limits, budget, startLine = 1, requestedMaxLines) {
  const configuredMaxBytes = kind === "exec" ? limits.execMaxBytes : limits.readMaxBytes;
  const configuredMaxLines = kind === "exec" ? limits.execMaxLines : limits.readMaxLines;
  const maxLines = Math.min(configuredMaxLines, requestedMaxLines ?? configuredMaxLines);
  const remaining = budget ? Math.max(0, limits.turnMaxBytes - budget.used) : Infinity;
  if (remaining < MIN_MODEL_OUTPUT_BYTES) {
    const text2 = `[Remote tool output omitted because this turn has used its ${formatSize(limits.turnMaxBytes)} model-output budget. Run a narrower follow-up command.]`;
    if (budget) budget.used += Buffer.byteLength(text2, "utf8");
    return { ...result, content: [{ type: "text", text: text2 }], details: { ...result.details ?? {}, turnBudgetExceeded: true } };
  }
  const maxBytes = Math.min(configuredMaxBytes, remaining);
  const textIndex = result.content?.findIndex((item) => item.type === "text") ?? -1;
  if (textIndex < 0) return result;
  const original = result.content[textIndex].text ?? "";
  const reserveBytes = result.details?.modelLimited ? 0 : OUTPUT_FOOTER_RESERVE_BYTES;
  const contentBudget = Math.max(1, maxBytes - reserveBytes);
  const truncation = kind === "exec" ? truncateTail(original, { maxLines, maxBytes: contentBudget }) : truncateHead(original, { maxLines, maxBytes: contentBudget });
  let text = truncation.content;
  let fullOutputPath = result.details?.fullOutputPath;
  if (truncation.firstLineExceedsLimit) {
    text = `[Line ${startLine} exceeds the ${formatSize(maxBytes)} remote read limit. Use bash with sed/head -c to inspect a bounded fragment.]`;
  } else if (truncation.truncated) {
    if (kind === "search") {
      text += `

[Showing first ${truncation.outputLines} lines (${formatSize(maxBytes)} remote output limit). Narrow the pattern or path.]`;
    } else if (kind === "read") {
      const nextOffset = startLine + truncation.outputLines;
      text += `

[Showing ${truncation.outputLines} lines (${formatSize(maxBytes)} remote read limit). Use offset=${nextOffset} to continue.]`;
    } else {
      fullOutputPath ??= saveOutput(original);
      text += `

[Showing the last ${truncation.outputLines} lines (${formatSize(maxBytes)} remote exec limit). Full output: ${fullOutputPath}]`;
    }
  }
  const content = [...result.content];
  content[textIndex] = { ...content[textIndex], text: text || (kind === "exec" ? "Remote command completed." : "") };
  if (budget) budget.used += Buffer.byteLength(content[textIndex].text, "utf8");
  return {
    ...result,
    content,
    details: {
      ...result.details ?? {},
      ...truncation.truncated ? { truncation } : {},
      ...fullOutputPath ? { fullOutputPath } : {}
    }
  };
}
export {
  DEFAULT_REMOTE_TIMEOUT_SECONDS,
  MAX_REMOTE_TIMEOUT_SECONDS,
  OUTPUT_FOOTER_RESERVE_BYTES,
  REMOTE_SEARCH_TIMEOUT_SECONDS,
  RemoteExecAccumulator,
  abortedError,
  createOutputFile,
  execRemote,
  execRemoteLimited,
  getSftp,
  isDirectoryMode,
  isReconnectable,
  limitRemoteToolResult,
  missingAsFalse,
  openAbortableExec,
  parseRemoteTimeout,
  remoteCommandLine,
  remoteTempPath,
  renameOverRemote,
  runExecChannel,
  saveOutput,
  sftpCall,
  sftpStat,
  stopRemoteProcess,
  untilAborted,
  withRemoteTimeout,
  withSftp,
  writeRemoteFileAtomic
};
