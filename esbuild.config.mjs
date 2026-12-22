import esbuild from "esbuild";
import process from "process";
import builtins from "builtin-modules";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, writeFile } from "node:fs/promises";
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
const manifests = { "darwin-arm64": "runtime.json", "win32-x64": "runtime-win32-x64.json" };
const configured = process.env.VOXTREAM_RELEASE_URL;
let source = "";
if (configured) {
  const url = URL.canParse(configured) ? new URL(configured) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("VOXTREAM_RELEASE_URL must be a public HTTPS directory without credentials, query or fragment.");
  }
  source = url.href.replace(/\/$/, "");
}
const distributions = {};
const artifacts = new Map();

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

for (const [target, filename] of Object.entries(manifests)) {
  const metadata = join(dist, filename);
  if (!existsSync(metadata)) continue;
  const runtime = JSON.parse(readFileSync(metadata, "utf8"));
  const { platform = "darwin-arm64", bytes, checks, archives } = runtime;
  if (platform !== target || runtime.version !== version) {
    throw new Error(`Expected ${target} version ${version} in ${filename}.`);
  }
  const expected = ["runtime", "models"].map(part => `voxtream3-${part}-${target}.tar.gz`);
  if (archives.length !== expected.length || archives.some(({ name }, index) => name !== expected[index])) {
    throw new Error(`Unexpected archive names in ${filename}.`);
  }
  if (prod) artifacts.set(filename, await sha256(metadata));
  for (const archive of archives) {
    const file = join(dist, archive.name);
    if (!existsSync(file)) {
      if (prod && !source) throw new Error(`Missing archive: ${archive.name}.`);
      continue;
    }
    if (prod) {
      const details = await lstat(file);
      if (!details.isFile() || details.size !== archive.bytes || await sha256(file) !== archive.sha256) {
        throw new Error(`Invalid archive: ${archive.name}.`);
      }
      artifacts.set(archive.name, archive.sha256);
    }
  }
  distributions[target] = {
    version, bytes, checks, source,
    archives: archives.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 }))
  };
}
if (configured && !Object.keys(distributions).length) {
  throw new Error("Run npm run pack:runtime or npm run pack:windows first.");
}

const context = await esbuild.context({
  banner: {
    js: banner
  },
  entryPoints: ["src/main.ts"],
  define: { VOXTREAM_PACKAGE: JSON.stringify(distributions) },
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
    ...builtins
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
