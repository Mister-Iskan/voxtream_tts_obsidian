import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

function tracePython(context) {
  const { spawn } = childProcess;
  const hook = context.mock.method(childProcess, "spawn", (program, args, options) => {
    if (!args.some(arg => ["tts_core", "manifest", "llama", "speech", "catt"].includes(arg))) return spawn(program, args, options);
    const stdio = options.stdio === "ignore" ? ["ignore", "ignore", "pipe"] : options.stdio;
    const child = spawn(program, ["-X", "faulthandler", ...args], { ...options, stdio });
    let tail = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { tail = (tail + chunk).slice(-8192); });
    child.on("close", code => {
      if (!code) return;
      const frames = [...tail.matchAll(/File ".*[\\/]([\w.-]+\.py)", line (\d+)/g)];
      const location = (tail.includes("Windows fatal exception") ? frames.slice(0, 6) : frames.slice(-4))
        .map(match => match[1] + ":" + match[2]).join(" > ");
      const errors = tail.match(/^[\w.]+(?:Error|Exception):[^\r\n]*/gm) ?? [];
      const reason = (errors.slice(-2).join("; ") || tail.trim().split(/[\r\n]/).at(-1))
        .replace(/https?:\S+/g, "[URL]").replaceAll(options.cwd, "[runtime]").slice(0, 360);
      console.error(`::warning::Python exit ${code} ${location} ${reason.replaceAll("%", "%25")}`);
    });
    return child;
  });
  syncBuiltinESMExports();
  context.after(() => {
    hook.mock.restore();
    syncBuiltinESMExports();
  });
}

test("install, synthesize offline, cut MP3 and uninstall without losing voices", { skip: process.env.VOXTREAM3_LIVE !== "1", timeout: 7_200_000 }, async (context) => {
  if (process.env.GITHUB_ACTIONS) tracePython(context);
  const project = resolve(import.meta.dirname, "..");
  const root = await mkdtemp(join(tmpdir(), "tts тест "));
  context.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const bundle = join(root, "smoke.mjs");
  await build({
    define: { window: "globalThis" },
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
      }, process.platform === "win32" ? "ru" : "en");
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
    const languages = Object.keys(api.LANGUAGES);
    assert.equal(languages.length, 80);
    for (const language of languages) {
      let bytes = 0;
      const start = performance.now();
      let accepted;
      let firstPacket;
      await bridge.speak({
        id: "smoke-" + language, pluginDirectory: project, deviceDirectory: root, pythonCommand: "",
        language, text: api.LANGUAGES[language].sample, cleanup: false, voice: "male", speakingRate: 4
      }, {
        onStarted() { accepted = Math.round(performance.now() - start); },
        onAudio(packet) {
          firstPacket ??= Math.round(performance.now() - start);
          if (language === "en" || language === "ru" || language === "he") packets.push(packet);
          bytes += packet.bytes.length;
          bridge.consumed(packet.requestId);
        }
      });
      assert.ok(bytes > 0, "No PCM for " + language);
      assert.notEqual(accepted, undefined, "Missing started event for " + language);
      console.info(language, bytes, "PCM bytes", { acceptedMs: accepted, firstPacketMs: firstPacket });
      if (process.env.GITHUB_ACTIONS && (language === languages[0] || language === "ru")) {
        console.info(`::notice::${language}: accepted ${accepted} ms, first PCM ${firstPacket} ms, ${bytes} bytes`);
      }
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
