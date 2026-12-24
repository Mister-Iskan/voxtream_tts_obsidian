import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";

async function loadEnvironment(define = {}, plugins = []) {
  const bundle = await build({
    define: { window: "globalThis", ...define }, plugins, loader: { ".py": "text" },
    stdin: {
      contents: 'export * from "./environment"; export * from "./device"; export * from "./voice-files"; export * from "./types"; export { download, run, setupEnv } from "./install-process";',
      resolveDir: resolve(import.meta.dirname, "../src")
    },
    platform: "node", format: "esm", bundle: true, write: false
  });
  return import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
}

const api = await loadEnvironment({}, [{
  name: "local-environment-fixture",
  setup(builder) {
    builder.onResolve({ filter: /^\.\/provision$/ }, () => ({ path: "provision", namespace: "fixture" }));
    builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
      contents: "export const supported = true, requiredGB = 0; export const provision = (...args) => globalThis.prepareFixture(...args);"
    }));
  }
}]);

test("resumes a partial download, falls back to a fresh copy and still checks the digest", async (context) => {
  const { temp } = await fixture(context);
  const file = join(temp, "package");
  const { download } = await loadEnvironment({}, [{
    name: "interrupted-transfer",
    setup(builder) {
      builder.onResolve({ filter: /^child_process$/ }, () => ({ path: "curl", namespace: "fixture" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
        contents: `
          import { EventEmitter } from "node:events";
          import { PassThrough } from "node:stream";
          import { writeFileSync } from "node:fs";
          let attempt = 0;
          export function spawn(program, args) {
            const process = new EventEmitter();
            process.stderr = new PassThrough();
            const resume = args.includes("--continue-at");
            const file = args[args.indexOf("-o") + 1];
            const code = [28, 33, 0, 28, 0][attempt++];
            if (resume !== (attempt === 2 || attempt === 5)) throw new Error("Unexpected resume");
            if (code !== 33) writeFileSync(file, code === 28 ? "a" : resume ? "bc" : "abc", { flag: resume ? "a" : "w" });
            queueMicrotask(() => process.emit("close", code));
            return process;
          }
        `
      }));
    }
  }]);
  const fetch = digest => download("https://example.invalid/package", file, digest, temp, context.signal);
  await fetch("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  await assert.rejects(fetch("0".repeat(64)), error => error.label === "checksumFailed");
  assert.equal(await readFile(file, "utf8"), "abc");
});

test("failed downloads keep HTTP and exit codes but discard URLs, paths and raw stderr", async context => {
  const { temp } = await fixture(context);
  const script = [
    'process.stderr.write("x".repeat(20000) + "\\n")',
    'process.stderr.write("HfHubHTTPError: 403 Client Error: https://example.invalid/?token=hidden /private/voice.mp3\\n")',
    'process.exitCode = 22'
  ].join(";");
  await assert.rejects(api.run(process.execPath, ["-e", script], temp, context.signal, "downloadFailed"), error => {
    assert.equal(error.label, "downloadFailed");
    assert.equal(error.detail, "exit 22 · HfHubHTTPError · HTTP 403");
    assert.doesNotMatch(error.message, /example|hidden|voice|https|token/);
    return true;
  });
});

test("selects only the native environment and matching interpreter and tools", async () => {
  const load = (platform, arch) => loadEnvironment({
    "process.platform": JSON.stringify(platform),
    "process.arch": JSON.stringify(arch)
  });
  const mac = await load("darwin", "arm64");
  assert.equal(mac.supported, true);
  assert.equal(mac.runtimePaths("dir").python, join("dir", "runtime/bin/python3.13"));
  const windows = await load("win32", "x64");
  const { python, cutter, env } = windows.runtimePaths("dir");
  assert.equal(windows.supported, true);
  assert.equal(python, join("dir", "runtime", "python.exe"));
  assert.equal(cutter.python, join("dir", "cutter", "python.exe"));
  assert.equal(env.ESPEAK_LIBRARY, join("dir", "runtime/Lib/site-packages/espeakng_loader/espeak-ng.dll"));
  assert.equal(env.ESPEAK_DATA_PATH, "bin");
  assert.equal(windows.systemTool("tar"), join(env.SystemRoot, "System32", "tar.exe"));
  assert.equal(windows.systemTool("curl"), join(env.SystemRoot, "System32", "curl.exe"));
  assert.doesNotMatch(env.PATH, /\/usr\/bin/);
  assert.equal((await load("linux", "x64")).supported, false);
  assert.equal((await load("win32", "arm64")).supported, false);
});

test("Windows uses the CPU libraries before and after moving the runtime, without breaking older installs", async (context) => {
  const { root, managed } = await fixture(context);
  const stage = join(root, ".install-test");
  const windows = await loadEnvironment({ "process.platform": '"win32"', "process.arch": '"x64"' });
  const mac = await loadEnvironment({ "process.platform": '"darwin"', "process.arch": '"arm64"' });
  await mkdir(join(stage, "runtime"), { recursive: true });
  assert.equal(windows.runtimePaths(stage).env.LLAMA_CPP_LIB_PATH, undefined);
  await writeFile(join(stage, "runtime", "llama.dll"), "");
  assert.equal(windows.setupEnv(stage).LLAMA_CPP_LIB_PATH, join(stage, "runtime"));
  await rename(stage, managed);
  const { env } = windows.runtimePaths(managed);
  assert.equal(env.LLAMA_CPP_LIB_PATH, join(managed, "runtime"));
  assert.equal(env.MTMD_CPP_LIB, env.LLAMA_CPP_LIB_PATH);
  assert.equal(mac.runtimePaths(managed).env.LLAMA_CPP_LIB_PATH, undefined);
});

async function fixture(context) {
  const temp = await mkdtemp(join(tmpdir(), "voxtream managed "));
  context.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, "VoXtream3");
  const managed = join(root, "managed");
  const voices = join(root, "voices");
  const plugin = join(temp, "vault/plugins/voxtream-tts");
  const legacy = join(plugin, "voices");
  await mkdir(legacy, { recursive: true });
  await mkdir(voices, { recursive: true });
  const task = (action, progress = () => {}, signal = new AbortController().signal) =>
    api.manage(root, action, signal, progress);
  return { temp, root, managed, voices, plugin, legacy, task };
}

async function prepareFixture(source, signal, progress) {
  progress("checkingFiles", 90);
  signal.throwIfAborted();
  const paths = ["runtime/bin/python3.13", "cutter/bin/python3.13", "cutter/cut.pyz",
    "bin/ffmpeg", "bin/ffprobe", "bin/node", "bin/espeak-ng", "models/weights", "cache/file"];
  const hashes = {};
  for (const name of paths) {
    const file = join(source, name);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    hashes[name] = await api.sha256(file);
  }
  const checks = join(source, "checksums.json");
  await writeFile(checks, JSON.stringify(hashes));
  await mkdir(join(source, "temp"));
  await writeFile(join(source, "temp/bytes"), "4096");
}

test("install, verify, failed repair, repair and uninstall preserve voices", { skip: process.platform !== "darwin" }, async (context) => {
  const { root, managed, voices, task } = await fixture(context);
  const voice = join(voices, "голос.mp3");
  await writeFile(voice, "keep");
  context.after(() => { delete globalThis.prepareFixture; });
  const fail = async () => { throw new Error("failed preparation"); };
  globalThis.prepareFixture = fail;
  await assert.rejects(task("install"), /failed preparation/);
  assert.equal(api.installation(root), null);
  globalThis.prepareFixture = prepareFixture;
  await task("install");
  assert.equal(api.installation(root).bytes, 4096);
  await task("verify");
  const weights = join(managed, "models/weights");
  await writeFile(weights, "corrupt");
  await assert.rejects(task("verify"), /изменены/);
  globalThis.prepareFixture = fail;
  await assert.rejects(task("repair"), /failed preparation/);
  globalThis.prepareFixture = prepareFixture;
  assert.equal(await readFile(weights, "utf8"), "corrupt");
  const controller = new AbortController();
  await assert.rejects(task("repair", () => controller.abort(), controller.signal));
  assert.deepEqual((await readdir(root)).sort(), ["managed", "voices"]);
  await task("repair");
  await task("verify");
  await task("remove");
  assert.equal(api.installation(root), null);
  assert.equal(await readFile(voice, "utf8"), "keep");
  assert.deepEqual((await readdir(root)).sort(), ["voices"]);
});

test("refuse unmanaged, redirected or ambiguous removal, including concurrent use", async (context) => {
  const { root, managed, voices, task, temp } = await fixture(context);
  const voice = join(voices, "voice.mp3");
  await writeFile(voice, "keep");
  assert.throws(() => api.checkRoot(root, temp), /внутри/);
  await symlink(voices, managed, "dir");
  await assert.rejects(task("remove"), /ссылки/);
  await rm(managed);
  await mkdir(managed);
  await assert.rejects(task("remove"), /заблокировано/);
  await writeFile(join(managed, "installation.json"), JSON.stringify({
    owner: api.owner, version: "fixture", bytes: 42, checks: "a".repeat(64)
  }));
  const release = api.lease(root);
  await assert.rejects(task("remove"), /занято/);
  release();
  const unlock = api.lease(root, true);
  assert.throws(() => api.lease(root), /занято/);
  unlock();
  await mkdir(join(managed, "voices"));
  await assert.rejects(task("remove"), /заблокировано/);
  assert.equal(await readFile(voice, "utf8"), "keep");
});

test("migration verifies all copies before removing any originals; repeatable after collision", async (context) => {
  const { root, voices, legacy, plugin } = await fixture(context);
  await writeFile(join(legacy, "Первый.MP3"), "one");
  await writeFile(join(legacy, "second.mp3"), "two");
  await writeFile(join(legacy, "readme"), "keep");
  await writeFile(join(voices, "second.mp3"), "other");
  await assert.rejects(api.migrateVoices(plugin, root), /одинаковым/);
  assert.equal(await readFile(join(voices, "second.mp3"), "utf8"), "other");
  assert.equal((await readdir(legacy)).length, 3);
  await writeFile(join(voices, "second.mp3"), "two");
  assert.equal(await api.migrateVoices(plugin, root), 2);
  assert.equal(await api.migrateVoices(plugin, root), 0);
  assert.deepEqual(await readdir(legacy), ["readme"]);
  assert.equal(await readFile(join(voices, "Первый.MP3"), "utf8"), "one");
  assert.equal(await readFile(join(voices, "second.mp3"), "utf8"), "two");
});

test("migration does not follow voice symlinks or execute a Python path saved in a vault", async (context) => {
  const { root, voices, legacy, plugin } = await fixture(context);
  await writeFile(join(voices, "private.mp3"), "private");
  await symlink(join(voices, "private.mp3"), join(legacy, "link.mp3"));
  await assert.rejects(api.migrateVoices(plugin, root), /ссылка/);
  assert.equal(existsSync(join(voices, "link.mp3")), false);
  assert.equal(api.readSettings({ pythonCommand: "/path/from/sync" }).pythonCommand, "");
});
