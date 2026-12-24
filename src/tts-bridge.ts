import { ChildProcessWithoutNullStreams, spawn } from "child_process";
import { accessSync, constants, statSync } from "fs";
import { isAbsolute, join } from "path";
import { installation, lease, runtimePaths } from "./device";
import { processFailure, systemCode } from "./diagnostics";
import { ControlMessage, encodeSpeak, MAX_EVENT_BYTES, parseBridgeEvent, SpeakInput } from "./protocol";
import { UiError } from "./messages";
import { AudioQueueItem, DEFAULT_SETTINGS, ModelState } from "./types";

interface SpeakHandlers {
  onStarted: (totalSentences: number) => void;
  onAudio: (audio: AudioQueueItem) => void;
}

interface SpeechSession extends SpeakHandlers {
  id: string;
  totalSentences: number | null;
  resolve: () => void;
  reject: (error: Error) => void;
}

export class TtsBridgeCanceledError extends Error {}

export class TtsBridge {
  private child: ChildProcessWithoutNullStreams | null = null;
  private childKey = "";
  private stdout = "";
  private stderr = "";
  private active: SpeechSession | null = null;
  private idleTimer: number | null = null;
  private idleMinutes = DEFAULT_SETTINGS.idleMinutes;
  private modelState: ModelState = "cold";
  private readonly closing = new Set<Promise<void>>();

  constructor(private readonly onModelState?: (state: ModelState) => void) {}

  private setModelState(state: ModelState): void {
    if (this.modelState === state) return;
    this.modelState = state;
    this.onModelState?.(state);
  }

  speak(input: SpeakInput, handlers: SpeakHandlers): Promise<void> {
    return new Promise((resolve, reject) => {
      const line = encodeSpeak(input);
      const child = this.ensureChild(input);
      this.cancel();
      this.clearIdleTimer();
      this.active = { ...handlers, id: input.id, totalSentences: null, resolve, reject };
      try {
        if (this.modelState !== "warm") this.setModelState("warming");
        child.stdin.write(line);
      } catch {
        this.dispose(new Error("Не удалось отправить запрос VoXtream3."));
      }
    });
  }

  consumed(id: string): void {
    this.writeControl({ action: "consumed", id });
  }

  skip(id: string, sentenceIndex: number): void {
    this.writeControl({ action: "skip", id, sentenceIndex });
  }

  cancel(id?: string): void {
    const active = this.active;
    if (!active || (id !== undefined && active.id !== id)) return;
    this.writeControl({ action: "cancel", id: active.id });
    this.stderr = "";
    this.active = null;
    active.reject(new TtsBridgeCanceledError());
    this.scheduleIdle();
  }

  shutdown(): void {
    this.dispose(new TtsBridgeCanceledError());
  }

  async shutdownAndWait(): Promise<void> {
    this.shutdown();
    await Promise.all(this.closing);
  }

  private ensureChild({ pythonCommand, pluginDirectory, deviceDirectory }: SpeakInput): ChildProcessWithoutNullStreams {
    if (!isAbsolute(pluginDirectory)) throw new UiError("localFolder");
    const managed = deviceDirectory && installation(deviceDirectory);
    if (deviceDirectory && !managed && !pythonCommand) {
      throw new UiError("installPlugin");
    }
    const runtime = managed ? runtimePaths(managed.directory) : null;
    const cwd = managed ? managed.directory : pluginDirectory;
    const voices = join(deviceDirectory ?? pluginDirectory, "voices");
    const args = [deviceDirectory ? "-I" : "-P", "-u", "-m", "tts_core", "--voices-dir", voices];
    if (process.platform === "win32") args.unshift("-X", "utf8");
    const python = resolvePython(runtime?.python ?? pythonCommand, pluginDirectory);
    const key = JSON.stringify([python, cwd, voices]);
    if (this.child && this.childKey === key) return this.child;
    this.dispose(new TtsBridgeCanceledError());

    const release = managed && deviceDirectory ? lease(deviceDirectory) : undefined;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(python, args, { shell: false, windowsHide: true, stdio: "pipe", cwd, env: runtime?.env });
    } catch (error) {
      release?.();
      throw error;
    }
    const closed = new Promise<void>((resolve) => child.once("close", () => {
      release?.();
      resolve();
    }));
    this.closing.add(closed);
    void closed.then(() => this.closing.delete(closed));
    this.child = child;
    this.childKey = key;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => {
      if (this.child === child) this.readEvents(text);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      if (this.child === child && this.active) this.stderr = (this.stderr + chunk).slice(-8192);
    });
    const fail = (error: Error) => {
      if (this.child === child) this.dispose(new UiError("pythonFailed", systemCode(error)));
    };
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("close", (code, signal) => {
      if (this.child === child) {
        this.dispose(processFailure("processExited", this.stderr, code ?? signal));
      }
    });
    return child;
  }

  private readEvents(chunk: string): void {
    const lines = (this.stdout + chunk).split("\n");
    this.stdout = lines.pop() ?? "";
    for (const line of lines) {
      if (Buffer.byteLength(line) > MAX_EVENT_BYTES) {
        return this.dispose(new Error("VoXtream3 прислал слишком большой аудиофрагмент."));
      }
      const active = this.active;
      const event = parseBridgeEvent(line, active);
      if (event instanceof Error) return this.dispose(event);
      if (!active || !event) continue;
      try {
        switch (event.event) {
          case "started":
            active.totalSentences = event.totalSentences;
            active.onStarted(event.totalSentences);
            break;
          case "audio":
            this.setModelState("warm");
            active.onAudio(event.packet);
            break;
          case "completed":
          case "error":
            this.stderr = "";
            this.active = null;
            if (event.event === "completed") active.resolve();
            else active.reject(new Error(event.error));
            this.scheduleIdle();
        }
      } catch {
        return this.dispose(new Error("Не удалось обработать событие воспроизведения VoXtream3."));
      }
    }
    if (Buffer.byteLength(this.stdout) > MAX_EVENT_BYTES) {
      this.dispose(new Error("Превышен размер буфера VoXtream3."));
    }
  }

  private writeControl(message: ControlMessage): void {
    if (this.active?.id === message.id && this.child?.stdin.writable) {
      this.child.stdin.write(JSON.stringify(message) + "\n");
    }
  }

  setIdleMinutes(minutes: number): void {
    this.idleMinutes = minutes;
    if (this.idleTimer !== null) this.scheduleIdle();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) window.clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private scheduleIdle(): void {
    this.clearIdleTimer();
    if (this.child && !this.active) {
      if (this.modelState === "warming") this.setModelState("interrupted");
      this.idleTimer = window.setTimeout(() => this.shutdown(), this.idleMinutes * 60_000);
    }
  }

  private dispose(reason: Error): void {
    this.clearIdleTimer();
    const child = this.child;
    this.child = null;
    this.childKey = "";
    this.stdout = "";
    this.stderr = "";
    const active = this.active;
    this.active = null;
    active?.reject(reason);
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      const force = window.setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 4000);
      child.once("close", () => window.clearTimeout(force));
    }
    this.setModelState("cold");
  }
}

function resolvePython(configured: string, pluginDirectory: string): string {
  const executable = process.platform === "win32" ? ["Scripts", "python.exe"] : ["bin", "python"];
  const candidate = configured || join(pluginDirectory, ".venv", ...executable);
  try {
    if (isAbsolute(candidate) && statSync(candidate).isFile()) {
      accessSync(candidate, constants.X_OK);
      return candidate;
    }
  } catch {
    throw new UiError("pythonMissing");
  }
  throw new UiError("pythonAbsolute");
}
