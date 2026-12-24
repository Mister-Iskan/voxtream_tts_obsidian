import esbuild from "esbuild";
import process from "process";
import { builtinModules } from "node:module";
import { createReadStream, readFileSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";

const notices = ["LICENSE", "THIRD_PARTY_NOTICES.txt"]
  .map((file) => readFileSync(join(import.meta.dirname, file), "utf8").trimEnd())
  .join("\n\n");

const banner = `/*
VoXtream3 runtime: module

${notices}
*/
`;

const prod = process.argv[2] === "production";
const dist = join(import.meta.dirname, "dist");
const { version } = JSON.parse(readFileSync(join(import.meta.dirname, "manifest.json"), "utf8"));
const artifacts = new Map();

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

const context = await esbuild.context({
  banner: {
    js: banner
  },
  entryPoints: ["src/main.ts"],
  loader: { ".py": "text" },
  bundle: true,
  external: [
    "obsidian",
    "electron",
    "@codemirror/autocomplete",
    "@codemirror/collab",
    "@codemirror/commands",
    "@codemirror/language",
    "@codemirror/lint",
    "@codemirror/search",
    "@codemirror/state",
    "@codemirror/view",
    "@lezer/common",
    "@lezer/highlight",
    "@lezer/lr",
    ...builtinModules
  ],
  format: "cjs",
  charset: "utf8",
  target: "es2018",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  outfile: join(import.meta.dirname, "main.js"),
  minify: prod
});

if (prod) {
  await context.rebuild();
  await context.dispose();
  await mkdir(dist, { recursive: true });
  const files = ["main.js", "styles.css", "manifest.json", "LICENSE", "THIRD_PARTY_NOTICES.txt"];
  for (const file of files) {
    await copyFile(join(import.meta.dirname, file), join(dist, file));
    artifacts.set(file, await sha256(join(dist, file)));
  }
  const sums = [...artifacts.keys()].sort().map(file => `${artifacts.get(file)}  ${file}`);
  await writeFile(join(dist, `SHA256SUMS-${version}`), sums.join("\n") + "\n");
} else {
  await context.watch();
}
