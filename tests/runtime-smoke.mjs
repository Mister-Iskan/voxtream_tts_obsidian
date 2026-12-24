import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

test("install, synthesize offline, cut MP3 and uninstall without losing voices", { skip: process.env.VOXTREAM3_LIVE !== "1", timeout: 7_200_000 }, async (context) => {
  const project = resolve(import.meta.dirname, "..");
  const root = await mkdtemp(join(tmpdir(), "tts тест "));
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const bundle = join(root, "smoke.mjs");
  await build({
    stdin: {
      contents: 'export * from "./environment"; export * from "./tts-bridge"; export * from "./languages"; export { runtimePaths } from "./device";',
      resolveDir: join(project, "src")
    },
    loader: { ".py": "text" },
    platform: "node", format: "esm", bundle: true, outfile: bundle
  });
  const api = await import(pathToFileURL(bundle));
  const managed = join(root, "managed");
  await mkdir(join(root, "voices"));
  const voice = join(root, "voices", "голос.mp3");
  async function task(action) {
    let stage = action;
    try {
      await api.manage(root, action, context.signal, (label, percent) => {
        stage = typeof label === "string" ? label : label.value;
        if (stage !== "checkingFiles" || percent % 10 === 0) console.info(action, percent + "%", stage);
      });
    } catch (error) {
      throw new Error(`${action} (${stage}): ${error.message}`, { cause: error });
    }
  }
  await task("install");
  await task("verify");
  const bridge = new api.TtsBridge();
  const packets = [];
  context.signal.addEventListener("abort", () => bridge.shutdown(), { once: true });
  try {
    for (const language of ["en", "ru", "he"]) {
      let bytes = 0;
      await bridge.speak({
        id: "smoke-" + language, pluginDirectory: project, deviceDirectory: root, pythonCommand: "",
        language, text: api.LANGUAGES[language].sample, cleanup: false, voice: "male", speakingRate: 4
      }, {
        onStarted() {},
        onAudio(packet) {
          packets.push(packet);
          bytes += packet.bytes.length;
          bridge.consumed(packet.requestId);
        }
      });
      assert.ok(bytes > 0, "No PCM for " + language);
      console.info(language, bytes, "PCM bytes");
    }
  } finally {
    await bridge.shutdownAndWait();
  }
  const { cutter } = api.runtimePaths(managed);
  const rate = packets[0].sampleRate;
  assert.ok(packets.every(packet => packet.sampleRate === rate));
  const pcm = join(root, "sample.pcm");
  await writeFile(pcm, Buffer.concat(packets.map(packet => packet.bytes), 4 * rate * 2));
  execFileSync(cutter.python, [
    "-I", "-B", "-X", "utf8", join(project, "tests/cutter_smoke.py"), cutter.archive, pcm, String(rate), voice
  ], { cwd: root, env: cutter.env, timeout: 60_000 });
  const original = await readFile(voice);
  await task("remove");
  await assert.rejects(stat(managed), { code: "ENOENT" });
  assert.deepEqual(await readFile(voice), original);
});
