import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";

test("install the native package, synthesize offline and uninstall without losing voices", { timeout: 900_000 }, async (context) => {
  const project = resolve(import.meta.dirname, "..");
  const release = resolve(process.env.VOXTREAM_TEST_RELEASE || join(project, "dist"));
  const target = `${process.platform}-${process.arch}`;
  const metadata = { "darwin-arm64": "runtime.json", "win32-x64": "runtime-win32-x64.json" }[target];
  assert.ok(metadata, `Unsupported smoke test platform: ${target}`);
  const manifest = JSON.parse(await readFile(join(release, metadata), "utf8"));
  assert.equal(manifest.platform ?? "darwin-arm64", target);
  assert.equal(manifest.version, JSON.parse(await readFile(join(project, "manifest.json"), "utf8")).version);
  assert.deepEqual(manifest.archives.map(part => part.name),
    ["runtime", "models"].map(part => `voxtream3-${part}-${target}.tar.gz`));
  const bundle = await build({
    stdin: {
      contents: 'export * from "./environment"; export * from "./tts-bridge"; export * from "./languages";',
      resolveDir: join(project, "src")
    },
    define: { VOXTREAM_PACKAGE: JSON.stringify({ [target]: { ...manifest, source: "" } }) },
    platform: "node", format: "esm", bundle: true, write: false
  });
  const api = await import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
  const root = await mkdtemp(join(tmpdir(), "tts тест "));
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  await symlink(release, join(root, "release"), process.platform === "win32" ? "junction" : "dir");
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
