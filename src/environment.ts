import { mkdir, mkdtemp, readFile, rename, rm, statfs, writeFile } from "fs/promises";
import { basename, isAbsolute, join } from "path";
import { setTimeout as delay } from "timers/promises";
import { version } from "../manifest.json";
import { cachedBytes, checkRoot, installation, lease, modelCache, owner, runtimePaths } from "./device";
import { systemCode } from "./diagnostics";
import { run, sha256 } from "./install-process";
import type { LanguageCode } from "./languages";
import { Label, UiError } from "./messages";
import { provision, requiredGB, supported } from "./provision";
import { isRecord } from "./types";
import { STREAM_VERSION } from "./protocol";

export { sha256, supported, requiredGB };
export type Task = "install" | "repair" | "verify" | "remove";
type Progress = (message: Label, percent: number) => void;

async function verify(directory: string, checksum: string, signal: AbortSignal, progress: Progress) {
  const manifest = join(directory, "checksums.json");
  if (await sha256(manifest, signal) !== checksum) throw new UiError("corruptList");
  const hashes: unknown = JSON.parse(await readFile(manifest, "utf8"));
  if (!isRecord(hashes) || !Object.keys(hashes).length) throw new UiError("invalidList");
  const entries = Object.entries(hashes);
  for (let offset = 0; offset < entries.length; offset += 16) {
    signal.throwIfAborted();
    if (offset % 512 === 0) progress("checkingFiles", Math.floor(95 * offset / entries.length));
    await Promise.all(entries.slice(offset, offset + 16).map(async ([name, expected]) => {
      if (isAbsolute(name) || /[\\:]/.test(name) || name.split("/").includes("..")
        || await sha256(join(directory, name), signal) !== expected) {
        throw new UiError("filesChanged");
      }
    }));
  }
}

async function checkTools(directory: string, signal: AbortSignal, progress: Progress) {
  progress("checkingTools", 96);
  const { python, cutter, env } = runtimePaths(directory);
  const check = async (program: string, ...args: string[]) => {
    const label = { key: "startupFailed", value: basename(program) } as const;
    try {
      await run(program, args, directory, signal, label, env);
    } catch (error) {
      const code = systemCode(error);
      if (!code) throw error;
      throw new UiError(label, code);
    }
  };
  await check(python, "-I", "-B", "-m", "tts_core", "--help");
  await check(cutter.python, "-I", "-B", "-c", "import requests, yt_dlp");
  await check(cutter.python, "-I", "-B", cutter.archive, "--version");
  for (const tool of ["ffmpeg", "ffprobe", "node", "espeak-ng"]) {
    const executable = process.platform === "win32" ? tool + ".exe" : tool;
    await check(join(directory, "bin", executable), tool.startsWith("ff") ? "-version" : "--version");
  }
}

async function moveEnvironment(source: string, target: string, step: "backup" | "activate" | "restore") {
  const waits = [100, 200, 400, 800, 1600, 3200];
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(source, target);
    } catch (error) {
      const code = systemCode(error);
      if (process.platform !== "win32" || attempt >= waits.length || !["EPERM", "EBUSY", "EACCES"].includes(code)) {
        throw new UiError("checkFolder", [step, "rename", code].filter(Boolean).join(" · "));
      }
      await delay(waits[attempt]);
    }
  }
}

export async function manage(root: string, task: Task, signal: AbortSignal, progress: Progress,
  language: LanguageCode = "en"): Promise<void> {
  checkRoot(root);
  signal.throwIfAborted();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const unlock = lease(root, true);
  try {
    signal.throwIfAborted();
    const current = installation(root);
    if (task === "remove") {
      progress("removing", 10);
      cachedBytes(root);
      await rm(modelCache(root), { recursive: true, force: true });
      if (current) await rm(current.directory, { recursive: true });
      return;
    }
    if (!supported) throw new UiError("unsupported");
    if (task === "verify") {
      if (!current) throw new UiError("refresh");
      await verify(current.directory, current.checks, signal, progress);
      await checkTools(current.directory, signal, progress);
      return;
    }
    if ((task === "install" && current) || (task === "repair" && !current)) {
      throw new UiError("refresh");
    }
    cachedBytes(root);
    const disk = await statfs(root);
    if (disk.bavail * disk.bsize < requiredGB * 1e9) {
      throw new UiError({ key: "noSpace", value: requiredGB + " GB" });
    }
    const stage = await mkdtemp(join(root, ".install-"));
    const target = join(root, "managed");
    const previous = stage + "-previous";
    try {
      await provision(stage, signal, progress, language);
      const checks = await sha256(join(stage, "checksums.json"), signal);
      const bytes = Number(await readFile(join(stage, "temp/bytes"), "utf8"));
      if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new UiError("invalidList");
      await rm(join(stage, "temp"), { recursive: true, maxRetries: 3 });
      await mkdir(join(stage, "temp"));
      await checkTools(stage, signal, progress);
      progress("environment", 97);
      if (installation(root)?.checks !== current?.checks) throw new UiError("refresh");
      const record = { owner, version, bytes, checks, streamVersion: STREAM_VERSION };
      await writeFile(join(stage, "installation.json"), JSON.stringify(record), { flag: "wx" });
      progress(task, 98);
      signal.throwIfAborted();
      if (current) await moveEnvironment(target, previous, "backup");
      try {
        await moveEnvironment(stage, target, "activate");
      } catch (error) {
        if (current) await moveEnvironment(previous, target, "restore");
        throw error;
      }
      progress("installed", 99);
      if (current) await rm(previous, { recursive: true, maxRetries: 3 });
      await rm(modelCache(root), { recursive: true, force: true, maxRetries: 3 });
      progress("ready", 100);
    } finally {
      await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    }
  } finally {
    unlock();
  }
}
