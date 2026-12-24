import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";

test("provision on this device, synthesize offline and uninstall without losing voices", { skip: process.env.VOXTREAM3_LIVE !== "1", timeout: 7_200_000 }, async (context) => {
  const project = resolve(import.meta.dirname, "..");
  const bundle = await build({
    stdin: {
      contents: 'export * from "./environment"; export * from "./tts-bridge"; export * from "./languages";',
      resolveDir: join(project, "src")
    },
    loader: { ".py": "text" },
    platform: "node", format: "esm", bundle: true, write: false
  });
  const api = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
  const root = await mkdtemp(join(tmpdir(), "tts тест "));
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await mkdir(join(root, "voices"));
  const voice = join(root, "voices", "голос.mp3");
  await writeFile(voice, "keep");
  const task = action => api.manage(root, action, context.signal, () => {});
  await task("install");
  await task("verify");
  const bridge = new api.TtsBridge();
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
          bytes += packet.bytes.length;
          bridge.consumed(packet.requestId);
        }
      });
      assert.ok(bytes > 0, "No PCM for " + language);
      context.diagnostic(`${language}: ${bytes} PCM bytes`);
    }
  } finally {
    await bridge.shutdownAndWait();
  }
  await task("remove");
  await assert.rejects(readFile(join(root, "managed/installation.json")), { code: "ENOENT" });
  assert.equal(await readFile(voice, "utf8"), "keep");
});
