import { spawn } from "child_process";
import { link, lstat, mkdtemp, rm } from "fs/promises";
import { delimiter, join } from "path";
import { dataHome, systemTool } from "./device";
import { Label, UiError } from "./messages";
import { isRecord, isVoiceFileName } from "./types";
import { ensureVoiceDirectory } from "./voice-files";

interface YoutubeClip {
  name: string;
  url: string;
  start: string;
  end: string;
}

const SAVE_TIMEOUT_MS = 100_000;
const MAX_REPLY_LENGTH = 4_096;
const MAX_VOICE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_NAME_BYTES = 255;
const MIN_VOICE_MS = 3_000;
const MAX_VOICE_MS = 20_000;

interface Cutter {
  python: string;
  archive: string;
  path: string;
  env?: NodeJS.ProcessEnv;
}

function cutterInstallation(): Cutter {
  const platform = process.platform;
  const runtime = join(dataHome(), "youtube-audio-cutter", "runtime");
  const toolDirs = platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : [];
  return {
    python: join(runtime, ".venv", ...(platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"])),
    archive: join(runtime, "youtube-audio-cutter.pyz"),
    path: [join(runtime, "bin"), ...toolDirs, process.env.PATH].filter(Boolean).join(delimiter),
  };
}

function parseTime(value: string): number {
  const time = value.trim();
  if (!/^\d{1,9}(?::[0-5]?\d){0,2}(?:\.\d{1,3})?$/.test(time)) {
    throw new UiError("invalidTime");
  }
  const [whole, fraction = ""] = time.split(".");
  const seconds = whole.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  return seconds * 1_000 + Number(fraction.padEnd(3, "0"));
}

function voiceFileName(value: string): string | undefined {
  const name = value.trim();
  if (!name) return undefined;
  const base = name.replace(/\.mp3$/i, "").trimEnd();
  const filename = `${base}.mp3`;
  if (!base || base.startsWith(".") || base.endsWith(".") || /[<>:"/\\|?*\p{Cc}]/u.test(base)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(base)
    || Buffer.byteLength(filename) > MAX_FILE_NAME_BYTES) {
    throw new UiError("invalidName");
  }
  return filename;
}

type Progress = (label: Label, percent: number) => void;

function cutterProgress(line: string, update: Progress): void {
  const match = /^yt-cut:([a-z]+):(\d{1,3})$/.exec(line);
  if (!match) return;
  const value = Number(match[2]);
  switch (match[1]) {
    case "metadata": return update("metadata", 10);
    case "index": return update("index", 25);
    case "retry":
      if (value >= 2 && value <= 5) update({ key: "retry", value }, 25);
      break;
    case "download":
      if (value <= 100) update({ key: "downloadClip", value: `${value}%` }, 30 + Math.round(value * 0.5));
      break;
    case "fallback": return update("extractClip", 45);
    case "encode": return update("encoding", 85);
    case "verify": return update("checkingAudio", 92);
  }
}

function cutterError(stderr: string): Error {
  const line = stderr.trim().split(/\r?\n/).pop() ?? "";
  const detail = line.replace(/^(?:Could not save MP3|Не удалось сохранить MP3)[:.]\s*/, "");
  if (line === detail || !detail || /https?:|[\\/?&]|cookie|token|authorization|signature|\.mp3\b/i.test(detail)) {
    return new UiError("youtubeError");
  }
  return new Error(detail.slice(0, 250));
}

async function runCutter(
  installation: Cutter, args: string[], directory: string, signal: AbortSignal,
  update: Progress,
): Promise<string> {
  if (signal.aborted) throw new UiError("saveCancelled");
  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = spawn(installation.python, ["-I", "-X", "utf8", installation.archive, ...args], {
      cwd: directory, env: { ...(installation.env ?? process.env), PATH: installation.path, PYTHONIOENCODING: "utf-8", YTCUT_PROGRESS: "1" },
      shell: false, windowsHide: true, detached, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let pending = "";
    let failure: Error | undefined;

    function stop(message: Label): void {
      if (failure) return;
      failure = new UiError(message);
      if (!child.pid) return;
      try {
        if (detached) process.kill(-child.pid, "SIGKILL");
        else spawn(systemTool("taskkill"), ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true, stdio: "ignore"
        }).on("error", () => child.kill());
      } catch {
        // The process may already have exited.
      }
    }

    const abort = () => stop("saveCancelled");
    const timeout = window.setTimeout(() => stop("timeout"), SAVE_TIMEOUT_MS);
    signal.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (failure) return;
      stdout += chunk;
      if (stdout.length > MAX_REPLY_LENGTH) stop("longReply");
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (failure) return;
      stderr = (stderr + chunk).slice(-MAX_REPLY_LENGTH);
      const lines = (pending + chunk).split(/\r?\n/);
      pending = (lines.pop() ?? "").slice(-MAX_REPLY_LENGTH);
      for (const line of lines) cutterProgress(line, update);
    });
    child.once("error", () => {
      failure ??= new UiError("launchFailed");
    });
    child.once("close", (code) => {
      window.clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      if (failure) reject(failure);
      else if (code === 0) resolve(stdout);
      else reject(cutterError(stderr));
    });
  });
}

function validDuration(ms: number): boolean {
  return ms >= MIN_VOICE_MS && ms <= MAX_VOICE_MS;
}

export async function saveYoutubeVoice(
  voices: string, clip: YoutubeClip, signal: AbortSignal, installation = cutterInstallation(),
  update: Progress = () => undefined,
): Promise<string> {
  const url = clip.url.trim();
  if (!url) throw new UiError("missingLink");
  const requestedName = voiceFileName(clip.name);
  const start = parseTime(clip.start);
  const end = parseTime(clip.end);
  if (end <= start) throw new UiError("invalidEnd");
  if (!validDuration(end - start)) {
    throw new UiError("invalidDuration");
  }

  await ensureVoiceDirectory(voices);
  if (requestedName) {
    const existing = await lstat(join(voices, requestedName)).catch((error: unknown) => {
      if (!isRecord(error) || error.code !== "ENOENT") throw error;
    });
    if (existing) throw new UiError("exists");
  }
  const directory = await mkdtemp(join(voices, ".youtube-cut-"));
  try {
    update("startingCutter", 5);
    const output = await runCutter(installation, [
      "--json", "--mono-48k", "--output-dir", directory, "--",
      url, (start / 1_000).toFixed(3), (end / 1_000).toFixed(3),
    ], directory, signal, update);
    update("savingFile", 97);
    let result: unknown;
    try {
      result = JSON.parse(output);
    } catch {
      throw new UiError("invalidReply");
    }
    if (!isRecord(result) || !isVoiceFileName(result.file)) {
      throw new UiError("invalidFileName");
    }
    if (typeof result.durationMs !== "number" || !Number.isFinite(result.durationMs)) {
      throw new UiError("unknownDuration");
    }
    if (!validDuration(result.durationMs)) {
      throw new UiError("wrongDuration");
    }
    const filename = requestedName ?? result.file;
    const sample = join(directory, result.file);
    const info = await lstat(sample);
    if (!info.isFile() || info.size === 0 || info.size > MAX_VOICE_BYTES) {
      throw new UiError("invalidSize");
    }
    await ensureVoiceDirectory(voices);
    if (signal.aborted) throw new UiError("saveCancelled");
    await link(sample, join(voices, filename)).catch((error: unknown) => {
      if (isRecord(error) && error.code === "EEXIST") throw new UiError("exists");
      throw error;
    });
    return filename;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
