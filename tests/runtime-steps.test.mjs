import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { progressName, runStep, speakSample, stalledFrames, toolCheck } from "./runtime-steps.mjs";

const privateText = "C:\\Users\\TestUser\\voice.mp3 /home/tester/notes jane@example.invalid https://example.invalid/?token=hidden\n::warning::note";
const request = { language: "ru", text: privateText, voice: privateText };

test("stall reports accept only known Python frames without paths or free text", () => {
  const trace = `File "${privateText}/subprocess.py", line 1580 in ${privateText}
File "C:\\Users\\TestUser\\private.py", line 123
File "C:\\Users\\TestUser\\phonemizer.py", line 38 in private`;
  assert.equal(stalledFrames(trace), "");
  assert.equal(stalledFrames("Timeout (0:00:25)!\n" + trace), "subprocess:1580 > phonemizer:38");
});

function capture(context) {
  const lines = [];
  context.mock.method(console, "info", (...fields) => lines.push(fields.join(" ")));
  return lines;
}

test("runtime logs only known stages, tool names and error codes", async context => {
  const lines = capture(context);
  assert.equal(progressName({ key: "downloadFrom", value: privateText }, 60), "downloadFrom 60%");
  assert.equal(progressName(privateText, privateText), "progress");
  assert.equal(toolCheck(privateText, ["--version"]), undefined);
  assert.equal(toolCheck(join(privateText, "ffmpeg.exe"), ["-version"]), "ffmpeg");
  assert.equal(toolCheck(privateText, ["-m", "tts_core", "--help"]), "tts_core.help");
  assert.equal(toolCheck(privateText, ["-c", "import requests, yt_dlp"]), "yt_cut.imports");
  assert.equal(toolCheck(privateText, [join(privateText, "cut.pyz"), "--version"]), "yt_cut.version");
  for (const code of ["EPERM", privateText]) {
    const bridge = {
      async speak() {
        throw Object.assign(new Error(privateText), { code, stderr: privateText, cause: new Error(privateText) });
      }
    };
    await assert.rejects(speakSample(bridge, request, []), error => {
      assert.equal(error.message, "speak ru: waiting-started " + (code === "EPERM" ? code : "failed"));
      assert.equal(error.stack, error.message);
      assert.equal(error.cause, undefined);
      return true;
    });
  }
  assert.doesNotMatch(lines.join("\n"), /Users|voice|tester|jane|example|hidden|warning|note/);
});

test("a stuck tool aborts verification even when the child does not respond", async context => {
  capture(context);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let aborted = false;
  const task = runStep("verify", 300, (signal, waitFor) => {
    signal.addEventListener("abort", () => { aborted = true; });
    waitFor("ffprobe", 60);
    return new Promise(() => {});
  }, context.signal);
  context.mock.timers.tick(60_000);
  await assert.rejects(task, /verify: ffprobe timeout/);
  assert.equal(aborted, true);
});

for (const [phase, seconds] of [
  ["waiting-started", 60], ["started; waiting-first-PCM", 180], ["first-PCM; waiting-completed", 60]
]) {
  test("timeout stops the bridge at " + phase, async context => {
    const lines = capture(context);
    context.mock.timers.enable({ apis: ["setTimeout"] });
    let stopped = 0;
    const bridge = {
      speak(input, handlers) {
        if (phase !== "waiting-started") handlers.onStarted();
        if (phase.startsWith("first-PCM")) handlers.onAudio({ requestId: privateText, bytes: Buffer.from(privateText) });
        return new Promise(() => {});
      },
      consumed() {},
      shutdown() { stopped++; }
    };
    const task = speakSample(bridge, request, [], context.signal);
    context.mock.timers.tick(seconds * 1000 - 1);
    assert.equal(stopped, 0);
    context.mock.timers.tick(1);
    await assert.rejects(task, { message: "speak ru: " + phase + " timeout" });
    assert.equal(stopped, 1);
    assert.doesNotMatch(lines.join("\n"), /TestUser|jane|hidden/);
  });
}

test("normal synthesis acknowledges packets and clears the deadline", async context => {
  const lines = capture(context);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const packets = [];
  const bridge = {
    async speak(input, handlers) {
      handlers.onStarted();
      handlers.onAudio({ requestId: privateText, bytes: Buffer.from(privateText) });
      handlers.onAudio({ requestId: privateText, bytes: Buffer.from(privateText) });
    },
    consumed: context.mock.fn(),
    shutdown: context.mock.fn()
  };
  await speakSample(bridge, request, packets, context.signal, true);
  context.mock.timers.tick(300_000);
  assert.equal(bridge.consumed.mock.callCount(), 2);
  assert.equal(bridge.shutdown.mock.callCount(), 0);
  assert.equal(packets.length, 2);
  assert.equal(lines.filter(line => line.includes("first-PCM;")).length, 1);
  assert.ok(lines.some(line => /^::notice::ru: accepted \d+ ms, first PCM \d+ ms, \d+ bytes$/.test(line)));
  assert.doesNotMatch(lines.join("\n"), /TestUser|jane|hidden/);
});
