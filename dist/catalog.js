// src/catalog.ts
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { atomicWriteFileSync } from "./atomic-write.js";
import { shellWords } from "./shell.js";
import { cacheId, parseSshCommand } from "./ssh/config.js";
import { migrateMemories } from "./memory.js";
var HOME_CWD = "~";
var LOCAL_FOCUS = "local";
var NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
var CATALOG_VERSION = 2;
var DEFAULT_DISPLAY_LINES = 5;
var MAX_DISPLAY_LINES = 50;
var DEFAULT_READ_MAX_LINES = 400;
var DEFAULT_READ_MAX_BYTES = 16 * 1024;
var DEFAULT_EXEC_MAX_LINES = 200;
var DEFAULT_EXEC_MAX_BYTES = 8 * 1024;
var DEFAULT_TURN_MAX_BYTES = 32 * 1024;
var MIN_MODEL_OUTPUT_BYTES = 1024;
var HARD_MAX_LINES = 2e3;
var HARD_MAX_BYTES = 50 * 1024;
var SETTING_KEYS = ["displayLines", "readMaxLines", "readMaxBytes", "execMaxLines", "execMaxBytes", "turnMaxBytes"];
function parseForwardSpec(value) {
  const match = value.match(/^(\d+):([^:]+):(\d+)$/);
  if (!match) throw new Error(`Invalid port-forward specification: ${value}; expected LOCAL_PORT:REMOTE_HOST:REMOTE_PORT`);
  const localPort = Number(match[1]);
  const remoteHost = match[2];
  const remotePort = Number(match[3]);
  if (![localPort, remotePort].every((port) => Number.isInteger(port) && port > 0 && port <= 65535)) {
    throw new Error(`Port out of range in forwarding specification: ${value}`);
  }
  return { localPort, remoteHost, remotePort };
}
var serializeForward = (spec) => `${spec.localPort}:${spec.remoteHost}:${spec.remotePort}`;
function parseBoundedInteger(value, label, maximum) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${label} must be an integer from 1 to ${maximum}`);
  }
  return parsed;
}
var parseDisplayLines = (value) => parseBoundedInteger(value, "Display lines", MAX_DISPLAY_LINES);
var parseOutputLines = (value, label) => parseBoundedInteger(value, label, HARD_MAX_LINES);
function parseOutputBytes(value, label, maximum = HARD_MAX_BYTES) {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < MIN_MODEL_OUTPUT_BYTES || parsed > maximum) {
    throw new Error(`${label} must be an integer from ${MIN_MODEL_OUTPUT_BYTES} to ${maximum}`);
  }
  return parsed;
}
var orDefault = (parse, fallback) => {
  try {
    return parse();
  } catch {
    return fallback;
  }
};
function configuredDisplayLines(settings) {
  return orDefault(() => parseDisplayLines(settings.displayLines ?? DEFAULT_DISPLAY_LINES), DEFAULT_DISPLAY_LINES);
}
function configuredOutputLimits(settings) {
  return {
    readMaxLines: orDefault(() => parseOutputLines(settings.readMaxLines ?? DEFAULT_READ_MAX_LINES, "Read max lines"), DEFAULT_READ_MAX_LINES),
    readMaxBytes: orDefault(() => parseOutputBytes(settings.readMaxBytes ?? DEFAULT_READ_MAX_BYTES, "Read max bytes"), DEFAULT_READ_MAX_BYTES),
    execMaxLines: orDefault(() => parseOutputLines(settings.execMaxLines ?? DEFAULT_EXEC_MAX_LINES, "Exec max lines"), DEFAULT_EXEC_MAX_LINES),
    execMaxBytes: orDefault(() => parseOutputBytes(settings.execMaxBytes ?? DEFAULT_EXEC_MAX_BYTES, "Exec max bytes"), DEFAULT_EXEC_MAX_BYTES),
    turnMaxBytes: orDefault(() => parseOutputBytes(settings.turnMaxBytes ?? DEFAULT_TURN_MAX_BYTES, "Turn max bytes", HARD_MAX_BYTES * 4), DEFAULT_TURN_MAX_BYTES)
  };
}
function normalizeSettings(raw) {
  const settings = {};
  const take = (key, parse) => {
    if (raw[key] === void 0) return;
    try {
      settings[key] = parse();
    } catch {
    }
  };
  take("displayLines", () => parseDisplayLines(raw.displayLines));
  take("readMaxLines", () => parseOutputLines(raw.readMaxLines, "Read max lines"));
  take("readMaxBytes", () => parseOutputBytes(raw.readMaxBytes, "Read max bytes"));
  take("execMaxLines", () => parseOutputLines(raw.execMaxLines, "Exec max lines"));
  take("execMaxBytes", () => parseOutputBytes(raw.execMaxBytes, "Exec max bytes"));
  take("turnMaxBytes", () => parseOutputBytes(raw.turnMaxBytes, "Turn max bytes", HARD_MAX_BYTES * 4));
  return settings;
}
function validateProjectName(name) {
  if (typeof name !== "string" || !name) throw new Error("A project name is required");
  if (name === LOCAL_FOCUS) throw new Error(`"${LOCAL_FOCUS}" is reserved for the local machine`);
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`Invalid project name "${name}": use lowercase letters, digits, ".", "_" or "-", starting with a letter or digit (max 64 characters)`);
  }
  return name;
}
var sanitizeName = (value) => value.toLowerCase().replace(/[^a-z0-9._-]/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 64);
var SSH_OPTIONS_WITH_VALUE = /* @__PURE__ */ new Set(["-p", "-l", "-i", "-J", "-o"]);
function sshPositionals(ssh) {
  const words = shellWords(ssh).slice(1);
  const positional = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (SSH_OPTIONS_WITH_VALUE.has(word)) i++;
    else if (!word.startsWith("-")) positional.push(word);
  }
  return positional;
}
function projectNameForSsh(ssh, taken = [], fallbackIdentity) {
  const used = new Set(taken);
  used.add(LOCAL_FOCUS);
  let base = "";
  try {
    const positional = sshPositionals(ssh);
    if (positional.length === 1 && !positional[0].includes("@")) base = sanitizeName(positional[0]);
    else {
      try {
        const parsed = parseSshCommand(ssh);
        base = sanitizeName(`${parsed.username}-${parsed.host}`);
      } catch {
        base = sanitizeName(fallbackIdentity ?? positional.at(-1) ?? "");
      }
    }
  } catch {
    base = sanitizeName(fallbackIdentity ?? "");
  }
  if (!base) base = "project";
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base.slice(0, 64 - String(n).length - 1)}-${n}`;
  return name;
}
var oneLine = (value) => value.replace(/\s*[\r\n]+\s*/g, " ").trim();
function normalizeProject(raw) {
  if (!raw || typeof raw !== "object") return void 0;
  const p = raw;
  const ssh = typeof p.ssh === "string" ? p.ssh.trim() : "";
  if (!ssh) return void 0;
  const cwd = typeof p.cwd === "string" && p.cwd.trim() ? p.cwd.trim() : HOME_CWD;
  const note = typeof p.note === "string" ? oneLine(p.note) : "";
  const local = typeof p.local === "string" ? p.local.trim() : "";
  const forwards = Array.isArray(p.forwards) ? p.forwards.filter((value) => typeof value === "string" && Boolean(value.trim())) : [];
  return {
    ssh,
    cwd,
    ...note ? { note } : {},
    ...p.guard === "readonly" || p.guard === "confirm" ? { guard: p.guard } : {},
    ...local ? { local } : {},
    ...forwards.length ? { forwards } : {}
  };
}
function normalizeCatalog(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const projects = {};
  if (source.projects && typeof source.projects === "object") {
    for (const [name, value] of Object.entries(source.projects)) {
      if (!NAME_PATTERN.test(name) || name === LOCAL_FOCUS) continue;
      const project = normalizeProject(value);
      if (project) projects[name] = project;
    }
  }
  return { projects, ...normalizeSettings(source) };
}
function commandFromEndpointKey(key) {
  const match = key.match(/^([^@]+)@(.+):(\d+)$/);
  return match ? `ssh ${match[1]}@${match[2]} -p ${match[3]}` : void 0;
}
function migrateV1(raw) {
  const endpoints = {};
  for (const [key, value] of Object.entries(raw.endpoints && typeof raw.endpoints === "object" ? raw.endpoints : {})) {
    if (value && typeof value === "object") endpoints[key] = value;
  }
  if (typeof raw.sshCommand === "string" && raw.sshCommand.trim()) {
    let key = raw.sshCommand;
    try {
      key = cacheId(parseSshCommand(raw.sshCommand));
    } catch {
    }
    endpoints[key] = {
      ...endpoints[key] ?? {},
      sshCommand: raw.sshCommand,
      ...raw.remoteCwd !== void 0 ? { remoteCwd: raw.remoteCwd } : {},
      ...raw.forwards !== void 0 ? { forwards: raw.forwards } : {}
    };
  }
  const legacyMemories = raw.serverMemories && typeof raw.serverMemories === "object" ? raw.serverMemories : {};
  const projects = {};
  const memories = [];
  for (const [key, endpoint] of Object.entries(endpoints)) {
    const ssh = typeof endpoint.sshCommand === "string" && endpoint.sshCommand.trim() || commandFromEndpointKey(key);
    if (!ssh) continue;
    const identity = key.replace(/:\d+$/, "");
    const name = projectNameForSsh(ssh, Object.keys(projects), identity);
    const project = normalizeProject({ ssh, cwd: endpoint.remoteCwd, note: endpoint.note, forwards: endpoint.forwards });
    if (!project) continue;
    projects[name] = project;
    const serverIds = /* @__PURE__ */ new Set([identity]);
    try {
      const parsed = parseSshCommand(ssh);
      serverIds.add(`${parsed.username}@${parsed.host}`);
    } catch {
    }
    const legacy = [typeof endpoint.memory === "string" ? endpoint.memory : void 0, ...[...serverIds].map((id) => legacyMemories[id])].find((value) => typeof value === "string" && Boolean(value.trim()));
    memories.push({ name, serverIds: [...serverIds], ...legacy ? { legacy: legacy.trim() } : {} });
  }
  return { catalog: { projects, ...normalizeSettings(raw) }, memories };
}
var emptyCatalog = () => ({ projects: {} });
function readRaw(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return error.code === "ENOENT" ? {} : { error: error.message };
  }
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "expected a JSON object" };
    return { raw };
  } catch (error) {
    return { error: error.message };
  }
}
var isV1Shape = (raw) => raw.version === void 0 && Object.keys(raw).length > 0;
function backupPath(file) {
  return file.replace(/\.json$/, "") + ".v1.backup.json";
}
function loadCatalog(file) {
  const { raw } = readRaw(file);
  if (!raw) return emptyCatalog();
  if (raw.version === CATALOG_VERSION) return normalizeCatalog(raw);
  if (raw.version === void 0) return migrateV1(raw).catalog;
  return emptyCatalog();
}
function saveCatalog(file, catalog) {
  const { raw, error } = readRaw(file);
  if (error) throw new Error(`${file} is not valid JSON (${error}); fix or remove it before saving`);
  if (raw && raw.version !== void 0 && raw.version !== CATALOG_VERSION) throw new Error(`${file} was written by a newer version (version ${String(raw.version)})`);
  if (raw && isV1Shape(raw) && !existsSync(backupPath(file))) copyFileSync(file, backupPath(file));
  const normalized = normalizeCatalog(catalog);
  const out = { version: CATALOG_VERSION, projects: normalized.projects };
  for (const key of SETTING_KEYS) if (normalized[key] !== void 0) out[key] = normalized[key];
  atomicWriteFileSync(file, JSON.stringify(out, null, 2) + "\n");
}
function migrateCatalogFile(file, memoryDir) {
  const warnings = [];
  try {
    const { raw, error } = readRaw(file);
    if (error) return [`SSH remote configuration ${file} is not valid JSON (${error}); it was left untouched and no projects are loaded`];
    if (!raw || !isV1Shape(raw)) return [];
    const { catalog, memories } = migrateV1(raw);
    warnings.push(...migrateMemories(memoryDir, memories));
    saveCatalog(file, catalog);
    warnings.push(`SSH remote configuration migrated to projects (${Object.keys(catalog.projects).length}); the original is saved as ${backupPath(file)}`);
  } catch (error) {
    warnings.push(`SSH remote configuration migration failed: ${error.message}`);
  }
  return warnings;
}
function sshFromArg(value) {
  const trimmed = value.trim();
  return trimmed === "ssh" || trimmed.startsWith("ssh ") ? trimmed : `ssh ${trimmed}`;
}
var PROJECT_FIELDS = ["ssh", "cwd", "note", "guard", "local", "forwards"];
function applyProjectFields(base, fields) {
  const next = { ssh: base?.ssh ?? "", cwd: base?.cwd ?? "", ...base?.note ? { note: base.note } : {}, ...base?.guard ? { guard: base.guard } : {}, ...base?.local ? { local: base.local } : {}, ...base?.forwards ? { forwards: base.forwards } : {} };
  if (fields.ssh !== void 0) {
    const ssh = sshFromArg(fields.ssh);
    if (ssh === "ssh") throw new Error("ssh must name a host, for example ssh user@host -p 22 or an alias from ~/.ssh/config");
    parseSshCommand(ssh);
    next.ssh = ssh;
  }
  if (fields.cwd !== void 0) {
    if (!fields.cwd.trim()) throw new Error("cwd cannot be empty; use ~ for the remote home directory");
    next.cwd = fields.cwd.trim();
  }
  const optional = (key, value) => {
    if (value === void 0) return;
    const text = key === "note" ? oneLine(value) : value.trim();
    if (text) next[key] = text;
    else delete next[key];
  };
  optional("note", fields.note);
  optional("local", fields.local);
  if (fields.guard !== void 0) {
    const guard = fields.guard.trim().toLowerCase();
    if (!guard) delete next.guard;
    else if (guard === "readonly" || guard === "confirm") next.guard = guard;
    else throw new Error(`guard must be "readonly" or "confirm" (empty clears it)`);
  }
  if (fields.forwards !== void 0) {
    const values = fields.forwards.split(/[\s,]+/).filter(Boolean);
    values.forEach(parseForwardSpec);
    if (values.length) next.forwards = values;
    else delete next.forwards;
  }
  if (!next.ssh) throw new Error("ssh is required");
  if (!next.cwd) throw new Error("cwd is required (use ~ for the remote home directory)");
  return next;
}
function parseAddArgs(rest) {
  const words = shellWords(rest);
  if (words.length < 3) throw new Error('Usage: /remote add NAME SSH CWD [NOTE...]  (quote a full ssh command, for example "ssh -p 2222 me@host")');
  const [name, ssh, cwd, ...note] = words;
  return { name, fields: { ssh, cwd, ...note.length ? { note: note.join(" ") } : {} } };
}
function parseEditArgs(rest) {
  const [name, ...words] = shellWords(rest);
  if (!name || !words.length) throw new Error(`Usage: /remote edit NAME key=value...  (keys: ${PROJECT_FIELDS.join(", ")}; "key=" clears it)`);
  const values = {};
  let current;
  for (const word of words) {
    const at = word.indexOf("=");
    const key = at < 0 ? "" : word.slice(0, at);
    if (PROJECT_FIELDS.includes(key)) {
      current = values[key] = [];
      if (word.slice(at + 1)) current.push(word.slice(at + 1));
    } else if (current) current.push(word);
    else throw new Error(`Expected key=value with key one of ${PROJECT_FIELDS.join(", ")}: ${word}`);
  }
  const fields = {};
  for (const [key, parts] of Object.entries(values)) fields[key] = parts.join(" ");
  return { name, fields };
}
function unknownProjectMessage(catalog, query) {
  const needle = query.trim().toLowerCase();
  const candidates = needle ? Object.entries(catalog.projects).filter(([name, p]) => [name, p.ssh, p.note ?? ""].some((text) => text.toLowerCase().includes(needle))).slice(0, 5) : [];
  if (!candidates.length) return `No remote project named "${query}". Use remote(action="list") to see saved projects.`;
  const list = candidates.map(([name, p]) => `${name} (${p.ssh}, ${p.cwd})`).join("; ");
  return `No remote project named "${query}". Did you mean: ${list}? Use the exact name.`;
}
export {
  CATALOG_VERSION,
  DEFAULT_DISPLAY_LINES,
  DEFAULT_EXEC_MAX_BYTES,
  DEFAULT_EXEC_MAX_LINES,
  DEFAULT_READ_MAX_BYTES,
  DEFAULT_READ_MAX_LINES,
  DEFAULT_TURN_MAX_BYTES,
  HARD_MAX_BYTES,
  HARD_MAX_LINES,
  HOME_CWD,
  LOCAL_FOCUS,
  MAX_DISPLAY_LINES,
  MIN_MODEL_OUTPUT_BYTES,
  NAME_PATTERN,
  PROJECT_FIELDS,
  applyProjectFields,
  backupPath,
  configuredDisplayLines,
  configuredOutputLimits,
  emptyCatalog,
  loadCatalog,
  migrateCatalogFile,
  migrateV1,
  normalizeCatalog,
  parseAddArgs,
  parseDisplayLines,
  parseEditArgs,
  parseForwardSpec,
  parseOutputBytes,
  parseOutputLines,
  projectNameForSsh,
  saveCatalog,
  serializeForward,
  sshFromArg,
  unknownProjectMessage,
  validateProjectName
};
