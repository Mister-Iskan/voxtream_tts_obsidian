import { spawn } from "child_process";
import { createHash } from "crypto";
import { createReadStream } from "fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, statfs, unlink, writeFile } from "fs/promises";
import { basename, dirname, isAbsolute, join } from "path";
import { pipeline } from "stream/promises";
import { checkRoot, installation, lease, owner, runtimePaths, systemTool } from "./device";
import { Label, UiError } from "./messages";
import { isRecord } from "./types";

interface Distribution {
  version: string;
  bytes: number;
  checks: string;
  archives: { name: string; bytes: number; sha256: string }[];
  source: string;
}

declare const VOXTREAM_PACKAGE: Record<string, Distribution>;
export const distribution = typeof VOXTREAM_PACKAGE === "undefined"
  ? null : VOXTREAM_PACKAGE[`${process.platform}-${process.arch}`] ?? null;

export type Task = "install" | "repair" | "verify" | "remove";
type Progress = (message: Label, percent: number) => void;

export async function sha256(file: string, signal?: AbortSignal): Promise<string> {
  const stat = await lstat(file);
  if (!stat.isFile()) throw new UiError("regularFile");
  const hash = createHash("sha256");
  if (stat.size < 512 * 1024) hash.update(await readFile(file, { signal }));
  else await pipeline(createReadStream(file), hash, { signal });
  return hash.digest("hex");
}

function run(executable: string, args: string[], cwd: string, signal: AbortSignal, message: Label): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd, env: runtimePaths(cwd).env, shell: false, windowsHide: true,
      stdio: "ignore", timeout: 600_000, killSignal: "SIGKILL"
    });
    const abort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", abort, { once: true });
    child.on("error", () => reject(new UiError(message)));
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      if (code === 0) resolve();
      else reject(new UiError(message));
    });
  });
}

async function unpack(directory: string, release: Distribution, signal: AbortSignal, progress: Progress) {
  const online = release.source.startsWith("https://");
  const scratch = join(directory, "temp", "package.tar.gz");
  for (const [index, archive] of release.archives.entries()) {
    const percent = index * 30;
    progress(online ? "downloadingPackage" : "readingPackage", percent + 2);
    if (online) {
      await run(systemTool("curl"), ["-q", "--proto", "=https", "--proto-redir", "=https", "-fsSL",
        "--connect-timeout", "15", "--speed-limit", "1024", "--speed-time", "45",
        "--max-filesize", String(archive.bytes), "-o", scratch, release.source + "/" + archive.name],
      directory, signal, "downloadFailed");
    } else {
      const local = join(dirname(directory), "release", archive.name);
      await copyFile(local, scratch);
    }
    progress("checksum", percent + 10);
    if ((await lstat(scratch)).size !== archive.bytes || await sha256(scratch, signal) !== archive.sha256) {
      throw new UiError("checksumFailed");
    }
    progress(index ? "extractingModels" : "extractingTools", percent + 17);
    const args = ["-xzf", scratch];
    if (process.platform !== "win32") args.push("--no-same-owner");
    await run(systemTool("tar"), args, directory, signal, "extractFailed");
    await unlink(scratch);
  }
}

async function verify(directory: string, checksum: string, signal: AbortSignal, progress: Progress) {
  const manifest = join(directory, "checksums.json");
  if (await sha256(manifest, signal) !== checksum) throw new UiError("corruptList");
  const hashes: unknown = JSON.parse(await readFile(manifest, "utf8"));
  if (!isRecord(hashes)) throw new UiError("invalidList");
  const entries = Object.entries(hashes);
  for (let offset = 0; offset < entries.length; offset += 16) {
    signal.throwIfAborted();
    if (offset % 512 === 0) progress("checkingFiles", 60 + Math.floor(35 * offset / entries.length));
    await Promise.all(entries.slice(offset, offset + 16).map(async ([name, expected]) => {
      if (isAbsolute(name) || /[\\:]/.test(name) || name.split("/").includes("..")
        || await sha256(join(directory, name), signal) !== expected) {
        throw new UiError("filesChanged");
      }
    }));
  }
  progress("checkingTools", 96);
  const { python, cutter } = runtimePaths(directory);
  const check = (program: string, ...args: string[]) =>
    run(program, args, directory, signal, { key: "startupFailed", value: basename(program) });
  await check(python, "-I", "-B", "-m", "tts_core", "--help");
  await check(cutter.python, "-I", "-B", cutter.archive, "--version");
  for (const tool of ["ffmpeg", "ffprobe", "node", "espeak-ng"]) {
    const executable = process.platform === "win32" ? tool + ".exe" : tool;
    await check(join(directory, "bin", executable), tool.startsWith("ff") ? "-version" : "--version");
  }
}

export async function manage(root: string, task: Task, signal: AbortSignal, progress: Progress,
  release: Distribution | null = distribution): Promise<void> {
  checkRoot(root);
  signal.throwIfAborted();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const unlock = lease(root, true);
  try {
    signal.throwIfAborted();
    const current = installation(root);
    if (task === "remove") {
      if (!current) return;
      progress("removing", 10);
      await rm(current.directory, { recursive: true });
      return;
    }
    if (!release) throw new UiError("missingPackage");
    if (task === "verify") {
      if (current?.checks !== release.checks) throw new UiError("versionMismatch");
      await verify(current.directory, current.checks, signal, progress);
      return;
    }
    if ((task === "install" && current) || (task === "repair" && !current)) {
      throw new UiError("refresh");
    }
    const disk = await statfs(root);
    const needed = release.bytes + Math.max(...release.archives.map((archive) => archive.bytes)) + 512 * 1024 ** 2;
    if (disk.bavail * disk.bsize < needed) {
      throw new UiError({ key: "noSpace", value: Math.ceil(needed / 1e9) + " GB" });
    }
    const stage = await mkdtemp(join(root, ".install-"));
    const target = join(root, "managed");
    const previous = stage + "-previous";
    try {
      for (const name of ["temp", "logs"]) await mkdir(join(stage, name));
      await unpack(stage, release, signal, progress);
      await verify(stage, release.checks, signal, progress);
      const { version, bytes, checks } = release;
      await writeFile(join(stage, "installation.json"), JSON.stringify({ owner, version, bytes, checks }), { flag: "wx" });
      signal.throwIfAborted();
      if (current) await rename(target, previous);
      try {
        await rename(stage, target);
      } catch (error) {
        if (current) await rename(previous, target);
        throw error;
      }
      if (current) await rm(previous, { recursive: true });
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  } finally {
    unlock();
  }
}
