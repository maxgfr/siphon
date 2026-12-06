// Reproducible self-contained browser module from the pinned packages.
import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";
const version = JSON.parse(await readFile("node_modules/llm-connect/package.json", "utf8")).version;
const result = await build({
  stdin: { contents: 'export { sealedStore } from "llm-connect/sealed-store";', resolveDir: process.cwd() },
  bundle: true, platform: "browser", format: "esm", minify: true, write: false,
  legalComments: "eof", banner: { js: `/* Generated from llm-connect@${version} and pqbox (MIT); do not edit. */` },
});
const dest = "web/vendor/llm-connect-sealed-store.js";
const bytes = result.outputFiles[0].contents;
if (process.argv.includes("--check")) {
  if (!(await readFile(dest)).equals(Buffer.from(bytes))) throw new Error("Vendor bundle is stale; run npm run vendor:secrets");
} else await writeFile(dest, bytes);
