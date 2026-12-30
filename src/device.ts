import { randomUUID } from "crypto";
import { linkSync, lstatSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { delimiter, isAbsolute, join, relative, sep } from "path";
import { UiError } from "./messages";
import { isRecord } from "./types";

const windows = process.platform === "win32";
const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
const system32 = join(systemRoot, "System32");

export function systemTool(name: "curl" | "tar" | "taskkill"): string {
  return windows ? join(system32, name + ".exe") : join("/usr/bin", name);
}

export function dataHome(): string {
  const home = homedir();
  if (process.platform === "darwin") return join(home, "Library", "Application Support");
  const override = windows ? process.env.LOCALAPPDATA : process.env.XDG_DATA_HOME;
  return override && isAbsolute(override) ? override
    : windows ? join(home, "AppData", "Local") : join(home, ".local", "share");
}

export const deviceRoot = join(dataHome(), "VoXtream3");
export const owner = "voxtream3-tts/managed-v1";

export function modelCache(root: string): string {
  const directory = join(root, ".model-cache-v1");
  const stat = lstatSync(directory, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new UiError("unsafe");
  return directory;
}

export function cachedBytes(root: string): number {
  const directory = modelCache(root);
  if (!lstatSync(directory, { throwIfNoEntry: false })) return 0;
  return readdirSync(directory).reduce((total, name) => {
    const stat = lstatSync(join(directory, name));
    if (!/^[a-f0-9]{64}$/.test(name) || !stat.isFile()) throw new UiError("unsafe");
    return total + stat.size;
  }, 0);
}

export function checkRoot(root: string, vault?: string): void {
  if (vault) {
    const path = relative(vault, root);
    if (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep)) {
      throw new UiError("outsideVault");
    }
  }
  for (const path of [root, join(root, "voices"), join(root, "managed")]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new UiError("unsafe");
  }
}

export function installation(root: string) {
  checkRoot(root);
  const directory = join(root, "managed");
  if (!lstatSync(directory, { throwIfNoEntry: false })) return null;
  const marker = join(directory, "installation.json");
  const invalid = new UiError("unverified");
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 2048) throw invalid;
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(marker, "utf8"));
  } catch {
    throw invalid;
  }
  if (!isRecord(record) || record.owner !== owner || typeof record.version !== "string"
    || typeof record.bytes !== "number" || !Number.isSafeInteger(record.bytes) || record.bytes < 0
    || typeof record.checks !== "string" || !/^[0-9a-f]{64}$/.test(record.checks)) throw invalid;
  const folders = ["runtime", "cutter", "models", "bin", "cache", "temp", "logs"];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const allowed = entry.isDirectory() ? folders.includes(entry.name)
      : entry.isFile() && ["installation.json", "checksums.json", ".DS_Store"].includes(entry.name);
    if (!allowed) throw invalid;
  }
  const streamVersion = typeof record.streamVersion === "number" ? record.streamVersion : 1;
  return { directory, version: record.version, bytes: record.bytes, checks: record.checks, streamVersion };
}

export function runtimePaths(directory: string) {
  const runtime = join(directory, "runtime");
  const bin = join(directory, "bin");
  const models = join(directory, "models");
  const temp = join(directory, "temp");
  const cache = join(directory, "cache");
  const interpreter = windows ? "python.exe" : "bin/python3.13";
  const env = {
    ...(windows ? {
      SystemRoot: systemRoot, WINDIR: systemRoot, COMSPEC: join(system32, "cmd.exe"),
      PATHEXT: ".COM;.EXE;.BAT;.CMD", USERPROFILE: cache, APPDATA: cache, LOCALAPPDATA: cache
    } : {}),
    ...(windows && lstatSync(join(runtime, "llama.dll"), { throwIfNoEntry: false })?.isFile()
      ? { LLAMA_CPP_LIB_PATH: runtime, MTMD_CPP_LIB: runtime } : {}),
    PATH: (windows ? [bin, system32, systemRoot] : [bin, "/usr/bin", "/bin"]).join(delimiter),
    HOME: cache, TMPDIR: temp, TMP: temp, TEMP: temp, XDG_CACHE_HOME: cache,
    VOXTREAM_PROMPT_CACHE: join(cache, "prompts"),
    ...(process.platform === "darwin" ? { GGML_METAL_DEVICES: "0" } : {}),
    LANG: "en_US.UTF-8", HF_HOME: join(models, "huggingface"), HF_HUB_CACHE: join(models, "huggingface", "hub"),
    HF_HUB_OFFLINE: "1", HF_HUB_DISABLE_TELEMETRY: "1", TRANSFORMERS_OFFLINE: "1",
    PYTHAINLP_OFFLINE: "1", PYTHAINLP_DATA: join(models, "pythainlp-data"), NLTK_DATA: join(models, "nltk_data"),
    ...(process.platform === "linux" ? { LD_LIBRARY_PATH: bin } : {}),
    ESPEAK_LIBRARY: windows ? join(directory, "runtime/Lib/site-packages/espeakng_loader/espeak-ng.dll")
      : join(bin, process.platform === "linux" ? "libespeak-ng.so.1" : "libespeak-ng.1.dylib"),
    ESPEAK_DATA_PATH: windows ? "bin" : bin
  };
  return {
    python: join(runtime, interpreter), env,
    cutter: { python: join(directory, "cutter", interpreter), archive: join(directory, "cutter/cut.pyz"),
      path: env.PATH, env }
  };
}

function running(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isRecord(error) || error.code !== "ESRCH";
  }
}

export function lease(root: string, maintenance = false): () => void {
  checkRoot(root);
  const lock = join(root, ".maintenance");
  const marker = lstatSync(lock, { throwIfNoEntry: false });
  if (marker) {
    if (!marker.isFile() || marker.size > 12 || running(Number(readFileSync(lock, "utf8")))) throw new UiError("busy");
    unlinkSync(lock);
  }
  const file = join(root, ".use-" + process.pid + "-" + randomUUID());
  writeFileSync(file, String(process.pid), { flag: "wx", mode: 0o600 });
  let locked = false;
  const release = () => {
    if (locked) unlinkSync(lock);
    try { unlinkSync(file); } catch { return; }
  };
  try {
    if (!maintenance && lstatSync(lock, { throwIfNoEntry: false })) throw new UiError("busy");
    if (maintenance) {
      linkSync(file, lock);
      locked = true;
      for (const name of readdirSync(root)) {
        const match = /^\.use-(\d+)-[0-9a-f-]+$/.exec(name);
        const path = join(root, name);
        if (!match || path === file) continue;
        if (running(Number(match[1]))) throw new UiError("busy");
        unlinkSync(path);
      }
    }
    return release;
  } catch (error) {
    release();
    throw error;
  }
}
