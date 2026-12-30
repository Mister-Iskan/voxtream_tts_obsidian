import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";

const root = resolve(import.meta.dirname, "..");
const bundled = await build({
  define: { window: "globalThis" },
  entryPoints: [join(root, "src/tts-bridge.ts")], bundle: true, write: false, platform: "node", format: "esm"
});
const { TtsBridge, TtsBridgeCanceledError } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
const python = process.env.TEST_PYTHON ?? join(root, ".venv", ...(process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"]));

const fixture = `
import base64, json, sys
from pathlib import Path

assert Path(sys.argv[0]).name == '__main__.py'
assert sys.flags.safe_path
assert sys.argv[1] == '--voices-dir' and len(sys.argv) == 3
assert Path(sys.argv[2]).resolve() == Path.cwd().resolve() / 'voices'

def send(value):
    line = json.dumps(value) + "\\n"
    sys.stdout.write(line[:7]); sys.stdout.flush()
    sys.stdout.write(line[7:]); sys.stdout.flush()

for line in sys.stdin:
    request = json.loads(line)
    request_id = request['id']
    if request['action'] == 'speak':
        assert set(request['params']) == {'text', 'language', 'voice', 'cleanup', 'speakingRate', 'audioMode', 'streamVersion'}
        assert request['params']['streamVersion'] == 2
        text = request['params']['text']
        assert request['params']['audioMode'] == 'pcm'
        assert request['params']['speakingRate'] == 4.7
        if text == 'oversized':
            sys.stdout.write('x' * (256 * 1024 + 4097)); sys.stdout.flush()
            continue
        if text == 'oversized old':
            send({'id': 'old', 'event': 'error', 'error': 'x' * (256 * 1024 + 4097)})
            continue
        if text == 'invalid JSON':
            print('{', flush=True)
            continue
        if text == 'early completion':
            send({'id': request_id, 'event': 'completed'})
            continue
        if text == 'startup error':
            send({'id': request_id, 'event': 'error', 'error': 'Модель недоступна.'})
            continue
        if text == 'late payload':
            send({'id': 'old', 'event': 'audio', 'sampleFormat': 'f32le'})
        if text != 'early audio':
            send({'id': request_id, 'event': 'started', 'totalSentences': 1})
        if text == 'repeated start':
            send({'id': request_id, 'event': 'started', 'totalSentences': 2})
            continue
        if text in ('v2', 'bad version'):
            send({'id': request_id, 'event': 'ready', 'streamVersion': 2 if text == 'v2' else 9, 'windowPackets': 20})
        if text == 'wait':
            continue
        if text == 'exit after start':
            print("ModuleNotFoundError: No module named 'tts_core' in /private/Example/Private", file=sys.stderr)
            sys.exit(5)
        samples = b'\\x00\\x01' * 8
        if text == 'partial sample':
            samples += b'\\x01'
        send({'id': request_id, 'event': 'audio', 'sentenceIndex': 0, 'mimeType': 'audio/pcm',
              'sampleRate': 24000, 'channels': 2 if text == 'stereo' else 1, 'sampleFormat': 's16le',
              'audioBase64': base64.b64encode(samples).decode()})
    elif request['action'] == 'skip':
        assert request['sentenceIndex'] == 0
        send({'id': request_id, 'event': 'completed'})
    elif request['action'] in ('consumed', 'cancel'):
        send({'id': request_id, 'event': 'completed'})
`;

function input(pluginDirectory, id, text, speakingRate = 4.7) {
  return { pluginDirectory, pythonCommand: python, id, text, voice: "male", language: "ru", cleanup: true, speakingRate };
}

async function withBridge(callback, onModelState) {
  const directory = await mkdtemp(join(tmpdir(), "voxtream-bridge-"));
  const bridge = new TtsBridge(onModelState);
  const previousPythonPath = process.env.PYTHONPATH;
  try {
    await mkdir(join(directory, "voices"));
    const modules = join(directory, "modules");
    const core = join(modules, "tts_core");
    await mkdir(core, { recursive: true });
    await writeFile(join(core, "__init__.py"), "");
    await writeFile(join(core, "__main__.py"), fixture);
    process.env.PYTHONPATH = [modules, previousPythonPath].filter(Boolean).join(delimiter);
    await callback(bridge, directory);
  } finally {
    await bridge.shutdownAndWait();
    if (previousPythonPath === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = previousPythonPath;
    await rm(directory, { force: true, recursive: true });
  }
}

test("parses split JSONL, acknowledges audio, and ignores a canceled request", { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, directory) => {
    let started;
    const waiting = new Promise((resolve) => { started = resolve; });
    const first = bridge.speak(input(directory, "old", "wait"), { onStarted: started, onAudio: () => assert.fail() });
    const canceled = assert.rejects(first, TtsBridgeCanceledError);
    await waiting;
    const events = [];
    await bridge.speak(input(directory, "new", "Привет"), {
      onStarted: (count) => events.push(count),
      onAudio: (chunk) => {
        assert.equal(chunk.requestId, "new");
        assert.equal(chunk.sampleRate, 24_000);
        assert.equal(chunk.bytes.readInt16LE(0), 256);
        events.push(chunk.sentenceIndex);
        bridge.consumed(chunk.requestId);
      }
    });
    await canceled;
    assert.deepEqual(events, [1, 0]);
  });
});

test("ready announces a compatible audio window before PCM", { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, directory) => {
    const events = [];
    const handlers = {
      onStarted: () => events.push("started"),
      onReady: count => events.push(count),
      onAudio: chunk => { events.push("audio"); bridge.consumed(chunk.requestId); }
    };
    await bridge.speak(input(directory, "new", "v2"), handlers);
    assert.deepEqual(events, ["started", 20, "audio"]);
    await assert.rejects(bridge.speak(input(directory, "invalid", "bad version"), handlers));
  });
});

test("paused time is exempt, a stalled model is terminated and the next request can start", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  await withBridge(async (bridge, directory) => {
    const started = Promise.withResolvers();
    const result = bridge.speak(input(directory, "stall", "wait"), {
      onStarted: started.resolve, onAudio: () => assert.fail()
    });
    await started.promise;
    bridge.setPaused("stall", true);
    context.mock.timers.tick(180_000);
    bridge.setPaused("stall", false);
    const failed = assert.rejects(result, /Timeout: ready/);
    context.mock.timers.tick(120_000);
    await failed;
    await bridge.speak(input(directory, "next", "v2"), {
      onStarted: () => undefined, onAudio: chunk => bridge.consumed(chunk.requestId)
    });
  });
});

test("terminates the bridge when an unfinished line exceeds the limit", { timeout: 10_000 }, async () => {
  await withBridge((bridge, directory) => assert.rejects(bridge.speak(input(directory, "large", "oversized"), {
    onStarted: () => assert.fail(), onAudio: () => assert.fail()
  }), /Превышен размер буфера/));
});

test("sends a skip command for the active text group", { timeout: 10_000 }, async () => {
  await withBridge((bridge, directory) => bridge.speak(input(directory, "skip", "Привет"), {
    onStarted: () => undefined, onAudio: (chunk) => bridge.skip(chunk.requestId, chunk.sentenceIndex)
  }));
});

test("launches tts_core as an installed Python module with the vault voices folder", { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, directory) => {
    await bridge.speak(input(directory, "module", "Проверка"), {
      onStarted: (count) => assert.equal(count, 1),
      onAudio: (chunk) => bridge.consumed(chunk.requestId)
    });
    const flags = process.platform === "win32" ? ["-X", "utf8", "-P"] : ["-P"];
    assert.deepEqual(bridge.child?.spawnargs.slice(1), [...flags, "-u", "-m", "tts_core", "--voices-dir", join(directory, "voices")]);
  });
});

test("does not cancel the active warmup when Stop targets another request", { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, directory) => {
    let started;
    const waiting = new Promise((resolve) => { started = resolve; });
    const warmup = bridge.speak(input(directory, "warmup", "wait"), { onStarted: started, onAudio: () => assert.fail() });
    await waiting;
    bridge.cancel("playback-not-started");
    bridge.skip("warmup", 0);
    await warmup;
  });
});

test("reuses the warm model and restarts the five-minute idle timer after each request", {
  timeout: 10_000
}, async (context) => {
  const states = [];
  await withBridge(async (bridge, directory) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const speak = (id) => bridge.speak(input(directory, id, "Привет"), {
      onStarted: () => undefined,
      onAudio: (chunk) => bridge.consumed(chunk.requestId)
    });

    await speak("first");
    assert.deepEqual(states, ["warming", "warm"]);
    const warmProcess = bridge.child;
    assert.ok(warmProcess?.pid);
    context.mock.timers.tick(240_000);
    await speak("second");
    assert.equal(bridge.child, warmProcess);
    context.mock.timers.tick(299_999);
    assert.equal(bridge.child, warmProcess);
    assert.deepEqual(states, ["warming", "warm"]);
    const closed = once(warmProcess, "close");
    context.mock.timers.tick(1);
    assert.equal(bridge.child, null);
    assert.equal(states.at(-1), "cold");
    await closed;
    await speak("third");
    assert.notEqual(bridge.child, warmProcess);
    assert.deepEqual(states.slice(-2), ["warming", "warm"]);
  }, (state) => states.push(state));
});

test("a longer idle timeout applies to an already loaded model", { timeout: 10_000 }, async context => {
  await withBridge(async (bridge, directory) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    await bridge.speak(input(directory, "idle", "Привет"), {
      onStarted() {}, onAudio: packet => bridge.consumed(packet.requestId)
    });
    const child = bridge.child;
    bridge.setIdleMinutes(30);
    context.mock.timers.tick(30 * 60_000 - 1);
    assert.equal(bridge.child, child);
    const closed = once(child, "close");
    context.mock.timers.tick(1);
    assert.equal(bridge.child, null);
    await closed;
  });
});

test("a startup error or unload before audio never reports a warm model", { timeout: 10_000 }, async () => {
  const states = [];
  await withBridge(async (bridge, directory) => {
    const handlers = { onStarted() {}, onAudio: () => assert.fail() };
    await assert.rejects(bridge.speak(input(directory, "bad", "startup error"), handlers), /Модель недоступна/);
    assert.deepEqual(states, ["warming", "interrupted"]);
    const request = bridge.speak(input(directory, "wait", "wait"), {
      ...handlers, onStarted: () => bridge.shutdown()
    });
    await assert.rejects(request, TtsBridgeCanceledError);
    assert.equal(bridge.child, null);
    assert.deepEqual(states.slice(-2), ["warming", "cold"]);
  }, (state) => states.push(state));
});

test("an unexpected process exit rejects the active request and the next request restarts it", { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, directory) => {
    const handlers = { onStarted() {}, onAudio: (packet) => bridge.consumed(packet.requestId) };
    await assert.rejects(bridge.speak(input(directory, "bad", "exit after start"), handlers), error => {
      assert.match(error.message, /завершился.*exit 5.*Missing tts_core/);
      assert.doesNotMatch(error.message, /Example|Private/);
      return true;
    });
    assert.equal(bridge.child, null);
    await bridge.speak(input(directory, "next", "Привет"), handlers);
    assert.ok(bridge.child?.pid);
  });
});

test("rejects malformed or unsupported PCM", { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, directory) => {
    const handlers = { onStarted: () => undefined, onAudio: () => assert.fail() };
    await assert.rejects(bridge.speak(input(directory, "odd", "partial sample"), handlers), /повреждённый PCM-пакет/);
    await assert.rejects(bridge.speak(input(directory, "stereo", "stereo"), handlers), /некорректное событие/);
  });
});

test("enforces event order for the active request but preserves startup errors", { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, directory) => {
    const handlers = { onStarted: () => undefined, onAudio: () => assert.fail() };
    await assert.rejects(bridge.speak(input(directory, "first", "early completion"), handlers), /завершение до начала/);
    await assert.rejects(bridge.speak(input(directory, "second", "early audio"), handlers), /аудио до начала/);
    const starts = [];
    await assert.rejects(bridge.speak(input(directory, "third", "repeated start"), {
      ...handlers, onStarted: (total) => starts.push(total)
    }), /повторное начало/);
    assert.deepEqual(starts, [1]);
    await assert.rejects(bridge.speak(input(directory, "fourth", "startup error"), handlers), /Модель недоступна/);
  });
});

test("ignores an invalid payload from a canceled request without interrupting new audio", { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, directory) => {
    let started;
    const waiting = new Promise((resolve) => { started = resolve; });
    const old = bridge.speak(input(directory, "old", "wait"), { onStarted: started, onAudio: () => assert.fail() });
    const canceled = assert.rejects(old, TtsBridgeCanceledError);
    await waiting;
    const received = [];
    await bridge.speak(input(directory, "new", "late payload"), {
      onStarted: (total) => received.push(total),
      onAudio: (chunk) => {
        received.push(chunk.requestId);
        bridge.consumed(chunk.requestId);
      }
    });
    await canceled;
    assert.deepEqual(received, [1, "new"]);
  });
});

test("rejects malformed JSON and oversized frames even before checking request IDs", { timeout: 10_000 }, async () => {
  await withBridge(async (bridge, directory) => {
    const handlers = { onStarted: () => assert.fail(), onAudio: () => assert.fail() };
    await assert.rejects(bridge.speak(input(directory, "first", "invalid JSON"), handlers), /некорректное событие/);
    await assert.rejects(bridge.speak(input(directory, "second", "oversized old"), handlers), /слишком большой аудиофрагмент|Превышен размер буфера/);
  });
});

test("streams genuine VoXtream3 PCM and reuses the process", { timeout: 150_000, skip: process.env.VOXTREAM3_LIVE !== "1" }, async () => {
  const bridge = new TtsBridge();
  try {
    const reading = "В 19 веке значение было меньше 3, а затем выросло до 429. Диктор читает, пока подготавливаются следующие фрагменты.";
    const durations = [];
    for (const [index, speakingRate] of [2, 6, 4].entries()) {
      const phrase = speakingRate === 4 ? Array(7).fill(reading).join(" ") : reading;
      let received = 0;
      let totalSeconds = 0;
      let planned = 0;
      let heardSpeech = false;
      let availableUntil = 0;
      let largestWait = 0;
      const groups = new Set();
      const start = performance.now();
      await bridge.speak(input(root, `live-${index}`, phrase, speakingRate), {
        onStarted: (count) => { planned = count; },
        onAudio: (chunk) => {
          const now = performance.now();
          assert.equal(chunk.sampleRate, 24_000);
          assert.ok(chunk.bytes.length > 0);
          if (!received) {
            assert.ok(chunk.bytes.length <= 11_520);
            console.log(`${index ? "Warm" : "Cold"} → first PCM: ${((now - start) / 1000).toFixed(2)} s`);
            availableUntil = now + 15;
          }
          largestWait = Math.max(largestWait, now - availableUntil);
          const packetSeconds = chunk.bytes.length / (2 * chunk.sampleRate);
          totalSeconds += packetSeconds;
          availableUntil = Math.max(availableUntil, now) + packetSeconds * 1000;
          heardSpeech ||= chunk.bytes.some((byte) => byte !== 0);
          groups.add(chunk.sentenceIndex);
          received += 1;
          bridge.consumed(chunk.requestId);
        }
      });
      assert.equal(groups.size, planned);
      assert.ok(groups.size >= (speakingRate === 4 ? 2 : 1));
      assert.ok(received > planned);
      assert.ok(heardSpeech);
      durations.push(totalSeconds);
      console.log(`${speakingRate} syllables/s → ${totalSeconds.toFixed(2)} s of PCM, longest wait: ${Math.round(largestWait)} ms`);
    }
    assert.ok(durations[0] > durations[1], "the same text should take longer at 2 than at 6 syllables/s");
  } finally {
    bridge.shutdown();
  }
});
