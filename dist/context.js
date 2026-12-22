// src/context.ts
import { randomBytes } from "node:crypto";
import { posix } from "node:path";
import { quote } from "./shell.js";
var CONTEXT_FILE_NAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
var CLAUDE_CODE_CONTEXT_GROUPS = [
  ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD"],
  ["CLAUDE.md", "CLAUDE.MD"]
];
var MAX_INSTRUCTION_FILE_BYTES = 32 * 1024;
var MAX_INSTRUCTION_TOTAL_BYTES = 64 * 1024;
var CONTEXT_FETCH_TIMEOUT_SECONDS = 10;
var CONTEXT_PROMPT_TIMEOUT_MS = 5e3;
var CONTEXT_MAX_AGE_MS = 5 * 6e4;
var CONTEXT_RETRY_BACKOFF_MS = 3e4;
var newDelimiter = () => `__PI_SSH_CTX_${randomBytes(12).toString("hex")}__`;
function buildContextScript(cwd, delimiter = newDelimiter(), limits = { file: MAX_INSTRUCTION_FILE_BYTES, total: MAX_INSTRUCTION_TOTAL_BYTES }, groups = [CONTEXT_FILE_NAMES]) {
  if (!cwd.startsWith("/")) throw new Error(`Instruction discovery needs an absolute directory: ${cwd}`);
  if (!/^[A-Za-z0-9_]+$/.test(delimiter)) throw new Error("Invalid delimiter");
  for (const name of groups.flat()) if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`Invalid instruction file name: ${name}`);
  const lookups = groups.flatMap((group) => [
    `  for n in ${group.join(" ")}; do`,
    '    f="${d%/}/$n"',
    '    if [ -f "$f" ] && [ -r "$f" ]; then',
    `      size=$(wc -c < "$f" | tr -d ' ')`,
    `      lim=${limits.file}; room=$((${limits.total} - total)); [ "$room" -lt "$lim" ] && lim=$room`,
    `      printf '%s F %s %s ' "$D" "$size" "$(printf %s "$f" | hex)"`,
    '      head -c "$lim" "$f" | hex; echo',
    '      if [ "$size" -lt "$lim" ]; then total=$((total + size)); else total=$((total + lim)); fi',
    "      break",
    "    fi",
    "  done"
  ]);
  return [
    `D=${delimiter}`,
    `d=${quote(cwd)}`,
    "total=0",
    "hex() { od -An -v -tx1 | tr -d ' \\n'; }",
    "while :; do",
    ...lookups,
    '  [ "$d" = / ] && break',
    '  d=${d%/*}; [ -n "$d" ] || d=/',
    "done",
    'echo "$D END"'
  ].join("\n");
}
var isHex = (text) => text.length % 2 === 0 && /^[0-9a-f]*$/.test(text);
function cutUtf8(bytes, limit, total) {
  let end = Math.min(bytes.length, limit);
  if (end < bytes.length) while (end > 0 && (bytes[end] & 192) === 128) end--;
  if (end >= total) return bytes.subarray(0, end);
  for (let back = 1; back <= Math.min(3, end); back++) {
    const lead = bytes[end - back];
    if ((lead & 192) === 128) continue;
    const length = lead >= 240 ? 4 : lead >= 224 ? 3 : lead >= 192 ? 2 : 1;
    return bytes.subarray(0, length > back ? end - back : end);
  }
  return bytes.subarray(0, end);
}
function parseContextOutput(stdout, delimiter, limits = { file: MAX_INSTRUCTION_FILE_BYTES, total: MAX_INSTRUCTION_TOTAL_BYTES }) {
  const text = typeof stdout === "string" ? stdout : stdout.toString("latin1");
  const files = [];
  let finished = false;
  let total = 0;
  for (const line of text.split("\n")) {
    if (!line.startsWith(`${delimiter} `)) continue;
    const parts = line.trimEnd().split(" ");
    if (parts[1] === "END") {
      finished = true;
      continue;
    }
    if (parts[1] !== "F") continue;
    const size = Number(parts[2]);
    const pathHex = parts[3] ?? "";
    const contentHex = parts[4] ?? "";
    if (!Number.isSafeInteger(size) || size < 0 || !pathHex || !isHex(pathHex) || !isHex(contentHex)) continue;
    const path = Buffer.from(pathHex, "hex").toString("utf8");
    const room = Math.max(0, Math.min(limits.file, limits.total - total));
    const kept = cutUtf8(Buffer.from(contentHex, "hex"), room, size);
    total += kept.length;
    const bom = kept.length >= 3 && kept[0] === 239 && kept[1] === 187 && kept[2] === 191;
    let content = (bom ? kept.subarray(3) : kept).toString("utf8");
    if (kept.length < size) content += `${content && !content.endsWith("\n") ? "\n" : ""}[truncated: ${kept.length} of ${size} bytes; read the file for the rest]`;
    files.push({ path, content, includedBytes: kept.length, totalBytes: size });
  }
  if (!finished) throw new Error("instruction discovery output was incomplete");
  const byDirectory = [];
  for (const file of files) {
    const last = byDirectory.at(-1);
    if (last && posix.dirname(last[0].path) === posix.dirname(file.path)) last.push(file);
    else byDirectory.push([file]);
  }
  return byDirectory.reverse().flat();
}
var instructionLabel = (project, path) => `ssh://${project}${path}`;
var toContextFiles = (project, files) => files.map((file) => ({ path: instructionLabel(project, file.path), content: file.content }));
var renderInstructionBlocks = (project, files) => files.map((file) => `<instructions path="${instructionLabel(project, file.path)}">
${file.content}
</instructions>`).join("\n");
var sameInstructionPaths = (a, b) => a.length === b.length && a.every((file, index) => file.path === b[index].path);
var plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
var contextSummary = (project, files, memoryEntries) => `Loaded ${plural(files.length, "instruction file", "instruction files")} and ${plural(memoryEntries, "memory entry", "memory entries")} for ${project}`;
function formatSwitchContext(project, files, memory, options = {}) {
  const parts = [];
  if (files.length) parts.push(`Project instructions for ${project} (apply while working on this project):
${renderInstructionBlocks(project, files)}`);
  if (options.fetchError) parts.push(`Project instructions for ${project} could not be refreshed: ${options.fetchError}`);
  if (memory?.error) parts.push(`Project memory for ${project} (${memory.path}) is invalid JSON and must not be applied until repaired: ${memory.error}`);
  else if (memory?.entries.length) parts.push(`Project memory for ${project} (${memory.path}):
${JSON.stringify(memory.entries, null, 2)}`);
  if (!parts.length) return "No project instructions or memory found.";
  return parts.join("\n");
}
export {
  CLAUDE_CODE_CONTEXT_GROUPS,
  CONTEXT_FETCH_TIMEOUT_SECONDS,
  CONTEXT_FILE_NAMES,
  CONTEXT_MAX_AGE_MS,
  CONTEXT_PROMPT_TIMEOUT_MS,
  CONTEXT_RETRY_BACKOFF_MS,
  MAX_INSTRUCTION_FILE_BYTES,
  MAX_INSTRUCTION_TOTAL_BYTES,
  buildContextScript,
  contextSummary,
  formatSwitchContext,
  instructionLabel,
  newDelimiter,
  parseContextOutput,
  renderInstructionBlocks,
  sameInstructionPaths,
  toContextFiles
};
