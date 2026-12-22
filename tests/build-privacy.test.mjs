import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

test("local builds do not embed the checkout path and network builds reject private URLs", (context) => {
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
  writeFileSync(join(root, "src/main.ts"), "export default VOXTREAM_PACKAGE;");
  writeFileSync(join(root, "manifest.json"), JSON.stringify({ version: "fixture" }));
  const hash = data => createHash("sha256").update(data).digest("hex");
  const manifest = (target) => ({
    version: "fixture", bytes: 42, checks: "checksum", localPath: root,
    archives: ["runtime", "models"].map(part => ({
      name: `voxtream3-${part}-${target}.tar.gz`, bytes: 7, sha256: hash("fixture"), localPath: root
    }))
  });
  const mac = join(root, "dist/runtime.json");
  const windows = join(root, "dist/runtime-win32-x64.json");
  const archive = join(root, "dist/voxtream3-runtime-darwin-arm64.tar.gz");
  for (const target of ["darwin-arm64", "win32-x64"]) {
    for (const { name } of manifest(target).archives) writeFileSync(join(root, "dist", name), "fixture");
  }
  writeFileSync(mac, JSON.stringify(manifest("darwin-arm64")));
  const build = (url) => {
    execFileSync(process.execPath, ["esbuild.config.mjs", "production"], {
      cwd: root, env: { ...process.env, VOXTREAM_RELEASE_URL: url }, stdio: "pipe"
    });
    return readFileSync(join(root, "main.js"), "utf8");
  };
  const local = build("");
  const sums = readFileSync(join(root, "dist/SHA256SUMS-fixture"), "utf8");
  for (const file of ["main.js", "styles.css", "manifest.json", "LICENSE", "THIRD_PARTY_NOTICES.txt",
    "runtime.json", ...manifest("darwin-arm64").archives.map(({ name }) => name)]) {
    assert.ok(sums.includes(`${hash(readFileSync(join(root, "dist", file)))}  ${file}\n`));
  }
  assert.doesNotMatch(sums, /win32-x64|release/);
  writeFileSync(archive, "broken");
  assert.throws(() => build(""), /Invalid archive/);
  rmSync(archive);
  assert.throws(() => build(""), /Missing archive/);
  assert.match(build("https://example.org/releases"), /darwin-arm64/);
  writeFileSync(archive, "fixture");
  for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.txt"]) {
    assert.ok(local.includes(readFileSync(join(project, file), "utf8").trimEnd()));
  }
  assert.doesNotMatch(local, /private-checkout-/);
  assert.match(local, /runtime-darwin-arm64\.tar\.gz/);
  assert.doesNotMatch(local, /win32-x64/);
  const win = { ...manifest("win32-x64"), platform: "win32-x64" };
  writeFileSync(windows, JSON.stringify(win));
  const universal = build("https://example.org/releases/");
  assert.match(universal, /https:\/\/example\.org\/releases/);
  assert.match(universal, /models-win32-x64\.tar\.gz/);
  assert.match(universal, /models-darwin-arm64\.tar\.gz/);
  assert.doesNotMatch(universal, /private-checkout-/);
  for (const url of ["https://user:pass@example.org", "https://example.org/?token=test", "https://example.org/#private"]) {
    assert.throws(() => build(url), /public HTTPS directory/);
  }
  rmSync(mac);
  assert.doesNotMatch(build(""), /darwin-arm64/);
  for (const invalid of [{ version: "old" }, { platform: "darwin-arm64" }, manifest("darwin-arm64")]) {
    writeFileSync(windows, JSON.stringify({ ...win, ...invalid }));
    assert.throws(() => build(""), /runtime-win32-x64\.json/);
  }
  rmSync(windows);
  assert.throws(() => build("https://example.org"), /pack:runtime/);
  assert.doesNotMatch(build(""), /win32-x64|darwin-arm64/);
});
