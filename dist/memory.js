// src/memory.ts
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFileSync } from "./atomic-write.js";
import { parseSshCommand } from "./ssh/config.js";
var SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
function projectMemoryPath(memoryDir, name) {
  if (!SAFE_NAME.test(name)) throw new Error(`Invalid project name: ${name}`);
  return join(memoryDir, "projects", `${name}.json`);
}
var hostMemoryPath = (memoryDir, serverId) => join(memoryDir, `${Buffer.from(serverId, "utf8").toString("base64url")}.json`);
function serverIdsForSsh(ssh) {
  try {
    const parsed = parseSshCommand(ssh);
    return [`${parsed.username}@${parsed.host}`];
  } catch {
    return [];
  }
}
function writeMemoryFile(path, memory) {
  atomicWriteFileSync(path, JSON.stringify(memory, null, 2) + "\n");
}
function parseEntries(value) {
  if (!Array.isArray(value)) throw new Error("expected an object with an entries array");
  const ids = /* @__PURE__ */ new Set();
  return value.map((entry, index) => {
    if (!entry || typeof entry.id !== "string" || !entry.id.trim() || typeof entry.content !== "string" || !entry.content.trim()) {
      throw new Error(`entry ${index + 1} must contain non-empty string id and content fields`);
    }
    const id = entry.id.trim();
    if (ids.has(id)) throw new Error(`duplicate entry id: ${id}`);
    ids.add(id);
    return { id, content: entry.content.trim() };
  });
}
var legacyEntries = (text) => text.trim().split(/\n\s*\n/).map((content) => content.trim()).filter(Boolean).map((content, index) => ({ id: `legacy-${String(index + 1).padStart(3, "0")}`, content }));
function migrateMemories(memoryDir, sources) {
  const warnings = [];
  for (const source of sources) {
    try {
      const target = projectMemoryPath(memoryDir, source.name);
      if (existsSync(target)) continue;
      const old = source.serverIds.map((id) => hostMemoryPath(memoryDir, id)).find((path) => existsSync(path));
      let entries;
      if (old) {
        try {
          entries = parseEntries(JSON.parse(readFileSync(old, "utf8")).entries);
        } catch (error) {
          warnings.push(`Memory file ${old} was not migrated to project ${source.name}: ${error.message}`);
        }
      }
      if (!entries && source.legacy) entries = legacyEntries(source.legacy);
      if (entries) writeMemoryFile(target, { project: source.name, entries });
    } catch (error) {
      warnings.push(`Memory migration for project ${source.name} failed: ${error.message}`);
    }
  }
  return warnings;
}
function ensureProjectMemory(memoryDir, name, ssh) {
  const path = projectMemoryPath(memoryDir, name);
  if (!existsSync(path)) {
    if (ssh) migrateMemories(memoryDir, [{ name, serverIds: serverIdsForSsh(ssh) }]);
    if (!existsSync(path)) writeMemoryFile(path, { project: name, entries: [] });
  }
  return path;
}
function loadProjectMemory(memoryDir, name) {
  const path = projectMemoryPath(memoryDir, name);
  if (!existsSync(path)) return void 0;
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (!parsed || parsed.project !== name) throw new Error("expected an object with the matching project and an entries array");
  return { project: name, entries: parseEntries(parsed.entries) };
}
function formatMemoryEntries(memory) {
  if (!memory?.entries.length) return "No entries.";
  return memory.entries.map((entry) => `[${entry.id}]
${entry.content}`).join("\n\n");
}
function projectMemorySnapshot(memoryDir, name) {
  const path = projectMemoryPath(memoryDir, name);
  try {
    return { path, entries: loadProjectMemory(memoryDir, name)?.entries ?? [] };
  } catch (error) {
    return { path, entries: [], error: error.message };
  }
}
export {
  ensureProjectMemory,
  formatMemoryEntries,
  hostMemoryPath,
  loadProjectMemory,
  migrateMemories,
  projectMemoryPath,
  projectMemorySnapshot,
  serverIdsForSsh
};
