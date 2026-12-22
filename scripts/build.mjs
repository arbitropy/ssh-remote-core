// Transpiles every src/**/*.ts file one-to-one (unbundled, ESM, node20) into dist/**/*.js, so products load plain JavaScript
// and nothing is compiled at install time. Relative `.ts` import specifiers become `.js`; the askpass helper is copied as is
// (src/ssh/openssh.ts resolves it with `new URL("./askpass-helper.mjs", import.meta.url)`, which works from dist too).
// Run via `npm run build`; `outdir` lets the test rebuild into a temp dir.
import { build } from "esbuild";
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(root, "src");

/** Files copied next to the transpiled modules. */
export const ASSETS = ["ssh/askpass-helper.mjs"];

/** Every .ts file under `dir`, as paths relative to src. */
function sources(dir = srcDir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [relative(srcDir, path)] : [];
  }).sort();
}

/** Keeps relative imports as imports (one output file per source file) and renames their `.ts` extension. */
const relativeTsToJs = {
  name: "relative-ts-to-js",
  setup(b) {
    b.onResolve({ filter: /^\.\.?\/.*\.ts$/ }, (args) => ({ path: args.path.replace(/\.ts$/, ".js"), external: true }));
  },
};

export async function buildCore(outdir = join(root, "dist")) {
  rmSync(outdir, { recursive: true, force: true });
  await build({
    entryPoints: sources().map((file) => join(srcDir, file)),
    outdir,
    outbase: srcDir,
    bundle: true, // only so the plugin can rewrite specifiers: packages and relative imports all stay external
    packages: "external",
    plugins: [relativeTsToJs],
    platform: "node",
    format: "esm",
    target: "node20",
    sourcemap: false,
    minify: false,
    legalComments: "none",
    logLevel: "warning",
  });
  for (const asset of ASSETS) {
    mkdirSync(dirname(join(outdir, asset)), { recursive: true });
    copyFileSync(join(srcDir, asset), join(outdir, asset));
  }
  return outdir;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildCore();
