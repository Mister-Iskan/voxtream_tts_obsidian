import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { progressName, runStep, speakSample, stalledFrames, toolCheck } from "./runtime-steps.mjs";

const execFile = promisify(childProcess.execFile);

function traceProcesses(context, onCheck, processFailure) {
  const { spawn } = childProcess;
  let mode = "control";
  const hook = context.mock.method(childProcess, "spawn", (program, args, options) => {
    const tool = toolCheck(program, args);
    if (tool) onCheck(tool);
    if (!process.env.GITHUB_ACTIONS || !args.some(arg => ["tts_core", "manifest", "llama", "speech", "catt"].includes(arg))) {
      return spawn(program, args, options);
    }
    const stdio = options.stdio === "ignore" ? ["ignore", "ignore", "pipe"] : options.stdio;
    const probe = process.platform === "win32" && args.includes("--voices-dir") && args.includes("tts_core");
    const launch = [...args];
    const current = mode;
    if (probe) launch.splice(launch.indexOf("-m"), 2, join(import.meta.dirname, "windows-stdin.py"), current);
    const child = spawn(program, ["-X", "faulthandler", ...launch], { ...options, stdio });
    let tail = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { tail = (tail + chunk).slice(-32768); });
    child.on("close", code => {
      const frames = probe && stalledFrames(tail);
      if (frames) console.info(`::notice::${current} stack: ${frames}`);
      if (!code) return;
      console.error("::warning::Python " + processFailure("processExited", tail, code).detail);
    });
    return child;
  });
  syncBuiltinESMExports();
  context.after(() => {
    hook.mock.restore();
    syncBuiltinESMExports();
  });
  return () => { mode = "isolated"; };
}

test("install, synthesize offline, cut MP3 and uninstall without losing voices", { skip: process.env.VOXTREAM3_LIVE !== "1", timeout: 7_200_000 }, async (context) => {
  const project = resolve(import.meta.dirname, "..");
  const step = (name, seconds, work) => runStep(name, seconds, work, context.signal);
  const root = await step("temp", 15, () => mkdtemp(join(tmpdir(), "tts тест ")));
  context.after(() => runStep("cleanup", 120, () => rm(root, { recursive: true, force: true, maxRetries: 3 })));
  const api = await step("bundle", 60, async () => {
    const bundle = join(root, "smoke.mjs");
    await mkdir(join(root, "voices"));
    await build({
      define: { window: "globalThis" },
      stdin: {
        contents: 'export * from "./environment"; export * from "./tts-bridge"; export * from "./languages"; export { runtimePaths } from "./device"; export { processFailure } from "./diagnostics";',
        resolveDir: join(project, "src")
      },
      loader: { ".py": "text" },
      platform: "node", format: "esm", bundle: true, outfile: bundle, logLevel: "silent"
    });
    return import(pathToFileURL(bundle));
  });
  const managed = join(root, "managed");
  const voice = join(root, "voices", "голос.mp3");
  let check;
  const isolate = traceProcesses(context, tool => check?.(tool, 60), api.processFailure);
  function task(action, seconds) {
    return step(action, seconds, async (signal, waitFor) => {
      check = waitFor;
      try {
        await api.manage(root, action, signal, (label, percent) => {
          if (label !== "checkingFiles" || percent % 10 === 0) waitFor(progressName(label, percent));
        }, process.platform === "win32" ? "ru" : "en");
      } finally {
        check = undefined;
      }
    });
  }
  await task("install", 900);
  await task("verify", 300);
  if (process.platform === "win32" && process.env.GITHUB_ACTIONS) {
    const control = new api.TtsBridge();
    const deadline = AbortSignal.timeout(60_000);
    try {
      await speakSample(control, {
        id: "control-af", pluginDirectory: project, deviceDirectory: root, pythonCommand: "",
        language: "af", text: api.LANGUAGES.af.sample, cleanup: false, voice: "male", speakingRate: 4
      }, [], AbortSignal.any([context.signal, deadline]), true);
      console.info("::notice::control: completed");
    } catch (error) {
      if (!deadline.aborted || error.message !== "speak af: started; waiting-first-PCM cancelled") throw error;
      console.info("::notice::control: no first PCM in 60s");
    } finally {
      await runStep("control shutdown", 15, () => control.shutdownAndWait());
    }
    isolate();
    console.info("::notice::isolated: starting full offline test");
  }
  const bridge = new api.TtsBridge();
  const packets = [];
  try {
    const languages = Object.keys(api.LANGUAGES);
    assert.equal(languages.length, 80);
    for (const language of languages) {
      await speakSample(bridge, {
        id: "smoke-" + language, pluginDirectory: project, deviceDirectory: root, pythonCommand: "",
        language, text: api.LANGUAGES[language].sample, cleanup: false, voice: "male", speakingRate: 4
      }, packets, context.signal, process.env.GITHUB_ACTIONS && (language === languages[0] || language === "ru"));
    }
  } finally {
    await runStep("shutdown", 15, () => bridge.shutdownAndWait());
  }
  const original = await step("cutMP3", 60, async signal => {
    const { cutter } = api.runtimePaths(managed);
    const rate = packets[0].sampleRate;
    assert.ok(packets.every(packet => packet.sampleRate === rate));
    const pcm = join(root, "sample.pcm");
    await writeFile(pcm, Buffer.concat(packets.map(packet => packet.bytes), 4 * rate * 2), { signal });
    await execFile(cutter.python, [
      "-I", "-B", "-X", "utf8", join(project, "tests/cutter_smoke.py"), cutter.archive, pcm, String(rate), voice
    ], { cwd: root, env: cutter.env, signal, windowsHide: true });
    return readFile(voice);
  });
  await task("remove", 120);
  await step("voiceRetention", 15, async () => {
    await assert.rejects(stat(managed), { code: "ENOENT" });
    assert.ok((await readFile(voice)).equals(original));
  });
});
