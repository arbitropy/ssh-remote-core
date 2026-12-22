// src/gitstatus.ts
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { quote } from "./shell.js";
var GIT_TIMEOUT_SECONDS = 10;
var GIT_SUBJECT_MAX = 60;
var LOCAL_LABEL = "local";
var firstLine = (text) => text.split("\n")[0].trim();
function normalizeGitUrl(url) {
  let value = (url ?? "").trim();
  if (!value) return void 0;
  const clean = (path) => path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  const hostPath = (host, path) => `${host.toLowerCase()}/${clean(path).replace(/^\/+/, "")}`.replace(/\/$/, "");
  const scheme = value.match(/^([a-z][a-z0-9+.-]*):\/\/(.*)$/i);
  if (scheme) {
    const rest = scheme[2];
    if (scheme[1].toLowerCase() === "file") return clean(rest.startsWith("/") ? rest : `/${rest.replace(/^[^/]*/, "")}`) || void 0;
    const slash = rest.indexOf("/");
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    const path = slash < 0 ? "" : rest.slice(slash);
    const host = authority.slice(authority.lastIndexOf("@") + 1).replace(/:\d*$/, "").replace(/^\[(.*)\]$/, "$1");
    return host ? hostPath(host, path) : void 0;
  }
  if (/^[A-Za-z]:[\\/]/.test(value)) return clean(value) || void 0;
  const scp = value.match(/^(?:[^@/:\s]+@)?([^/:\s]+):(.*)$/);
  if (scp) return hostPath(scp[1].replace(/^\[(.*)\]$/, "$1"), scp[2]);
  value = clean(value);
  return value || void 0;
}
var newGitDelimiter = () => `__PI_GIT_${randomBytes(12).toString("hex")}__`;
function buildGitScript(cwd, delimiter = newGitDelimiter()) {
  if (!/^[A-Za-z0-9_]+$/.test(delimiter)) throw new Error("Invalid delimiter");
  const g = 'git -C "$d"';
  return [
    `D=${delimiter}`,
    `d=${quote(cwd)}`,
    "export GIT_OPTIONAL_LOCKS=0",
    `emit() { printf '%s %s=%s\\n' "$D" "$1" "$2"; }`,
    `if ! command -v git >/dev/null 2>&1; then emit error 'git not installed'; emit end 1; exit 0; fi`,
    `if [ "$(${g} rev-parse --is-inside-work-tree 2>/dev/null)" != true ]; then emit error 'not a git repository'; emit end 1; exit 0; fi`,
    `emit branch "$(${g} symbolic-ref --short -q HEAD 2>/dev/null)"`,
    `emit sha "$(${g} rev-parse HEAD 2>/dev/null)"`,
    `emit short "$(${g} rev-parse --short HEAD 2>/dev/null)"`,
    `emit subject "$(${g} log -1 --format=%s 2>/dev/null)"`,
    `emit dirty "$(${g} status --porcelain 2>/dev/null | wc -l | tr -d ' ')"`,
    `emit upstream "$(${g} rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null)"`,
    `emit counts "$(${g} rev-list --left-right --count 'HEAD...@{u}' 2>/dev/null)"`,
    `emit origin "$(${g} config --get remote.origin.url 2>/dev/null)"`,
    "emit end 1"
  ].join("\n");
}
var SHA = /^[0-9a-f]{7,64}$/;
function parseGitFields(fields) {
  if (fields.error) return { ok: false, reason: fields.error };
  const sha = (fields.sha ?? "").trim();
  if (sha && !SHA.test(sha)) return { ok: false, reason: "unexpected output" };
  const short = (fields.short ?? "").trim();
  const upstream = (fields.upstream ?? "").trim();
  const counts = (fields.counts ?? "").trim().match(/^(\d+)\s+(\d+)$/);
  const info = { dirty: Math.max(0, parseInt(fields.dirty ?? "0", 10) || 0) };
  const branch = (fields.branch ?? "").trim();
  if (branch) info.branch = branch;
  if (sha) {
    info.sha = sha;
    info.short = SHA.test(short) ? short : sha.slice(0, 7);
    info.subject = (fields.subject ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  }
  if (upstream && counts) Object.assign(info, { upstream, ahead: Number(counts[1]), behind: Number(counts[2]) });
  else if (upstream) info.upstream = upstream;
  const origin = normalizeGitUrl(fields.origin);
  if (origin) info.origin = origin;
  return { ok: true, info };
}
function parseGitScriptOutput(output, delimiter) {
  const prefix = `${delimiter} `;
  const fields = {};
  let ended = false;
  for (const raw of output.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line.startsWith(prefix)) continue;
    const body = line.slice(prefix.length);
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq);
    if (key === "end") ended = true;
    else if (!(key in fields)) fields[key] = body.slice(eq + 1);
  }
  if (!Object.keys(fields).length && !ended) return { ok: false, reason: "no output from the remote" };
  if (!ended) return { ok: false, reason: "incomplete output" };
  return parseGitFields(fields);
}
function execGit(cwd, args, timeoutSeconds = GIT_TIMEOUT_SECONDS) {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", cwd, ...args], {
      timeout: timeoutSeconds * 1e3,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" }
    }, (error, stdout) => {
      if (!error) return resolve(stdout);
      const failure = error;
      if (failure.code === "ENOENT") return reject(new Error("git not installed"));
      if (failure.killed) return reject(new Error(`timed out after ${timeoutSeconds} s`));
      resolve(void 0);
    });
  });
}
async function gatherLocalGit(cwd, git = (args) => execGit(cwd, args)) {
  try {
    if ((await git(["rev-parse", "--is-inside-work-tree"]))?.trim() !== "true") return { ok: false, reason: "not a git repository" };
    const [branch, sha, short, subject, status, upstream, counts, origin] = await Promise.all([
      git(["symbolic-ref", "--short", "-q", "HEAD"]),
      git(["rev-parse", "HEAD"]),
      git(["rev-parse", "--short", "HEAD"]),
      git(["log", "-1", "--format=%s"]),
      git(["status", "--porcelain"]),
      git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
      git(["rev-list", "--left-right", "--count", "HEAD...@{u}"]),
      git(["config", "--get", "remote.origin.url"])
    ]);
    return parseGitFields({
      branch: branch?.trim() ?? "",
      sha: sha?.trim() ?? "",
      short: short?.trim() ?? "",
      subject: firstLine(subject ?? ""),
      dirty: String((status ?? "").split("\n").filter(Boolean).length),
      upstream: upstream?.trim() ?? "",
      counts: counts?.trim() ?? "",
      origin: origin?.trim() ?? ""
    });
  } catch (error) {
    return { ok: false, reason: firstLine(error.message) };
  }
}
var localProbe = {
  async hasCommit(repo, sha) {
    try {
      return await execGit(repo, ["cat-file", "-e", `${sha}^{commit}`]) !== void 0;
    } catch {
      return false;
    }
  },
  async counts(repo, remoteSha, localSha) {
    try {
      const out = (await execGit(repo, ["rev-list", "--left-right", "--count", `${remoteSha}...${localSha}`]))?.trim().match(/^(\d+)\s+(\d+)$/);
      return out ? { remoteOnly: Number(out[1]), localOnly: Number(out[2]) } : void 0;
    } catch {
      return void 0;
    }
  }
};
function describeCounts(label, localLabel, counts, local) {
  if (!counts.remoteOnly && !counts.localOnly) return `${label}: same commit as ${localLabel}`;
  const parts = [counts.remoteOnly ? `${counts.remoteOnly} ahead` : "", counts.localOnly ? `${counts.localOnly} behind` : ""].filter(Boolean);
  const text = counts.localOnly ? parts.join(", ") : `${parts[0]} of`;
  return `${label}: ${text} ${localLabel} (${local.branch ?? "detached"} ${local.short})`;
}
async function compareGit(entries, probe = localProbe) {
  const locals = entries.filter((e) => e.repo !== void 0 && e.result.ok);
  const remotes = entries.filter((e) => e.repo === void 0 && e.result.ok);
  const unmatched = [];
  const lines = await Promise.all(remotes.map(async (remote) => {
    const info = remote.result.info;
    const linked = remote.link ? locals.find((l) => l.label === remote.link) : void 0;
    const local = linked ?? locals.find((l) => l.label === LOCAL_LABEL);
    if (!local) {
      unmatched.push(remote);
      return void 0;
    }
    const localInfo = local.result.info;
    if (!info.origin || info.origin !== localInfo.origin) {
      unmatched.push(remote);
      return linked ? `${remote.label}: ${local.label} has a different origin; not compared` : void 0;
    }
    if (!info.sha) return void 0;
    if (!localInfo.sha) return `${remote.label}: ${local.label} repo has no commits`;
    if (info.sha === localInfo.sha) return `${remote.label}: same commit as ${local.label}`;
    if (!await probe.hasCommit(local.repo, info.sha)) return `${remote.label}: HEAD ${info.short} not in ${local.label} repo (git fetch?)`;
    const counts = await probe.counts(local.repo, info.sha, localInfo.sha);
    return counts ? describeCounts(remote.label, local.label, counts, localInfo) : `${remote.label}: could not compare with ${local.label}`;
  }));
  const out = lines.filter((line) => line !== void 0);
  const groups = /* @__PURE__ */ new Map();
  for (const entry of remotes.filter((e) => unmatched.includes(e))) {
    const info = entry.result.info;
    if (!info.origin || !info.sha) continue;
    groups.set(info.origin, [...groups.get(info.origin) ?? [], entry]);
  }
  for (const group of groups.values()) {
    const [first, ...others] = group;
    const base = first.result.info;
    for (const other of others) {
      const info = other.result.info;
      out.push(info.sha === base.sha ? `${other.label}: same commit as ${first.label}` : `${other.label}: different commit from ${first.label} (${info.short} vs ${base.short})`);
    }
  }
  return out;
}
var clip = (text, max) => text.length > max ? `${text.slice(0, max - 1)}\u2026` : text;
function formatGitLine(label, result) {
  if (!result.ok) return `- ${label}: git: unavailable (${result.reason})`;
  const { info } = result;
  const where = info.sha ? `${info.branch ?? "detached"} ${info.short} "${clip(info.subject ?? "", GIT_SUBJECT_MAX)}"` : `${info.branch ?? "detached"} (no commits yet)`;
  const dirty = info.dirty ? `${info.dirty} dirty` : "clean";
  let upstream = "no upstream";
  if (info.upstream) {
    if (info.ahead === void 0 || info.behind === void 0) upstream = `upstream ${info.upstream}`;
    else if (!info.ahead && !info.behind) upstream = `in sync with ${info.upstream}`;
    else upstream = `${[info.ahead ? `ahead ${info.ahead}` : "", info.behind ? `behind ${info.behind}` : ""].filter(Boolean).join(", ")} of ${info.upstream}`;
  }
  return `- ${label}: ${where}; ${dirty}; ${upstream}; ${info.origin ?? "no origin"}`;
}
function formatGitBlock(entries, comparisons) {
  if (!entries.length) return [];
  return ["Git:", ...entries.map((e) => formatGitLine(e.label, e.result)), ...comparisons.map((line) => `  ${line}`)];
}
export {
  GIT_SUBJECT_MAX,
  GIT_TIMEOUT_SECONDS,
  LOCAL_LABEL,
  buildGitScript,
  compareGit,
  describeCounts,
  execGit,
  formatGitBlock,
  formatGitLine,
  gatherLocalGit,
  localProbe,
  newGitDelimiter,
  normalizeGitUrl,
  parseGitFields,
  parseGitScriptOutput
};
