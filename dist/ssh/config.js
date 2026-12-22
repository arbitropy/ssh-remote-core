// src/ssh/config.ts
import { isAbsolute } from "node:path";
import { shellWords } from "../shell.js";
import { defaultControlDir, resolveWithSshG, sshConfigFileFromEnv } from "./binary.js";
function isHomeRelativePath(filePath) {
  return filePath === "~" || filePath.startsWith("~/");
}
var RESOLVE_TTL_MS = 3e4;
var resolved = /* @__PURE__ */ new Map();
function parseSshCommand(command) {
  const words = shellWords(command);
  if (words[0] !== "ssh") throw new Error("Command must start with ssh, for example: ssh root@host -p 22");
  let port;
  let username;
  let identityFile;
  let target;
  let proxyJump;
  for (let i = 1; i < words.length; i++) {
    const arg = words[i];
    if (arg === "-p") {
      port = Number(words[++i]);
      continue;
    }
    if (arg.startsWith("-p") && arg.length > 2) {
      port = Number(arg.slice(2));
      continue;
    }
    if (arg === "-l") {
      username = words[++i];
      if (!username || username.startsWith("-")) throw new Error("SSH option -l requires a username");
      continue;
    }
    if (arg === "-i") {
      if (identityFile !== void 0) throw new Error("Only one SSH identity file may be specified");
      identityFile = words[++i];
      if (!identityFile) throw new Error("SSH option -i requires a private key path");
      continue;
    }
    if (arg.startsWith("-i") && arg.length > 2) {
      if (identityFile !== void 0) throw new Error("Only one SSH identity file may be specified");
      identityFile = arg.slice(2);
      continue;
    }
    if (arg.startsWith("-J") || arg.startsWith("-o")) {
      let value2 = arg.length === 2 ? words[++i] : arg.slice(2);
      if (arg.startsWith("-o")) {
        const option = value2?.match(/^ProxyJump(?:=|\s+)(.+)$/i);
        if (!option) throw new Error("Only -o ProxyJump=... is supported");
        value2 = option[1];
      }
      if (!value2 || value2.startsWith("-")) throw new Error("SSH option -J requires a jump host");
      if (proxyJump !== void 0) throw new Error("Specify one ProxyJump list; separate multiple jump hosts with commas");
      proxyJump = value2;
      continue;
    }
    if (arg.startsWith("-")) throw new Error(`Unsupported SSH option ${arg}; only -p, -l, -i, -J, and -o ProxyJump=... are supported`);
    if (!target) target = arg;
    else throw new Error("Unexpected extra argument in SSH command");
  }
  if (!target) throw new Error("Invalid SSH host or port");
  if (identityFile && !isHomeRelativePath(identityFile) && !isAbsolute(identityFile)) {
    throw new Error("SSH identity file must use an absolute path or ~/...");
  }
  const at = target.lastIndexOf("@");
  const host = (at >= 0 ? target.slice(at + 1) : target).replace(/^\[|\]$/g, "");
  if (at >= 0) username = target.slice(0, at);
  if (!host || username === "") throw new Error("Invalid SSH username or host");
  if (port !== void 0 && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error("Invalid SSH host, username or port");
  const configFile = sshConfigFileFromEnv();
  const cacheKey = `${configFile ?? ""}\0${command}`;
  const cached = resolved.get(cacheKey);
  if (cached && Date.now() - cached.at < RESOLVE_TTL_MS) return cached.value;
  const args = [
    ...port !== void 0 ? ["-p", String(port)] : [],
    ...username !== void 0 && at < 0 ? ["-l", username] : [],
    ...identityFile ? ["-i", identityFile] : [],
    ...proxyJump ? ["-J", proxyJump] : [],
    target
  ];
  const identity = resolveWithSshG(args, defaultControlDir(), configFile);
  const value = {
    host: identity.host,
    port: identity.port,
    username: identity.username,
    args,
    ...identity.proxyJump ? { proxyJump: identity.proxyJump } : {},
    controlPath: identity.controlPath,
    label: `${identity.username}@${identity.host}:${identity.port}`,
    command
  };
  resolved.set(cacheKey, { at: Date.now(), value });
  return value;
}
function cacheId(config) {
  return `${config.username}@${config.host}:${config.port}`;
}
function poolKey(config) {
  return config.controlPath;
}
export {
  cacheId,
  parseSshCommand,
  poolKey
};
