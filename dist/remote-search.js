// src/remote-search.ts
import { DEFAULT_MAX_BYTES, formatSize, truncateHead, truncateLine } from "./truncate.js";
import { quote } from "./shell.js";
var GREP_DEFAULT_LIMIT = 100;
var FIND_DEFAULT_LIMIT = 1e3;
var GREP_MAX_LINE_LENGTH = 500;
var RG_MARKER = "@@pi-search:rg";
var GREP_MARKER = "@@pi-search:grep";
function grepLimits(params) {
  const context = params.context && params.context > 0 ? Math.min(Math.floor(params.context), Number.MAX_SAFE_INTEGER) : 0;
  return { limit: Math.max(1, Math.floor(params.limit ?? GREP_DEFAULT_LIMIT)), context };
}
function buildGrepScript(params, target) {
  const { context } = grepLimits(params);
  const glob = params.glob?.replace(/^(!?)(?:\.\/)+/, "$1");
  const rg = ["rg", "--no-config", "--json", "--line-number", "--color=never", "--hidden"];
  if (params.ignoreCase) rg.push("--ignore-case");
  if (params.literal) rg.push("--fixed-strings");
  if (glob) rg.push("--glob", quote(glob));
  if (context > 0) rg.push("--context", String(context));
  rg.push("--", quote(params.pattern), quote(target));
  const grep = ["grep", "-rnHIZ", "--color=never", "--exclude-dir=.git", "--exclude-dir=node_modules"];
  if (params.ignoreCase) grep.push("-i");
  if (params.literal) grep.push("-F");
  if (context > 0) grep.push("-C", String(context));
  if (glob) {
    const negated = glob.startsWith("!");
    const base = (negated ? glob.slice(1) : glob).split("/").pop() ?? "";
    if (base) grep.push(`${negated ? "--exclude" : "--include"}=${quote(base)}`);
  }
  grep.push("-e", quote(params.pattern), "--", quote(target));
  return `if command -v rg >/dev/null 2>&1; then echo ${RG_MARKER}; ${rg.join(" ")}; else echo ${GREP_MARKER}; ${grep.join(" ")}; fi`;
}
var LineSplitter = class {
  rest = Buffer.alloc(0);
  push(chunk) {
    const data = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const lines = [];
    let start = 0;
    for (let index = data.indexOf(10, start); index >= 0; index = data.indexOf(10, start)) {
      lines.push(data.subarray(start, index).toString("utf8"));
      start = index + 1;
    }
    this.rest = start < data.length ? Buffer.from(data.subarray(start)) : Buffer.alloc(0);
    return lines;
  }
  flush() {
    const last = this.rest.length ? [this.rest.toString("utf8")] : [];
    this.rest = Buffer.alloc(0);
    return last;
  }
};
function decodeRgText(data) {
  if (typeof data?.text === "string") return data.text;
  if (typeof data?.bytes === "string") return Buffer.from(data.bytes, "base64").toString("utf-8");
  return "";
}
var GrepCollector = class {
  matchCount = 0;
  done = false;
  mode;
  outputLines = [];
  outputBytes = 0;
  outputLineCount = 0;
  linesTruncated = false;
  matchLimitReached = false;
  limitHit = false;
  trailingContextEnd = 0;
  lastFile;
  limit;
  context;
  isDirectory;
  constructor(limit, context, isDirectory) {
    this.limit = limit;
    this.context = context;
    this.isDirectory = isDirectory;
  }
  formatPath(filePath) {
    if (!this.isDirectory) return filePath.split("/").pop() ?? filePath;
    return filePath.replace(/^(?:\.\/)+/, "");
  }
  push(filePath, lineNumber, lineText, isMatch) {
    this.lastFile = filePath;
    const relativePath = this.formatPath(filePath);
    const { text, wasTruncated } = truncateLine(lineText.replace(/\r?\n?$/, ""), GREP_MAX_LINE_LENGTH);
    if (wasTruncated) this.linesTruncated = true;
    const line = isMatch ? `${relativePath}:${lineNumber}: ${text}` : `${relativePath}-${lineNumber}- ${text}`;
    if (this.outputBytes - 1 <= DEFAULT_MAX_BYTES) this.outputLines.push(line);
    this.outputBytes += Buffer.byteLength(line, "utf-8") + 1;
    this.outputLineCount++;
  }
  addLine(raw) {
    if (this.done) return true;
    if (raw === RG_MARKER) {
      this.mode = "rg";
      return false;
    }
    if (raw === GREP_MARKER) {
      this.mode = "grep";
      return false;
    }
    if (!raw.trim() || !this.mode) return false;
    let filePath;
    let lineNumber;
    let lineText;
    let isMatch;
    if (this.mode === "rg") {
      let event;
      try {
        event = JSON.parse(raw);
      } catch {
        return false;
      }
      isMatch = event.type === "match";
      if (!isMatch && event.type !== "context") return false;
      filePath = decodeRgText(event.data?.path);
      lineNumber = event.data?.line_number;
      lineText = decodeRgText(event.data?.lines);
    } else {
      if (raw === "--") return false;
      const nul = raw.indexOf("\0");
      const parsed = nul > 0 ? /^(\d+)([:-])([\s\S]*)$/.exec(raw.slice(nul + 1)) : null;
      if (!parsed) return false;
      filePath = raw.slice(0, nul);
      lineNumber = Number(parsed[1]);
      isMatch = parsed[2] === ":";
      lineText = parsed[3];
    }
    if (!filePath || typeof lineNumber !== "number") return false;
    if (!this.limitHit) {
      this.push(filePath, lineNumber, lineText, isMatch);
      if (!isMatch) return false;
      this.matchCount++;
      if (this.matchCount >= this.limit) {
        this.limitHit = true;
        this.trailingContextEnd = lineNumber + this.context;
      }
      return false;
    }
    const inWindow = filePath === this.lastFile && lineNumber <= this.trailingContextEnd;
    if (inWindow) this.push(filePath, lineNumber, lineText, false);
    if (isMatch) this.matchLimitReached = true;
    if (this.matchLimitReached && !(inWindow && lineNumber < this.trailingContextEnd)) this.done = true;
    return this.done;
  }
  finish() {
    if (this.matchCount === 0) return { text: "No matches found", details: void 0 };
    const truncation = truncateHead(this.outputLines.join("\n"), { maxLines: Number.MAX_SAFE_INTEGER });
    truncation.totalLines = this.outputLineCount;
    truncation.totalBytes = this.outputBytes - 1;
    let text = truncation.content;
    const details = {};
    const notices = [];
    if (this.matchLimitReached) {
      notices.push(`${this.limit} matches limit reached. Use limit=${this.limit * 2} for more, or refine pattern`);
      details.matchLimitReached = this.limit;
    }
    if (truncation.truncated) {
      notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
      details.truncation = truncation;
    }
    if (this.linesTruncated) {
      notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
      details.linesTruncated = true;
    }
    if (notices.length) text += `

[${notices.join(". ")}]`;
    return { text, details: Object.keys(details).length ? details : void 0 };
  }
};
function globEscape(value) {
  return value.replace(/[\\*?[\]{}]/g, "\\$&");
}
function buildFindScript(pattern, dir, limit) {
  const root = dir.length > 1 ? dir.replace(/\/+$/, "") : dir;
  const effective = pattern.replace(/^(?:\.\/)+/, "");
  const isPathPattern = effective.includes("/");
  const lower = effective === effective.toLowerCase();
  const isRelativePathPattern = isPathPattern && !effective.startsWith("/");
  const fdArgs = ["--color=never", "--hidden", "--no-require-git", "--exclude", "node_modules", "--exclude", ".git", "--glob", "--max-results", String(limit)];
  let fdPattern = effective;
  if (isPathPattern) fdArgs.push("--full-path");
  if (isRelativePathPattern) {
    fdPattern = `${globEscape(root.replace(/\/+$/, ""))}/${effective}`;
    if (lower) fdArgs.push("--ignore-case");
  }
  const fd = `${fdArgs.join(" ")} -- ${quote(fdPattern)} ${quote(root)}`;
  const findPattern = effective.replace(/\*\*\/?/g, "*");
  const matcher = isPathPattern ? `${lower ? "-ipath" : "-path"} ${quote(isRelativePathPattern ? `${globEscape(root)}/${findPattern}` : findPattern)}` : `${lower ? "-iname" : "-name"} ${quote(findPattern)}`;
  const find = `find ${quote(root)} -mindepth 1 \\( -name node_modules -o -name .git \\) -prune -o ${matcher} -print | head -n ${limit}`;
  return `if command -v fd >/dev/null 2>&1; then fd ${fd}; elif command -v fdfind >/dev/null 2>&1; then fdfind ${fd}; else ${find}; fi`;
}
function parseFindOutput(output, dir) {
  const root = dir.length > 1 ? dir.replace(/\/+$/, "") : dir;
  const prefix = root.endsWith("/") ? root : `${root}/`;
  const results = [];
  for (const raw of output.split("\n")) {
    let line = raw.replace(/\r$/, "");
    if (!line.trim()) continue;
    if (line.startsWith(prefix)) line = line.slice(prefix.length);
    else if (line === root || line === `${root}/`) continue;
    line = line.replace(/^(?:\.\/)+/, "");
    if (line) results.push(line);
  }
  return results;
}
export {
  FIND_DEFAULT_LIMIT,
  GREP_DEFAULT_LIMIT,
  GREP_MARKER,
  GrepCollector,
  LineSplitter,
  RG_MARKER,
  buildFindScript,
  buildGrepScript,
  grepLimits,
  parseFindOutput
};
