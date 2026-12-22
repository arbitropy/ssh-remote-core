// src/transfer.ts
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import * as nodePath from "node:path";
import { randomBytes } from "node:crypto";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { abortedError, renameOverRemote, sftpCall } from "./exec.js";
import { copyDirectoryMessage, copyTooLargeMessage, MAX_COPY_BYTES } from "./copy.js";
var CopyRefused = class extends Error {
};
var kindOfMode = (mode) => (mode & 61440) === 32768 ? "file" : (mode & 61440) === 16384 ? "directory" : "other";
var missing = (error) => error?.code === "ENOENT" || error?.code === 2;
async function resolveSidePath(side, cwd, input) {
  if (input === "~" || input.startsWith("~/")) return side.path.normalize(side.path.join(await side.home(), input.slice(1)));
  return side.path.isAbsolute(input) ? side.path.normalize(input) : side.path.normalize(side.path.join(cwd, input));
}
function localSide() {
  const describe = (s) => ({ kind: s.isFile() ? "file" : s.isDirectory() ? "directory" : "other", size: s.size, mode: s.mode });
  const absent = (error) => {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return void 0;
    throw error;
  };
  return {
    key: "local",
    path: nodePath,
    home: async () => homedir(),
    stat: (path) => stat(path).then(describe, absent),
    lstat: (path) => lstat(path).then(describe, absent),
    read: (path) => createReadStream(path),
    write: (path, mode) => createWriteStream(path, { flags: "wx", mode }),
    chmod: (path, mode) => chmod(path, mode),
    remove: (path) => unlink(path),
    move: async (temp, target, overwrite) => {
      if (!overwrite && await lstat(target).then(() => true, () => false)) throw new CopyRefused(`Destination already exists: ${target}`);
      await rename(temp, target);
    }
  };
}
function remoteSide(key, client, sftp) {
  const describe = (attrs) => ({ kind: kindOfMode(attrs.mode), size: Number(attrs.size), mode: attrs.mode });
  const absent = (error) => {
    if (missing(error)) return void 0;
    throw error;
  };
  return {
    key,
    path: nodePath.posix,
    home: () => sftpCall((done) => sftp.realpath(".", done)),
    stat: (path) => sftpCall((done) => sftp.stat(path, done)).then(describe, absent),
    lstat: (path) => sftpCall((done) => sftp.lstat(path, done)).then(describe, absent),
    read: (path) => sftp.createReadStream(path),
    write: (path, mode) => sftp.createWriteStream(path, { flags: "wx", mode }),
    chmod: (path, mode) => sftpCall((done) => sftp.chmod(path, mode, done)),
    remove: (path) => sftpCall((done) => sftp.unlink(path, done)),
    move: async (temp, target, overwrite) => {
      if (overwrite) return renameOverRemote(client, sftp, temp, target);
      try {
        await sftpCall((done) => sftp.rename(temp, target, done));
      } catch (error) {
        if (await sftpCall((done) => sftp.lstat(target, done)).then(() => true, () => false)) throw new CopyRefused(`Destination already exists: ${target}`);
        throw error;
      }
    }
  };
}
function watchClose(stream) {
  let closed = false;
  const event = new Promise((resolve) => stream.once("close", () => {
    closed = true;
    resolve();
  }));
  return (ms) => {
    if (closed) return Promise.resolve();
    let timer;
    return Promise.race([event, new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    })]).finally(() => clearTimeout(timer));
  };
}
async function copyFile(from, to, options) {
  const { signal, overwrite } = options;
  const maxBytes = options.maxBytes ?? MAX_COPY_BYTES;
  const size = options.formatSize ?? ((bytes) => `${bytes} bytes`);
  const checkAborted = () => {
    if (signal?.aborted) throw abortedError();
  };
  checkAborted();
  const source = await from.side.stat(from.path);
  if (!source) throw new CopyRefused(`Source not found: ${from.label}`);
  if (source.kind === "directory") throw new CopyRefused(copyDirectoryMessage(from.label));
  if (source.kind !== "file") throw new CopyRefused(`Source is not a regular file: ${from.label}`);
  if (source.size > maxBytes) throw new CopyRefused(copyTooLargeMessage(from.label, size(source.size), size(maxBytes)));
  if (from.side.key === to.side.key && from.path === to.path) throw new CopyRefused("Source and destination are the same file");
  const parent = to.side.path.dirname(to.path);
  const parentStat = await to.side.stat(parent);
  if (!parentStat) throw new CopyRefused(`Destination directory does not exist: ${parent}`);
  if (parentStat.kind !== "directory") throw new CopyRefused(`Destination parent is not a directory: ${parent}`);
  const existing = await to.side.lstat(to.path);
  if (existing?.kind === "directory") throw new CopyRefused(`Destination is a directory: ${to.label}. Give the full destination file path.`);
  if (existing && existing.kind !== "file") throw new CopyRefused(`Destination exists and is not a regular file: ${to.label}`);
  if (existing && !overwrite) throw new CopyRefused(`Destination already exists: ${to.label}. Pass overwrite=true (or --overwrite) to replace it.`);
  await options.beforeWrite?.(source.size);
  checkAborted();
  const temp = to.side.path.join(parent, `.${to.side.path.basename(to.path)}.pi-tmp-${randomBytes(6).toString("hex")}`);
  const tempMode = existing ? 384 : source.mode & 511;
  let copied = 0;
  const counter = new Transform({
    transform(chunk, _encoding, done) {
      copied += chunk.length;
      if (copied > maxBytes) return done(new CopyRefused(`${from.label} grew beyond the ${size(maxBytes)} copy limit while copying`));
      done(null, chunk);
    }
  });
  const reader = from.side.read(from.path);
  const writer = to.side.write(temp, tempMode);
  const waitClosed = watchClose(writer);
  try {
    await pipeline(reader, counter, writer, signal ? { signal } : {});
    await waitClosed(5e3);
    if (existing) await to.side.chmod(temp, existing.mode & 4095);
    checkAborted();
    await to.side.move(temp, to.path, overwrite);
    return copied;
  } catch (error) {
    reader.destroy();
    writer.destroy();
    await waitClosed(1500);
    await to.side.remove(temp).catch(() => {
    });
    if (signal?.aborted) throw abortedError();
    throw error;
  }
}
export {
  CopyRefused,
  copyFile,
  localSide,
  remoteSide,
  resolveSidePath
};
