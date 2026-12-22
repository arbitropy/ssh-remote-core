// src/ssh/login-errors.ts
var SshLoginError = class extends Error {
  reason;
  promptOutcome;
  detail;
  keyPath;
  knownHostsName;
  /** The saved ssh command, set by the pool so the message can end with it. */
  command;
  constructor(init) {
    super(`SSH login${init.label ? ` to ${init.label}` : ""} failed (${init.reason}): ${init.detail}`);
    this.name = "SshLoginError";
    this.reason = init.reason;
    this.detail = init.detail;
    this.promptOutcome = init.promptOutcome;
    this.keyPath = init.keyPath;
    this.knownHostsName = init.knownHostsName;
  }
};
var ANSWERED = /* @__PURE__ */ new Set(["answered", "legacy-trusted"]);
var unanswered = (records, kind) => records.find((record) => record.kind === kind && !ANSWERED.has(record.outcome));
var NOISE = /^(?:Warning: Permanently added|Authenticated to |Pseudo-terminal will not be allocated|Connection to .* closed\.?$|Transferred: |Bytes per second)/;
var sshErrorLines = (log) => log.split("\n").map((line) => line.trim()).filter((line) => line && !NOISE.test(line));
function classifyLogin(log, prompts, where) {
  const lines = sshErrorLines(log);
  const detail = lines.join("\n") || "ssh exited without an error message";
  const base = { detail, knownHostsName: where.knownHostsName, label: where.label };
  const hostkey = prompts.find((record) => record.kind === "hostkey");
  const passphrase = unanswered(prompts, "passphrase") ?? prompts.find((record) => record.kind === "passphrase");
  const keyPath = passphrase ? /passphrase for(?: key)? '([^']+)'/i.exec(passphrase.prompt)?.[1] : void 0;
  if (/IDENTIFICATION HAS CHANGED/i.test(log)) return new SshLoginError({ ...base, reason: "host-key-changed" });
  if (/Host key verification failed/i.test(log)) return new SshLoginError({ ...base, reason: "unknown-host", promptOutcome: hostkey?.outcome });
  if (/Permission denied/i.test(log)) {
    const openPassphrase = unanswered(prompts, "passphrase");
    if (openPassphrase) return new SshLoginError({ ...base, reason: "passphrase", promptOutcome: openPassphrase.outcome, keyPath });
    const password = unanswered(prompts, "password") ?? prompts.find((record) => record.kind === "password");
    if (password) return new SshLoginError({ ...base, reason: "password", promptOutcome: password.outcome });
    const secret = unanswered(prompts, "secret");
    if (secret) return new SshLoginError({ ...base, reason: "password", promptOutcome: secret.outcome });
    if (passphrase) return new SshLoginError({ ...base, reason: "passphrase", promptOutcome: passphrase.outcome, keyPath });
    return new SshLoginError({ ...base, reason: "keys-rejected" });
  }
  if (/Could not resolve hostname|Name or service not known|Connection refused|Connection timed out|Operation timed out|No route to host|Network is unreachable|Connection closed by|Connection reset|kex_exchange_identification|banner exchange|ssh_exchange_identification|Temporary failure in name resolution/i.test(log)) {
    return new SshLoginError({ ...base, reason: "network" });
  }
  return new SshLoginError({ ...base, reason: "other" });
}
var TELL_USER = "Tell the user; do not work around this with ssh/scp in Bash or by editing ssh-remote or ~/.ssh files.";
function why(outcome) {
  switch (outcome) {
    case "no-desktop":
      return "there is no desktop here to ask you";
    case "no-dialog-program":
      return "no dialog program (kdialog, zenity or ssh-askpass) is installed to ask you";
    case "declined":
      return "the dialog was declined or closed";
    case "timeout":
      return "the dialog timed out";
    default:
      return "it could not be asked here";
  }
}
var IDLE_WORDS = { s: "second", m: "minute", h: "hour", d: "day", w: "week" };
function idleText(idle) {
  const match = /^(\d+)([smhdw]?)$/.exec(idle ?? "4h");
  if (!match) return "a while";
  const n = Number(match[1]);
  const unit = IDLE_WORDS[match[2] || "s"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}
function describeLoginError(error, options) {
  const { project, loginCommand } = options;
  const run = (what) => loginCommand ? `Run \`${loginCommand}\` in a terminal${what}, then try again.` : `Connect ${project} again from pi and answer the prompt${what}.`;
  const dest = error.knownHostsName ?? project;
  const destination = error.command?.replace(/^\s*ssh\s+/, "").trim() || dest;
  let text;
  switch (error.reason) {
    case "unknown-host":
      text = error.promptOutcome === "declined" || error.promptOutcome === "timeout" ? `The host key for ${project} was not accepted (the dialog was declined, closed or timed out).` : error.promptOutcome === "no-dialog-program" ? `${project}'s host key is not in your known_hosts and no dialog program (kdialog, zenity or ssh-askpass) is installed to ask you. ${run(" (it shows the key to accept)")}` : `${project}'s host key is not in your known_hosts and there is no desktop here to ask you. ${run(" (it shows the key to accept)")}`;
      break;
    case "host-key-changed":
      text = `The host key of ${project} has CHANGED from the one in known_hosts: possibly a reinstalled server or an impersonation. Nothing was sent. Check it and fix known_hosts yourself (ssh-keygen -R ${dest}).`;
      break;
    case "passphrase": {
      const key = error.keyPath ?? "the key";
      text = error.promptOutcome === "answered" ? `The passphrase for ${key} was not accepted.` : `ssh needs the passphrase for ${key} and ${why(error.promptOutcome)}. Run \`ssh-add ${key}\`${loginCommand ? ` (or \`${loginCommand}\`)` : " (or connect again from pi and answer the prompt)"} in a terminal, then try again.`;
      break;
    }
    case "password":
      text = error.promptOutcome === "answered" ? `${project} did not accept the password. Installing a key (ssh-copy-id) avoids passwords.` : `${project} needs a password and ${why(error.promptOutcome)}. ${loginCommand ? `Run \`${loginCommand}\` in a terminal; the login is then shared by all sessions until it has been idle for ${idleText(options.idle)}.` : `Connect ${project} again from pi and answer the prompt.`} Installing a key (ssh-copy-id) avoids this.`;
      break;
    case "keys-rejected":
      text = `${project} rejected every key ssh offered. Install a key on the server (ssh-copy-id ${destination}) or set the right IdentityFile in ~/.ssh/config.`;
      break;
    case "network":
      return `Could not reach ${project}: ${error.detail.split("\n")[0]}. Check that the host is on and reachable.${error.command ? `
SSH command: ${error.command}` : ""}`;
    default:
      text = `SSH login to ${project} failed: ${error.detail.split("\n").slice(0, 3).join("; ")}`;
  }
  return `${text} ${TELL_USER}${error.command ? `
SSH command: ${error.command}` : ""}`;
}
export {
  SshLoginError,
  classifyLogin,
  describeLoginError,
  idleText,
  sshErrorLines
};
