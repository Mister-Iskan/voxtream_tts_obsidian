import assert from "node:assert/strict";
import { basename } from "node:path";

const stages = new Set([
  "downloadFrom", "extractingTools", "checkingTools", "warming", "checkingFiles",
  "environment", "install", "installed", "ready", "removing"
]);

export function stalledFrames(stderr) {
  const trace = stderr.split("Timeout (0:00:25)!").at(-1);
  if (trace === stderr) return "";
  const known = /[\\/](subprocess|threading|runner|bridge|runtime|voxtream_bootstrap|voxtream_backend|speaker_encoder|generator|setup|backend|phonemizer|prompt|generation_limits|model|loader|llama_cpp|audio|session|_bootstrap_external|_bootstrap)\.py", line (\d{1,6})\b/g;
  return [...trace.matchAll(known)].slice(0, 20).map(match => match[1] + ":" + match[2]).join(" > ");
}

export function progressName(label, percent) {
  const key = typeof label === "string" ? label : label.key;
  const stage = stages.has(key) ? key : "progress";
  return Number.isInteger(percent) && percent >= 0 && percent <= 100 ? `${stage} ${percent}%` : stage;
}

export function toolCheck(program, args) {
  if (args.includes("tts_core") && args.includes("--help")) return "tts_core.help";
  if (args.includes("import requests, yt_dlp")) return "yt_cut.imports";
  if (args.includes("--version") && args.some(arg => basename(arg) === "cut.pyz")) return "yt_cut.version";
  if (!["--version", "-version"].includes(args[0])) return;
  const tool = basename(program).replace(/\.exe$/, "");
  if (["ffmpeg", "ffprobe", "node", "espeak-ng"].includes(tool)) return tool;
}

function failureCode(error) {
  if (Number.isInteger(error?.exit)) return "exit " + error.exit;
  if (Number.isInteger(error?.code)) return "exit " + error.code;
  const codes = ["ENOENT", "ENOSPC", "EACCES", "EPERM", "EBUSY", "EIO", "ENOMEM", "EPIPE", "ETIMEDOUT", "ERR_ASSERTION"];
  return codes.includes(error?.code) ? error.code : "failed";
}

export async function runStep(name, seconds, work, parentSignal) {
  const controller = new AbortController();
  const signal = parentSignal ? AbortSignal.any([controller.signal, parentSignal]) : controller.signal;
  const start = performance.now();
  const log = event => {
    const elapsed = Math.round(performance.now() - start);
    console.info(`[${name}] ${event} +${elapsed}ms`);
    return elapsed;
  };
  let phase;
  let timer;
  const deadline = Promise.withResolvers();
  function waitFor(event, limit = seconds) {
    if (signal.aborted || phase === event) return;
    phase = event;
    clearTimeout(timer);
    const elapsed = log(event);
    timer = setTimeout(() => controller.abort(), limit * 1000);
    return elapsed;
  }
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", deadline.reject, { once: true });
    waitFor("start");
    const result = await Promise.race([deadline.promise, work(signal, waitFor)]);
    signal.throwIfAborted();
    log("done");
    return result;
  } catch (error) {
    const reason = controller.signal.aborted ? "timeout" : signal.aborted ? "cancelled" : failureCode(error);
    log(`${phase} ${reason}`);
    const failure = new Error(`${name}: ${phase} ${reason}`);
    failure.stack = failure.message;
    throw failure;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", deadline.reject);
  }
}

export function speakSample(bridge, request, packets, parentSignal, announce = false) {
  const { language } = request;
  assert.ok(/^[a-z]{2,3}$/.test(language));
  return runStep("speak " + language, 60, async (signal, waitFor) => {
    let started;
    let firstPacket;
    let bytes = 0;
    waitFor("waiting-started");
    const shutdown = () => bridge.shutdown();
    signal.addEventListener("abort", shutdown, { once: true });
    const handlers = {
      onStarted() {
        started = waitFor("started; waiting-first-PCM", 180);
      },
      onAudio(packet) {
        firstPacket ??= waitFor("first-PCM; waiting-completed", 60);
        if (["en", "ru", "he"].includes(language)) packets.push(packet);
        bytes += packet.bytes.length;
        bridge.consumed(packet.requestId);
      }
    };
    try {
      await bridge.speak(request, handlers);
    } finally {
      signal.removeEventListener("abort", shutdown);
    }
    assert.ok(started !== undefined && firstPacket !== undefined && bytes > 0);
    if (announce) console.info(`::notice::${language}: accepted ${started} ms, first PCM ${firstPacket} ms, ${bytes} bytes`);
  }, parentSignal);
}
