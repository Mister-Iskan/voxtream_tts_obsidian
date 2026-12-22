import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";

const bundled = await build({
  stdin: {
    contents: 'export { observeVoiceFiles } from "./voice-files"; export { readSettings } from "./types";',
    resolveDir: resolve(import.meta.dirname, "../src")
  },
  bundle: true, write: false, platform: "node", format: "esm"
});
const source = Buffer.from(bundled.outputFiles[0].text).toString("base64");
const { observeVoiceFiles, readSettings } = await import(`data:text/javascript;base64,${source}`);

async function waitForFiles(events, predicate) {
  for await (const [files] of on(events, "files", { signal: AbortSignal.timeout(3000) })) {
    if (predicate(files)) return files;
  }
}

test("lists actual MP3 files and refreshes when voices are copied or removed", async () => {
  const root = await mkdtemp(join(tmpdir(), "voxtream-voices-"));
  const directory = join(root, "voices");
  const events = new EventEmitter();
  const observer = observeVoiceFiles(directory, (files) => events.emit("files", files));
  try {
    assert.deepEqual(await waitForFiles(events, (files) => files !== null), []);
    const added = waitForFiles(events, (files) => files?.length === 2);
    await mkdir(join(directory, "папка.mp3"));
    await writeFile(join(directory, "README.md"), "");
    await writeFile(join(root, "external.mp3"), "");
    if (process.platform !== "win32") await symlink(join(root, "external.mp3"), join(directory, "ссылка.mp3"));
    const names = ["Голос 10.mp3", "Голос 2.MP3"];
    for (const name of names) await writeFile(join(directory, name), "fixture");
    assert.deepEqual(await added, ["Голос 2.MP3", "Голос 10.mp3"]);

    const removed = waitForFiles(events, (files) => files?.length === 0);
    for (const name of names) await rm(join(directory, name));
    assert.deepEqual(await removed, []);
  } finally {
    observer.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("treats a non-directory as unavailable rather than an empty catalog", async () => {
  const root = await mkdtemp(join(tmpdir(), "voxtream-voices-"));
  const directory = join(root, "voices");
  await writeFile(directory, "");
  const events = new EventEmitter();
  const observer = observeVoiceFiles(directory, (files) => events.emit("files", files));
  try {
    assert.equal(await waitForFiles(events, () => true), null);
  } finally {
    observer.close();
    await rm(root, { force: true, recursive: true });
  }
});

test("preserves the exact stored name of an MP3 but not a path", () => {
  assert.equal(readSettings({ voiceFile: " Голос.MP3" }).voiceFile, " Голос.MP3");
  assert.equal(readSettings({ voiceFile: "../Голос.mp3" }).voiceFile, "");
});
