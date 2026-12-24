import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

const project = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(project, "manifest.json"), "utf8"));

test("plugin ID follows Obsidian's manifest guidelines", () => {
  assert.match(manifest.id, /^[a-z]+(?:-[a-z]+)*$/);
  assert.doesNotMatch(manifest.id, /obsidian|plugin$/);
});

test("sync ships the module build and preserves settings and voices", (context) => {
  const scratch = mkdtempSync(join(tmpdir(), "voxtream-sync-"));
  context.after(() => rmSync(scratch, { recursive: true, force: true }));
  const source = join(scratch, "source");
  const target = join(scratch, "plugins", manifest.id);
  const syncScript = join(source, "scripts", "sync-plugin.mjs");
  mkdirSync(dirname(syncScript), { recursive: true });
  mkdirSync(join(target, "voices"), { recursive: true });
  copyFileSync(join(project, "scripts", "sync-plugin.mjs"), syncScript);
  for (const file of ["manifest.json", "versions.json", "styles.css", "THIRD_PARTY_NOTICES.txt"]) {
    copyFileSync(join(project, file), join(source, file));
  }
  const settings = join(target, "data.json");
  const voice = join(target, "voices", "sample.mp3");
  writeFileSync(settings, "{}");
  writeFileSync(voice, "existing audio");

  const sourceMain = join(source, "main.js");
  const main = "/*\nVoXtream3 runtime: module\n*/\n";
  const sync = () => execFileSync(process.execPath, [syncScript], {
    env: { ...process.env, OBSIDIAN_PLUGIN_DIR: target }, stdio: "pipe"
  });
  writeFileSync(sourceMain, main);
  sync();
  sync();
  assert.deepEqual(readdirSync(target).sort(), [
    "THIRD_PARTY_NOTICES.txt", "data.json", "main.js", "manifest.json", "styles.css", "versions.json", "voices"
  ]);
  assert.equal(readFileSync(settings, "utf8"), "{}");
  assert.equal(readFileSync(voice, "utf8"), "existing audio");

  writeFileSync(sourceMain, "/*\nVoXtream3 runtime: bundled\n*/\n");
  assert.throws(sync, /Нужна сборка с tts_core/);
  assert.equal(readFileSync(join(target, "main.js"), "utf8"), main);
});
