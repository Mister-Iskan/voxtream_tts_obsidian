import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";

const project = resolve(import.meta.dirname, "..");
const { outputFiles } = await build({
  define: { window: "globalThis" },
  stdin: { contents: 'export { saveYoutubeVoice } from "./youtube-voice";', resolveDir: join(project, "src") },
  bundle: true, write: false, platform: "node", format: "esm",
});
const source = Buffer.from(outputFiles[0].text).toString("base64");
const { saveYoutubeVoice } = await import(`data:text/javascript;base64,${source}`);

const clip = { name: "", url: "https://youtu.be/YE7VzlLtp-4", start: "01:05.250", end: "01:09.250" };
const mockCutter = `
import json
import pathlib
import sys

flags = sys.argv[1:]
assert flags[:2] == ["--json", "--mono-48k"]
assert flags[4:] == ["--", "https://youtu.be/YE7VzlLtp-4", "65.250", "69.250"]
directory = pathlib.Path(flags[flags.index("--output-dir") + 1])
assert directory.samefile(pathlib.Path.cwd())
`;

async function fixture(context, body) {
  const directory = await mkdtemp(join(tmpdir(), "voxtream-youtube-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const archive = join(directory, "fixture.py");
  await writeFile(archive, mockCutter + body);
  const python = process.env.TEST_PYTHON ?? join(project, ".venv",
    ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));
  return { voices: join(directory, "voices"), installation: { python, archive, path: process.env.PATH ?? "" } };
}

test("publishes the finished clip into voices and leaves an existing sample intact", async (context) => {
  const { voices, installation } = await fixture(context, `
name = "youtube-test.mp3"
(directory / name).write_bytes(b"finished clip")
print(json.dumps({"file": name, "durationMs": 4000}))
`);
  const signal = new AbortController().signal;
  assert.equal(await saveYoutubeVoice(voices, clip, signal, installation), "youtube-test.mp3");
  assert.deepEqual(await readdir(voices), ["youtube-test.mp3"]);
  const sample = join(voices, "youtube-test.mp3");
  await writeFile(sample, "keep my sample");
  await assert.rejects(saveYoutubeVoice(voices, clip, signal, installation), /уже есть/);
  assert.equal(await readFile(sample, "utf8"), "keep my sample");
  assert.deepEqual(await readdir(voices), ["youtube-test.mp3"]);
});

test("checks measured audio length before publishing a voice", async (context) => {
  for (const duration of [2900, 2999.99, 3000, 20000, 20000.01]) {
    const { voices, installation } = await fixture(context, `
(directory / "sample.mp3").write_bytes(b"finished clip")
print(json.dumps({"file": "sample.mp3", "durationMs": ${duration}}))
`);
    const result = saveYoutubeVoice(voices, clip, new AbortController().signal, installation);
    if (duration === 3000 || duration === 20000) {
      assert.equal(await result, "sample.mp3");
    } else {
      await assert.rejects(result, /от 3 до 20 секунд/);
      assert.deepEqual(await readdir(voices), []);
    }
  }
});

test("checks clip boundaries before starting the cutter", async (context) => {
  const { voices, installation } = await fixture(context, "raise AssertionError()\n");
  const signal = new AbortController().signal;
  for (const [end, error] of [["01:62", /Укажите секунды/], ["01:04", /позже начала/],
    ["01:07", /от 3 до 20 секунд/], ["01:30", /от 3 до 20 секунд/]]) {
    await assert.rejects(saveYoutubeVoice(voices, { ...clip, end }, signal, installation), error);
  }
  await assert.rejects(readdir(voices), { code: "ENOENT" });
});

test("saves a named voice without duplicating its extension or replacing an existing file", async (context) => {
  const { voices, installation } = await fixture(context, `
name = "youtube-test.mp3"
(directory / name).write_bytes(b"finished clip")
print(json.dumps({"file": name, "durationMs": 4000}))
`);
  const signal = new AbortController().signal;
  const named = { ...clip, name: "  Голос диктора.MP3  " };
  const filename = "Голос диктора.mp3";
  assert.equal(await saveYoutubeVoice(voices, named, signal, installation), filename);
  assert.deepEqual(await readdir(voices), [filename]);
  const sample = join(voices, filename);
  assert.equal(await readFile(sample, "utf8"), "finished clip");
  await writeFile(sample, "keep my named sample");
  await assert.rejects(saveYoutubeVoice(voices, named, signal, installation), /уже есть/);
  assert.equal(await readFile(sample, "utf8"), "keep my named sample");
});

test("rejects names that cannot be used as local voice files", async (context) => {
  const { voices, installation } = await fixture(context, "raise AssertionError()\n");
  const signal = new AbortController().signal;
  for (const name of ["../голос", "a\\b", "голос:тест", ".mp3", "голос.", "NUL", "я".repeat(130)]) {
    await assert.rejects(saveYoutubeVoice(voices, { ...clip, name }, signal, installation), /имя файла/);
  }
  await assert.rejects(readdir(voices), { code: "ENOENT" });
});

test("discards failed and out-of-directory cutter results and cleans temporary files", async (context) => {
  const signal = new AbortController().signal;
  for (const [body, error] of [
    ['(directory / "partial.mp3").write_bytes(b"partial")\nsys.exit(1)\n', /Не удалось получить аудио/],
    ['print("Could not save MP3: The clip end exceeds the audio duration.", file=sys.stderr)\nsys.exit(1)\n', /exceeds the audio duration/],
    ['print("Не удалось сохранить MP3: отрывок слишком длинный.", file=sys.stderr)\nsys.exit(1)\n', /отрывок слишком длинный/],
    ['print(json.dumps({"file": "../escape.mp3"}))\n', /некорректное имя/],
    ['print(json.dumps({"file": "old.mp3"}))\n', /Обновите youtube-audio-cutter/],
  ]) {
    const { voices, installation } = await fixture(context, body);
    await assert.rejects(saveYoutubeVoice(voices, clip, signal, installation), error);
    assert.deepEqual(await readdir(voices), []);
  }
});

test("reports only known cutter stages, without exposing stderr or signed URLs", async (context) => {
  const { voices, installation } = await fixture(context, `
import os
assert os.environ["YTCUT_PROGRESS"] == "1"
print("yt-cut:metadata:0", file=sys.stderr)
print("yt-cut:download:", end="", file=sys.stderr, flush=True)
print("42", file=sys.stderr)
print("yt-cut:download:201", file=sys.stderr)
print("yt-cut:retry:2", file=sys.stderr)
print("Could not save MP3: https://example.org/private?token=hidden", file=sys.stderr)
sys.exit(1)
`);
  const events = [];
  const result = saveYoutubeVoice(voices, clip, new AbortController().signal, installation,
    (label, percent) => events.push([label, percent]));
  await assert.rejects(result, { message: "Не удалось получить аудио с YouTube." });
  assert.deepEqual(events, [
    ["startingCutter", 5], ["metadata", 10], [{ key: "downloadClip", value: "42%" }, 51], [{ key: "retry", value: 2 }, 25]
  ]);
  assert.deepEqual(await readdir(voices), []);
});

test("cancels the cutter and removes its staging directory", { timeout: 10_000 }, async (context) => {
  const { voices, installation } = await fixture(context, `
from time import sleep
import signal
signal.signal(signal.SIGTERM, signal.SIG_IGN)
(directory / "partial.mp3").write_bytes(b"started")
sleep(60)
`);
  const controller = new AbortController();
  const saved = saveYoutubeVoice(voices, clip, controller.signal, installation);
  const rejection = assert.rejects(saved, /отменено/);
  const deadline = Date.now() + 5_000;
  try {
    let started = false;
    while (!started && Date.now() < deadline) {
      for (const name of await readdir(voices).catch(() => [])) {
        started = (await readdir(join(voices, name)).catch(() => [])).includes("partial.mp3");
      }
      if (!started) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(started, "fixture did not start");
  } finally {
    controller.abort();
  }
  await rejection;
  assert.deepEqual(await readdir(voices), []);
});
