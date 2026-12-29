import { spawn } from "child_process";
import { createHash } from "crypto";
import { createReadStream } from "fs";
import { lstat, readFile } from "fs/promises";
import { join, relative, sep } from "path";
import { pipeline } from "stream/promises";
import { setTimeout as delay } from "timers/promises";
import { runtimePaths, systemTool } from "./device";
import { ProcessFailure, processFailure, systemCode } from "./diagnostics";
import { Label, UiError } from "./messages";

async function digest(file: string, signal?: AbortSignal, npm = false): Promise<string> {
  const stat = await lstat(file);
  if (!stat.isFile()) throw new UiError("regularFile");
  const hash = createHash(npm ? "sha512" : "sha256");
  if (stat.size < 512 * 1024) hash.update(await readFile(file, { signal }));
  else await pipeline(createReadStream(file), hash, { signal });
  return npm ? "sha512-" + hash.digest("base64") : hash.digest("hex");
}

export function sha256(file: string, signal?: AbortSignal): Promise<string> {
  return digest(file, signal);
}

export function setupEnv(stage: string): NodeJS.ProcessEnv {
  const { env } = runtimePaths(stage);
  return {
    ...env, HF_HUB_OFFLINE: "0", TRANSFORMERS_OFFLINE: "0", PYTHAINLP_OFFLINE: "0",
    HF_HUB_DISABLE_IMPLICIT_TOKEN: "1", HF_HUB_DISABLE_XET: "1",
    UV_CACHE_DIR: join(env.TMPDIR, "uv-cache"), UV_PYTHON_INSTALL_DIR: join(env.TMPDIR, "python"),
    UV_NO_CONFIG: "1", UV_PYTHON_DOWNLOADS: "never", UV_LINK_MODE: "copy", UV_HTTP_TIMEOUT: "120",
    PIP_CONFIG_FILE: process.platform === "win32" ? "NUL" : "/dev/null"
  };
}

export function run(executable: string, args: string[], cwd: string, signal: AbortSignal, message: Label,
  env: NodeJS.ProcessEnv = setupEnv(cwd)): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = spawn(executable, args, {
      cwd, env, shell: false, windowsHide: true, detached, stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-8192);
    });
    function stop(): void {
      if (!child.pid) return;
      try {
        if (detached) process.kill(-child.pid, "SIGKILL");
        else spawn(systemTool("taskkill"), ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true, stdio: "ignore"
        }).once("error", () => child.kill());
      } catch {
        child.kill();
      }
    }
    const timer = window.setTimeout(() => {
      stderr = "Timeout";
      stop();
    }, 60 * 60 * 1000);
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", error => reject(new UiError(message, systemCode(error))));
    child.once("close", (code, reason) => {
      window.clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (code === 0 && !signal.aborted) resolve();
      else reject(processFailure(message, stderr, code ?? reason));
    });
  });
}

export function extract(stage: string, file: string, directory: string, signal: AbortSignal, ...entries: string[]) {
  const local = (path: string) => relative(stage, path).split(sep).join("/");
  return run(systemTool("tar"), ["-xf", local(file), "-C", local(directory), ...entries], stage, signal, "extractFailed");
}

function retryableDownload(error: ProcessFailure): boolean {
  if (typeof error.exit !== "number") return false;
  if (error.exit === 22) return /\bHTTP (408|429|500|502|503|504)\b/.test(error.detail);
  if (error.exit === 35) return !error.detail.includes("certificate verification failed");
  return [5, 6, 7, 16, 18, 28, 52, 55, 56, 92].includes(error.exit);
}

export async function fetchFile(url: string, file: string, stage: string, signal: AbortSignal, maxBytes: number) {
  const request = (...options: string[]) => run(systemTool("curl"), [
    "-q", "--proto", "=https", "--proto-redir", "=https", "-fsSL", "--globoff",
    "--connect-timeout", "15", "--speed-limit", "1024", "--speed-time", "20",
    "--max-filesize", String(maxBytes), ...options, "-o", file, url
  ], stage, signal, "downloadFailed");
  const backoff = [1000, 3000];
  let resume = false;
  let canResume = true;
  let http1 = false;
  let retries = 0;
  for (;;) {
    try {
      await request(...(http1 ? ["--http1.1"] : []), ...(resume ? ["--continue-at", "-"] : []));
      break;
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof ProcessFailure)) throw error;
      if (resume && error.exit === 33) {
        canResume = false;
        resume = false;
        continue;
      }
      if (retries >= backoff.length || !retryableDownload(error)) throw error;
      const partial = await lstat(file).catch(() => undefined);
      if (partial && (!partial.isFile() || partial.size >= maxBytes)) throw error;
      resume = canResume && Boolean(partial?.size);
      if (error.exit === 35) http1 = true;
      await delay(backoff[retries++], undefined, { signal });
    }
  }
  if ((await lstat(file)).size > maxBytes) throw new UiError("downloadFailed");
}

export async function download(url: string, file: string, expected: string, stage: string, signal: AbortSignal,
  maxBytes = 256 * 1024 ** 2): Promise<void> {
  await fetchFile(url, file, stage, signal, maxBytes);
  if (await digest(file, signal, expected.startsWith("sha512-")) !== expected) throw new UiError("checksumFailed");
}
