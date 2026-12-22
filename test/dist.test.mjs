// The committed dist/ must match what src/ builds to, and the package's exports must cover every module.
// Run: npm run build
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const haveEsbuild = existsSync(join(root, "node_modules", "esbuild"));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const files = (dir, base = dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  return entry.isDirectory() ? files(path, base) : [relative(base, path)];
}).sort();

test("dist is up to date: a fresh build is byte-identical to the committed one", { skip: haveEsbuild ? false : "esbuild is not installed" }, async () => {
  const { buildCore } = await import("../scripts/build.mjs");
  const dir = mkdtempSync(join(tmpdir(), "core-dist-"));
  try {
    await buildCore(dir);
    assert.ok(existsSync(join(root, "dist")), "dist/ is missing: run npm run build");
    assert.deepEqual(files(dir), files(join(root, "dist")), "dist/ has different files: run npm run build");
    for (const name of files(dir)) assert.ok(readFileSync(join(dir, name)).equals(readFileSync(join(root, "dist", name))), `dist/${name} is stale: run npm run build`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("dist is plain ESM: no .ts specifiers, no TypeScript left", () => {
  for (const name of files(join(root, "dist"))) {
    const text = readFileSync(join(root, "dist", name), "utf8");
    assert.doesNotMatch(text, /from "\.\.?\/[^"]*\.ts"|import\("\.\.?\/[^"]*\.ts"\)/, `dist/${name} imports a .ts file`);
    assert.doesNotMatch(text, /^\s*import type\b|^\s*export type\b/m, `dist/${name} still has type syntax`);
  }
});

test("exports map every src module to its types and dist file, plus the askpass helper and package.json", () => {
  const modules = files(join(root, "src")).filter((name) => name.endsWith(".ts")).map((name) => name.slice(0, -3));
  assert.ok(modules.length > 0);
  for (const name of modules) {
    assert.deepEqual(pkg.exports[`./${name}`], { types: `./src/${name}.ts`, default: `./dist/${name}.js` }, `exports["./${name}"]`);
    assert.ok(existsSync(join(root, "dist", `${name}.js`)), `dist/${name}.js is missing`);
  }
  assert.equal(pkg.exports["./ssh/askpass-helper.mjs"], "./dist/ssh/askpass-helper.mjs");
  assert.equal(pkg.exports["./package.json"], "./package.json");
  assert.deepEqual(Object.keys(pkg.exports).sort(), [...modules.map((name) => `./${name}`), "./ssh/askpass-helper.mjs", "./package.json"].sort());
  for (const target of Object.values(pkg.exports).flatMap((value) => (typeof value === "string" ? [value] : Object.values(value)))) assert.ok(existsSync(join(root, target)), `${target} is missing`);
});

test("the askpass helper sits next to the transpiled openssh module and matches src", () => {
  assert.ok(readFileSync(join(root, "dist", "ssh", "askpass-helper.mjs")).equals(readFileSync(join(root, "src", "ssh", "askpass-helper.mjs"))));
  assert.match(readFileSync(join(root, "dist", "ssh", "openssh.js"), "utf8"), /new URL\("\.\/askpass-helper\.mjs", import\.meta\.url\)/);
});

test("the package loads through its own exports as plain JavaScript", async () => {
  const exec = await import("ssh-remote-core/exec");
  assert.equal(typeof exec.execRemote, "function");
  const { createOpenSsh } = await import("ssh-remote-core/ssh/openssh");
  assert.equal(typeof createOpenSsh, "function");
});
