// src/copy.ts
import { LOCAL_FOCUS } from "./catalog.js";
var MAX_COPY_BYTES = 50 * 1024 * 1024;
function parseCopyEndpoint(value, param) {
  const text = typeof value === "string" ? value.trim() : "";
  const colon = text.indexOf(":");
  const project = colon > 0 ? text.slice(0, colon).trim() : "";
  const path = colon > 0 ? text.slice(colon + 1) : "";
  if (!project || !path.trim()) {
    throw new Error(`${param} must be ${LOCAL_FOCUS}:<path> or <project>:<path>${text ? `, got "${text}"` : ""}`);
  }
  return { project, path };
}
function parseCopyArgs(words) {
  const overwrite = words.includes("--overwrite");
  const rest = words.filter((word) => word !== "--overwrite");
  const unknown = rest.find((word) => word.startsWith("--"));
  if (unknown || rest.length !== 2) throw new Error(`${unknown ? `Unknown option ${unknown}. ` : ""}Usage: /remote copy FROM TO [--overwrite] (FROM and TO are local:<path> or <project>:<path>)`);
  return { from: rest[0], to: rest[1], overwrite };
}
var copyDirectoryMessage = (label) => `Source is a directory: ${label}. copy handles regular files only; for a directory, use bash with tar (for example tar -cf - -C DIR . on one side and tar -xf - -C DIR on the other).`;
var copyTooLargeMessage = (label, sizeText, limitText) => `Source is ${sizeText}, above the ${limitText} copy limit: ${label}. Use bash (scp, rsync, or tar over ssh) for larger files.`;
export {
  MAX_COPY_BYTES,
  copyDirectoryMessage,
  copyTooLargeMessage,
  parseCopyArgs,
  parseCopyEndpoint
};
