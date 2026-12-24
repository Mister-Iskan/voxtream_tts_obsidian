import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

test("builds exclude private paths, legacy runtime metadata and archives", (context) => {
  const project = resolve(import.meta.dirname, "..");
  const root = mkdtempSync(join(project, "node_modules", "private-checkout-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "dist"));
  mkdirSync(join(root, "release"));
  writeFileSync(join(root, "release/runtime.json"), "private invalid metadata");
  for (const file of ["esbuild.config.mjs", "LICENSE", "THIRD_PARTY_NOTICES.txt", "styles.css"]) {
    copyFileSync(join(project, file), join(root, file));
  }
  writeFileSync(join(root, "src/main.ts"), 'import source from "./helper.py"; console.log(source);');
  writeFileSync(join(root, "src/helper.py"), "embedded helper");
  writeFileSync(join(root, "manifest.json"), JSON.stringify({ version: "fixture" }));
  const hash = data => createHash("sha256").update(data).digest("hex");
  writeFileSync(join(root, "dist/runtime.json"), JSON.stringify({ localPath: root }));
  writeFileSync(join(root, "dist/voxtream3-models-darwin-arm64.tar.gz"), "legacy");
  execFileSync(process.execPath, ["esbuild.config.mjs", "production"], {
    cwd: root, env: { ...process.env, VOXTREAM_RELEASE_URL: "https://private.example/?token=secret" }, stdio: "pipe"
  });
  const local = readFileSync(join(root, "main.js"), "utf8");
  const sums = readFileSync(join(root, "dist/SHA256SUMS-fixture"), "utf8");
  for (const file of ["main.js", "styles.css", "manifest.json", "LICENSE", "THIRD_PARTY_NOTICES.txt"]) {
    assert.ok(sums.includes(`${hash(readFileSync(join(root, "dist", file)))}  ${file}\n`));
  }
  for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.txt"]) {
    assert.ok(local.includes(readFileSync(join(project, file), "utf8").trimEnd()));
  }
  assert.match(local, /embedded helper/);
  assert.doesNotMatch(local + sums, /private-checkout-|private\.example|runtime\.json|\.tar\.gz/);
});
