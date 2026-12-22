// src/ssh/verify.ts
import { posix } from "node:path";
import { execRemote } from "../exec.js";
import { quote } from "../shell.js";
import { HOME_CWD } from "../catalog.js";
import { describeLoginError, SshLoginError } from "./login-errors.js";
async function checkDirectory(client, cwd) {
  const base = cwd === HOME_CWD ? "" : posix.basename(cwd.replace(/\/+$/, ""));
  const cd = cwd === HOME_CWD ? "cd -- ~" : `cd -- ${quote(cwd)}`;
  const script = [
    "home=$(cd ~ && pwd -P)",
    `if ${cd} 2>/dev/null; then printf 'ok\\n%s\\n%s\\n' "$(pwd -P)" "$home"; else printf 'missing\\n%s\\n' "$home"; ${base && base !== "." && base !== ".." ? `[ -d "$home"/${quote(base)} ] && printf '%s\\n' "$home/"${quote(base)}` : "true"}; fi`,
    "true"
  ].join("\n");
  const lines = (await execRemote(client, script)).toString().split("\n").map((line) => line.trimEnd());
  if (lines[0] === "ok" && lines[1]) return { exists: true, cwd: lines[1], home: lines[2] ?? "" };
  if (lines[0] === "missing" && lines[1]) return { exists: false, home: lines[1], ...lines[2] ? { suggestion: lines[2] } : {} };
  throw new Error(`Could not check the directory ${cwd}: unexpected answer from the host`);
}
function probeFailure(error, project, loginCommand, idle) {
  if (!(error instanceof SshLoginError)) throw error;
  const copy = Object.assign(Object.create(Object.getPrototypeOf(error)), error, { command: void 0 });
  if (error.reason === "network") return { kind: "network", text: `${error.detail.split("\n")[0]}. Check that the host is on and reachable.` };
  return { kind: "login", text: describeLoginError(copy, { project, loginCommand, idle }) };
}
function probeDirectoryResult(check, cwd) {
  return check.exists ? { kind: "ok", cwd: check.cwd } : { kind: "missing-dir", cwd, home: check.home, suggestion: check.suggestion };
}
function probeMessage(verb, name, probe, summary) {
  switch (probe.kind) {
    case "missing-dir":
      return `Directory ${probe.cwd} does not exist on ${name} (its home is ${probe.home}).${probe.suggestion ? ` Did you mean ${probe.suggestion}?` : ""} Not saved; ask the user which directory to use.`;
    case "network":
      return verb === "add" ? `Saved ${name}, but could not reach it now: ${probe.text}` : `${summary} Could not reach it now: ${probe.text}`;
    case "login":
      return verb === "add" ? `Saved ${name}. Connecting needs the user: ${probe.text}` : `${summary} Connecting needs the user: ${probe.text}`;
  }
}
export {
  checkDirectory,
  probeDirectoryResult,
  probeFailure,
  probeMessage
};
