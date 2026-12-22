// src/ssh/openssh.ts
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import sshSftp from "ssh2/lib/protocol/SFTP.js";
import { quote } from "../shell.js";
import { checkOpenSsh, defaultControlDir, ensureControlDir, sshConfigArgs, sshConfigFileFromEnv } from "./binary.js";
import { classifyLogin, SshLoginError } from "./login-errors.js";
import { SshLoginError as SshLoginError2 } from "./login-errors.js";
var { SFTP } = sshSftp;
var IDLE_PATTERN = /^\d+[smhdw]?$/;
var LOGIN_CHECK_TIMEOUT_MS = 8e3;
var CONNECTION_LOST = /Control socket|mux_client|mux_master|Connection to .* closed|Broken pipe|Connection reset|kex_exchange|client_loop|packet_write|Timeout, server/i;
var PID_MARKER = "ssh-remote-pid ";
var aborted = () => new Error("aborted");
var firstLine = (text) => text.split("\n").map((line) => line.trim()).find(Boolean) ?? text;
var fingerprintFromHex = (hex) => `SHA256:${Buffer.from(hex, "hex").toString("base64").replace(/=+$/, "")}`;
var defaultHelper = () => fileURLToPath(new URL("./askpass-helper.mjs", import.meta.url));
function createOpenSsh(options = {}) {
  const fromEnv = process.env.SSH_REMOTE_LOGIN_IDLE?.trim();
  const loginIdle = options.loginIdle || (fromEnv && !fromEnv.includes("${") ? fromEnv : "4h");
  if (!IDLE_PATTERN.test(loginIdle)) throw new Error(`Invalid login idle time "${loginIdle}"; use a number with an optional unit s, m, h, d or w (for example 4h)`);
  const configFile = options.sshConfigFile ?? sshConfigFileFromEnv();
  const defaultRoute = options.prompts ?? options.route ?? { kind: "none" };
  const promptTimeoutMs = options.promptTimeoutMs ?? 12e4;
  const cfg = sshConfigArgs(configFile);
  let controlDir;
  let privateDir;
  let wrapper;
  let attempts = 0;
  const logins = /* @__PURE__ */ new Map();
  const liveChildren = /* @__PURE__ */ new Set();
  const userAskpass = (() => {
    const own = process.env.SSH_REMOTE_USER_ASKPASS ?? process.env.SSH_ASKPASS;
    return own && basename(own) !== "ssh-remote-askpass" ? own : void 0;
  })();
  const ctlDir = () => controlDir ??= ensureControlDir(options.controlDir ?? defaultControlDir());
  const socketOf = (parsed) => join(ctlDir(), basename(parsed.controlPath));
  const hasSocket = (path) => {
    try {
      return statSync(path).isSocket();
    } catch {
      return false;
    }
  };
  function privateRoot() {
    if (privateDir) return privateDir;
    const dir = mkdtempSync(join(tmpdir(), "ssh-remote-"));
    privateDir = dir;
    const helper = options.askpassHelper ?? defaultHelper();
    wrapper = join(dir, "ssh-remote-askpass");
    writeFileSync(wrapper, `#!/bin/sh
exec ${quote(process.execPath)} ${quote(helper)} "$@"
`, { mode: 448 });
    process.once("exit", dispose);
    return dir;
  }
  function dispose() {
    if (privateDir) rmSync(privateDir, { recursive: true, force: true });
    privateDir = void 0;
  }
  function run(args, { env, signal, timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(aborted());
      const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"], detached: true, env: env ?? process.env });
      let stdout = "";
      let stderr = "";
      const timer = timeoutMs ? setTimeout(() => killGroup(child), timeoutMs) : void 0;
      const onAbort = () => {
        killGroup(child);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (signal?.aborted) reject(aborted());
        else resolve({ code, stdout, stderr });
      });
    });
  }
  const control = (parsed, op) => run([...cfg, "-O", op, "-o", `ControlPath=${socketOf(parsed)}`, ...parsed.args], { timeoutMs: LOGIN_CHECK_TIMEOUT_MS });
  async function loggedIn(parsed) {
    if (!hasSocket(socketOf(parsed))) return false;
    try {
      return (await control(parsed, "check")).code === 0;
    } catch {
      return false;
    }
  }
  function legacyFingerprint(parsed) {
    if (!options.legacyKnownHostsFile) return void 0;
    try {
      const hex = JSON.parse(readFileSync(options.legacyKnownHostsFile, "utf8"))?.[`${parsed.host}:${parsed.port}`];
      return typeof hex === "string" && /^[0-9a-f]+$/i.test(hex) ? fingerprintFromHex(hex) : void 0;
    } catch {
      return void 0;
    }
  }
  function serveUi(ui, path) {
    const server = createServer((socket) => {
      let buffer = "";
      socket.setEncoding("utf8");
      socket.on("error", () => {
      });
      socket.on("data", (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        const request = (() => {
          try {
            return JSON.parse(buffer.slice(0, newline));
          } catch {
            return {};
          }
        })();
        buffer = "";
        void (async () => {
          const prompt = String(request.prompt ?? "");
          const label = prompt.replace(/[\s:]+$/, "");
          try {
            if (request.kind === "hostkey") return await ui.confirm("Trust SSH host", prompt.trimEnd()) ? { answer: "yes" } : { declined: true };
            const answer = await ui.secret(label, request.kind === "passphrase" ? "private key passphrase" : "password");
            return answer === null || answer === void 0 || answer === "" ? { declined: true } : { answer };
          } catch {
            return { declined: true };
          }
        })().then((reply) => socket.end(`${JSON.stringify(reply)}
`));
      });
    });
    server.listen(path);
    return server;
  }
  function readPromptLog(file) {
    try {
      return readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  }
  async function startMaster(parsed, route, signal) {
    const socket = socketOf(parsed);
    const common = [
      ...cfg,
      "-o",
      "ControlMaster=auto",
      "-o",
      `ControlPath=${socket}`,
      "-o",
      `ControlPersist=${loginIdle}`,
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=3",
      "-o",
      "ConnectTimeout=30"
    ];
    const where = { label: parsed.label, knownHostsName: parsed.port === 22 ? parsed.host : `[${parsed.host}]:${parsed.port}` };
    if (route.kind === "terminal") {
      const code = await new Promise((resolve, reject) => {
        const child = spawn("ssh", [...common, ...parsed.args, "true"], { stdio: "inherit" });
        child.on("error", reject);
        child.on("close", resolve);
      });
      if (code !== 0 || !hasSocket(socket)) throw new SshLoginError({ ...where, reason: "other", detail: `ssh exited with code ${code} (see the messages above)` });
      return;
    }
    const root = privateRoot();
    const dir = join(root, `a${++attempts}`);
    mkdirSync(dir, { mode: 448 });
    const log = join(dir, "ssh.log");
    const promptLog = join(dir, "prompts.jsonl");
    let ipc;
    const env = {
      ...process.env,
      SSH_ASKPASS: wrapper,
      SSH_ASKPASS_REQUIRE: "force",
      SSH_REMOTE_PROMPT_LOG: promptLog,
      SSH_REMOTE_PROMPT_TIMEOUT_MS: String(promptTimeoutMs),
      SSH_REMOTE_PROMPT: "none"
    };
    delete env.SSH_REMOTE_TRUSTED_FINGERPRINT;
    if (userAskpass) env.SSH_REMOTE_USER_ASKPASS = userAskpass;
    const legacy = legacyFingerprint(parsed);
    if (legacy) env.SSH_REMOTE_TRUSTED_FINGERPRINT = legacy;
    if (route.kind === "desktop") env.SSH_REMOTE_PROMPT = "desktop";
    else if (route.kind === "ui") {
      const path = join(root, `ui${attempts}.sock`);
      ipc = serveUi(route.ui, path);
      env.SSH_REMOTE_PROMPT = `ipc:${path}`;
    }
    try {
      const child = spawn("ssh", ["-E", log, ...common, ...parsed.args, "true"], { stdio: "ignore", detached: true, env });
      const code = await new Promise((resolve, reject) => {
        const onAbort = () => {
          killGroup(child);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        child.on("error", (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        });
        child.on("close", (exit) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(exit);
        });
      });
      if (signal?.aborted) throw aborted();
      if (code === 0 && hasSocket(socket)) return;
      let text = "";
      try {
        text = readFileSync(log, "utf8");
      } catch {
      }
      throw classifyLogin(text, readPromptLog(promptLog), where);
    } finally {
      ipc?.close();
      rmSync(dir, { recursive: true, force: true });
      if (route.kind === "ui") rmSync(join(root, `ui${attempts}.sock`), { force: true });
    }
  }
  function killGroup(child) {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
      }
    }
  }
  const viaMaster = (parsed) => [
    ...cfg,
    "-o",
    "ControlMaster=no",
    "-o",
    `ControlPath=${socketOf(parsed)}`,
    "-o",
    "BatchMode=yes",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3"
  ];
  class ChildChannel extends Duplex {
    stderr = new PassThrough();
    child;
    owner;
    remotePid;
    termWanted = false;
    closing = false;
    expectMarker;
    pre = Buffer.alloc(0);
    errText = "";
    markerSeen = false;
    mode;
    killTimer;
    constructor(owner, child, mode) {
      super({ allowHalfOpen: true, emitClose: false, autoDestroy: false });
      this.owner = owner;
      this.child = child;
      this.mode = mode;
      this.expectMarker = mode === "exec";
      child.stdin.on("error", () => {
      });
      child.stdout.on("data", (chunk) => {
        if (!this.push(chunk)) child.stdout.pause();
      });
      child.stderr.on("data", (chunk) => this.onStderr(chunk));
      child.on("error", (error) => this.finish(null, error));
      child.on("close", (code, sig) => this.finish(code, void 0, sig));
    }
    _read() {
      this.child.stdout?.resume();
    }
    _write(chunk, _encoding, done) {
      if (!this.child.stdin || this.child.stdin.destroyed) return done();
      this.child.stdin.write(chunk, () => done());
    }
    _final(done) {
      try {
        this.child.stdin?.end();
      } catch {
      }
      done();
    }
    onStderr(chunk) {
      if (!this.expectMarker) {
        if (!this.markerSeen && this.errText.length < 8192) this.errText += chunk.toString("utf8");
        this.stderr.write(chunk);
        return;
      }
      this.pre = Buffer.concat([this.pre, chunk]);
      const at = this.pre.indexOf(PID_MARKER);
      const end = at < 0 ? -1 : this.pre.indexOf(10, at);
      if (at >= 0 && end >= 0) {
        this.expectMarker = false;
        this.markerSeen = true;
        this.remotePid = Number(this.pre.subarray(at + PID_MARKER.length, end).toString());
        this.errText += this.pre.subarray(0, at).toString("utf8");
        const rest = Buffer.concat([this.pre.subarray(0, at), this.pre.subarray(end + 1)]);
        this.pre = Buffer.alloc(0);
        if (rest.length) this.stderr.write(rest);
        if (this.termWanted) this.sendTerm();
      } else if (at < 0 && this.pre.length > 4096) {
        this.expectMarker = false;
        this.errText += this.pre.toString("utf8");
        this.stderr.write(this.pre);
        this.pre = Buffer.alloc(0);
      }
    }
    sendTerm() {
      if (this.remotePid === void 0 || !Number.isInteger(this.remotePid)) return;
      this.owner.fireAndForget(`kill -TERM ${this.remotePid}`);
      if (this.closing) this.killLocal();
    }
    signal(name) {
      if (name !== "TERM" || this.ended) return;
      this.termWanted = true;
      if (this.remotePid !== void 0) this.sendTerm();
    }
    close() {
      if (this.ended) return;
      this.closing = true;
      if (this.termWanted && this.remotePid === void 0 && this.expectMarker) {
        this.killTimer ??= setTimeout(() => this.killLocal(), 2e3);
        return;
      }
      this.killLocal();
    }
    killLocal() {
      clearTimeout(this.killTimer);
      this.killTimer = void 0;
      try {
        this.child.kill("SIGTERM");
      } catch {
      }
    }
    ended = false;
    finish(code, spawnError, sig) {
      if (this.ended) return;
      this.ended = true;
      clearTimeout(this.killTimer);
      if (this.pre.length) {
        this.errText += this.pre.toString("utf8");
        this.stderr.write(this.pre);
      }
      this.pre = Buffer.alloc(0);
      this.owner.untrack(this);
      this.push(null);
      void (async () => {
        const text = this.errText.trim();
        let exit = code;
        let failure = spawnError;
        if (!failure && code === 255 && !this.closing) {
          const lost = (detail) => new Error(`SSH connection lost: ${detail}`);
          if (!await this.owner.alive()) failure = lost(`the shared login for ${this.owner.label} ended${this.markerSeen ? " while the command was running" : ""}`);
          else if (!this.markerSeen && CONNECTION_LOST.test(text)) failure = lost(firstLine(text.split("\n").filter((l) => CONNECTION_LOST.test(l)).join("\n") || text));
          else if (!this.markerSeen && this.mode === "forward") failure = new Error(`SSH port forward failed: ${firstLine(text) || "ssh exited with code 255"}`);
        }
        if (failure || /Control socket connect\(/.test(text)) this.owner.noteLost(!await this.owner.alive() || /Control socket connect\(/.test(text));
        this.stderr.end();
        if (failure && this.listenerCount("error")) this.emit("error", failure);
        this.emit("close", exit ?? (sig ? null : code));
      })();
    }
  }
  class SharedClient {
    parsed;
    channels = /* @__PURE__ */ new Set();
    others = /* @__PURE__ */ new Set();
    listeners = /* @__PURE__ */ new Set();
    closed = false;
    socketPath;
    label;
    constructor(parsed) {
      this.parsed = parsed;
      this.socketPath = socketOf(parsed);
      this.label = parsed.label;
    }
    /** Whether the shared login still answers (its socket exists and the master responds). */
    alive() {
      return loggedIn(this.parsed);
    }
    untrack(channel) {
      this.channels.delete(channel);
    }
    emitClose() {
      for (const listener of [...this.listeners]) {
        this.listeners.delete(listener);
        try {
          listener();
        } catch {
        }
      }
    }
    /** The shared login ended under us: tell whoever pools this client (once). */
    noteLost(lost) {
      if (this.closed || !lost) return;
      this.closed = true;
      setImmediate(() => this.emitClose());
    }
    usable() {
      if (this.closed) return new Error("SSH client is not connected");
      if (!hasSocket(this.socketPath)) {
        this.closed = true;
        setImmediate(() => this.emitClose());
        return new Error(`SSH connection lost: the shared login for ${this.parsed.label} has ended`);
      }
      return void 0;
    }
    start(args, mode) {
      const child = spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"], detached: true, env: process.env });
      const channel = new ChildChannel(this, child, mode);
      this.channels.add(channel);
      return channel;
    }
    exec(command, cb) {
      const unusable = this.usable();
      if (unusable) return void setImmediate(() => cb(unusable, void 0));
      const inner = `printf '\\036ssh-remote-pid %d\\n' $$ >&2; ${command}`;
      const channel = this.start([...viaMaster(this.parsed), "-T", ...this.parsed.args, "--", `exec sh -c ${quote(inner)}`], "exec");
      setImmediate(() => cb(void 0, channel));
    }
    /** Runs a short command through the shared login without waiting for it (the TERM that stops a remote process). */
    fireAndForget(command) {
      if (!hasSocket(this.socketPath)) return;
      const child = spawn("ssh", [...viaMaster(this.parsed), "-T", ...this.parsed.args, "--", command], { stdio: "ignore", detached: true, env: process.env });
      child.on("error", () => {
      });
      child.unref();
    }
    forwardOut(_srcIP, _srcPort, dstHost, dstPort, cb) {
      const unusable = this.usable();
      if (unusable) return void setImmediate(() => cb(unusable, void 0));
      const host = dstHost.includes(":") && !dstHost.startsWith("[") ? `[${dstHost}]` : dstHost;
      const channel = this.start([...viaMaster(this.parsed), "-W", `${host}:${dstPort}`, ...this.parsed.args], "forward");
      setImmediate(() => cb(void 0, channel));
    }
    sftp(cb) {
      const unusable = this.usable();
      if (unusable) return void setImmediate(() => cb(unusable, void 0));
      const child = spawn("ssh", [...viaMaster(this.parsed), "-s", ...this.parsed.args, "sftp"], { stdio: ["pipe", "pipe", "pipe"], detached: true, env: process.env });
      this.others.add(child);
      let stderr = "";
      let ready = false;
      let settled = false;
      const settle = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        cb(error, value);
      };
      child.stdin.on("error", () => {
      });
      child.stderr.on("data", (chunk) => {
        if (stderr.length < 8192) stderr += chunk.toString("utf8");
      });
      const fakeClient = {
        _protocol: {
          _remoteIdentRaw: Buffer.from("SSH-2.0-OpenSSH_10.0"),
          channelData: (_id, data) => {
            child.stdin.write(data);
          },
          channelClose: () => {
            try {
              child.stdin.end();
            } catch {
            }
            setTimeout(() => {
              try {
                child.kill("SIGTERM");
              } catch {
              }
            }, 5e3).unref();
          }
        }
      };
      const info = {
        type: "sftp",
        incoming: { id: 0, window: 2 ** 31, packetSize: 32768, state: "open" },
        outgoing: { id: 0, window: 2 ** 31, packetSize: 32768, state: "open" }
      };
      const sftp = new SFTP(fakeClient, info, {});
      child.stdout.on("data", (chunk) => sftp.push(chunk));
      sftp.on("ready", () => {
        ready = true;
        settle(void 0, sftp);
      });
      sftp.on("error", (error) => settle(error));
      const readyTimer = setTimeout(() => {
        settle(new Error("SFTP session did not start within 30 seconds"));
        try {
          child.kill("SIGTERM");
        } catch {
        }
      }, 3e4);
      child.on("error", (error) => settle(error));
      child.on("close", (code) => {
        this.others.delete(child);
        info.outgoing.state = "closed";
        void (async () => {
          const text = stderr.trim();
          if (!ready) {
            const lost = code === 255 && (CONNECTION_LOST.test(text) || !await loggedIn(this.parsed));
            settle(new Error(lost ? `SSH connection lost: ${firstLine(text) || `the shared login for ${this.parsed.label} ended`}` : `SFTP could not start${text ? `: ${firstLine(text)}` : ` (ssh exited with code ${code})`}`));
            if (lost) this.noteLost(true);
          }
          sftp.push(null);
          sftp.emit("close");
        })();
      });
      sftp._init();
    }
    shutdown() {
      for (const channel of [...this.channels]) channel.close();
      for (const child of [...this.others]) {
        try {
          child.kill("SIGTERM");
        } catch {
        }
      }
      if (!this.closed) {
        this.closed = true;
        setImmediate(() => this.emitClose());
      }
    }
    end() {
      this.shutdown();
    }
    destroy() {
      this.shutdown();
    }
    on(_event, listener) {
      this.listeners.add(listener);
      return this;
    }
    once(event, listener) {
      return this.on(event, listener);
    }
    off(_event, listener) {
      this.listeners.delete(listener);
      return this;
    }
  }
  return {
    controlDir: ctlDir,
    loginIdle,
    socketPath: socketOf,
    userAskpass,
    /** Makes sure the shared login for `parsed` is up (asking the user through `route` when it is not) and returns a client on it. */
    async login(parsed, route = defaultRoute, signal) {
      checkOpenSsh();
      if (signal?.aborted) throw aborted();
      const key = socketOf(parsed);
      if (!await loggedIn(parsed)) {
        const inflight = logins.get(key);
        let attempt = inflight;
        if (!attempt) {
          attempt = startMaster(parsed, route, signal).finally(() => logins.delete(key));
          logins.set(key, attempt);
        }
        await attempt;
      }
      return new SharedClient(parsed);
    },
    /** True when the shared login is up. */
    isLoggedIn: loggedIn,
    /** Ends the shared login for this host (every session using it loses it). */
    async logout(parsed) {
      checkOpenSsh();
      if (!hasSocket(socketOf(parsed))) return false;
      return (await control(parsed, "exit").catch(() => ({ code: 1 }))).code === 0;
    },
    /** Ends every shared login in the control directory. */
    async logoutAll() {
      checkOpenSsh();
      let dir;
      try {
        dir = ctlDir();
      } catch {
        return 0;
      }
      let ended = 0;
      for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        const path = join(dir, name);
        if (!hasSocket(path)) continue;
        const result = await run(["-F", "/dev/null", "-O", "exit", "-o", `ControlPath=${path}`, "dummy"], { timeoutMs: LOGIN_CHECK_TIMEOUT_MS }).catch(() => ({ code: 1 }));
        if (result.code === 0) ended++;
      }
      return ended;
    },
    /** Removes this process's private askpass directory. Shared logins are not touched. */
    dispose
  };
}
export {
  SshLoginError2 as SshLoginError,
  createOpenSsh,
  fingerprintFromHex
};
