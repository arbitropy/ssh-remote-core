// src/ssh/binary.ts
import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
var MIN_OPENSSH = { major: 8, minor: 4 };
var sshConfigFileFromEnv = () => process.env.SSH_REMOTE_SSH_CONFIG?.trim() || void 0;
var desktopPromptsAvailable = (env = process.env, platform = process.platform) => !/^(?:false|0)$/i.test(env.SSH_REMOTE_DESKTOP_PROMPTS?.trim() ?? "") && (platform === "darwin" || !!env.DISPLAY || !!env.WAYLAND_DISPLAY);
var sshConfigArgs = (file = sshConfigFileFromEnv()) => file ? ["-F", file] : [];
var checkedVersion;
function checkOpenSsh() {
  if (checkedVersion) return checkedVersion;
  const result = spawnSync("ssh", ["-V"], { encoding: "utf8", timeout: 1e4, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw new Error(`ssh-remote needs the OpenSSH client (ssh) on PATH: ${result.error.message}`);
  const text = `${result.stderr}${result.stdout}`.trim().split("\n")[0] ?? "";
  const match = /OpenSSH_(\d+)\.(\d+)/.exec(text);
  if (!match) throw new Error(`ssh-remote needs OpenSSH ${MIN_OPENSSH.major}.${MIN_OPENSSH.minor} or newer (found ${text || "unknown ssh"})`);
  const [major, minor] = [Number(match[1]), Number(match[2])];
  if (major < MIN_OPENSSH.major || major === MIN_OPENSSH.major && minor < MIN_OPENSSH.minor) {
    throw new Error(`ssh-remote needs OpenSSH ${MIN_OPENSSH.major}.${MIN_OPENSSH.minor} or newer (found ${text})`);
  }
  return checkedVersion = text;
}
function defaultControlDir() {
  const runtime = process.env.XDG_RUNTIME_DIR?.trim();
  return runtime ? join(runtime, "ssh-remote") : join("/tmp", `ssh-remote-${process.getuid?.() ?? "user"}`);
}
function ensureControlDir(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 448 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  if (!stat.isDirectory()) throw new Error(`SSH control directory ${dir} is not a directory`);
  if (uid !== void 0 && stat.uid !== uid) throw new Error(`SSH control directory ${dir} is owned by another user; refusing to use it`);
  if ((stat.mode & 63) !== 0) {
    throw new Error(`SSH control directory ${dir} is accessible by other users (mode ${(stat.mode & 511).toString(8)}); run chmod 700 on it or remove it`);
  }
  try {
    chmodSync(dir, 448);
  } catch {
  }
  return dir;
}
function resolveWithSshG(args, controlDir, configFile) {
  checkOpenSsh();
  const result = spawnSync("ssh", ["-G", ...sshConfigArgs(configFile), "-o", `ControlPath=${controlDir}/%C`, ...args], {
    encoding: "utf8",
    timeout: 15e3,
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (result.error) throw new Error(`ssh could not resolve the host: ${result.error.message}`);
  if (result.status !== 0) {
    const reason = result.stderr.split("\n").map((line) => line.trim()).filter((line) => line && !/^Pseudo-terminal/.test(line))[0];
    throw new Error(`ssh could not resolve the host${reason ? `: ${reason}` : ""}`);
  }
  const values = /* @__PURE__ */ new Map();
  for (const line of result.stdout.split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0 && !values.has(line.slice(0, space))) values.set(line.slice(0, space), line.slice(space + 1).trim());
  }
  const host = values.get("hostname");
  const username = values.get("user");
  const port = Number(values.get("port"));
  const controlPath = values.get("controlpath");
  if (!host || !username || !Number.isInteger(port) || port < 1 || port > 65535 || !controlPath || controlPath === "none") throw new Error("Invalid SSH host, username or port");
  const proxyJump = values.get("proxyjump");
  return { host, username, port, controlPath, ...proxyJump && proxyJump !== "none" ? { proxyJump } : {} };
}
export {
  MIN_OPENSSH,
  checkOpenSsh,
  defaultControlDir,
  desktopPromptsAvailable,
  ensureControlDir,
  resolveWithSshG,
  sshConfigArgs,
  sshConfigFileFromEnv
};
