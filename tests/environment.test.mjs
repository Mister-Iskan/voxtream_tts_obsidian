import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";

async function loadEnvironment(define = {}) {
  const bundle = await build({
    define,
    stdin: {
      contents: 'export * from "./environment"; export * from "./device"; export * from "./voice-files"; export * from "./types";',
      resolveDir: resolve(import.meta.dirname, "../src")
    },
    platform: "node", format: "esm", bundle: true, write: false
  });
  return import("data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].text).toString("base64"));
}

const api = await loadEnvironment();

test("selects only the native environment and matching interpreter and tools", async () => {
  const packages = { "darwin-arm64": { checks: "mac" }, "win32-x64": { checks: "windows" } };
  const load = (platform, arch, manifests = packages) => loadEnvironment({
    "process.platform": JSON.stringify(platform),
    "process.arch": JSON.stringify(arch),
    VOXTREAM_PACKAGE: JSON.stringify(manifests)
  });
  const mac = await load("darwin", "arm64");
  assert.equal(mac.distribution.checks, "mac");
  assert.equal(mac.runtimePaths("dir").python, join("dir", "runtime/bin/python3.13"));
  const windows = await load("win32", "x64");
  const { python, cutter, env } = windows.runtimePaths("dir");
  assert.equal(windows.distribution.checks, "windows");
  assert.equal(python, join("dir", "runtime", "python.exe"));
  assert.equal(cutter.python, join("dir", "cutter", "python.exe"));
  assert.equal(env.ESPEAK_LIBRARY, join("dir", "bin", "libespeak-ng.dll"));
  assert.equal(windows.systemTool("tar"), join(env.SystemRoot, "System32", "tar.exe"));
  assert.equal(windows.systemTool("curl"), join(env.SystemRoot, "System32", "curl.exe"));
  assert.doesNotMatch(env.PATH, /\/usr\/bin/);
  assert.equal((await load("linux", "x64")).distribution, null);
  assert.equal((await load("win32", "arm64")).distribution, null);
  assert.equal((await load("win32", "x64", { "darwin-arm64": packages["darwin-arm64"] })).distribution, null);
});

async function fixture(context) {
  const temp = await mkdtemp(join(tmpdir(), "voxtream managed "));
  context.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, "VoXtream3");
  const managed = join(root, "managed");
  const voices = join(root, "voices");
  const plugin = join(temp, "vault/plugins/voxtream3-tts");
  const legacy = join(plugin, "voices");
  await mkdir(legacy, { recursive: true });
  await mkdir(voices, { recursive: true });
  const task = (action, release = null, progress = () => {}, signal = new AbortController().signal) =>
    api.manage(root, action, signal, progress, release);
  return { temp, root, managed, voices, plugin, legacy, task };
}

async function makePackage(temp) {
  const source = join(temp, "source");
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
  const name = "test.tar.gz";
  const archive = join(temp, name);
  execFileSync("/usr/bin/tar", ["-czf", archive, "-C", source, ...await readdir(source)], { env: { COPYFILE_DISABLE: "1" } });
  return { source: "", version: "fixture", bytes: 4096, checks: await api.sha256(checks),
    archives: [{ name, bytes: (await readFile(archive)).length, sha256: await api.sha256(archive) }] };
}

test("install, verify, failed repair, repair and uninstall preserve voices", { skip: process.platform !== "darwin" }, async (context) => {
  const { root, managed, voices, temp, task } = await fixture(context);
  const archives = join(temp, "local archives");
  const release = await makePackage(archives);
  const voice = join(voices, "голос.mp3");
  await writeFile(voice, "keep");
  await assert.rejects(task("install", release), { code: "ENOENT" });
  assert.equal(api.installation(root), null);
  await symlink(archives, join(root, "release"), "dir");
  await task("install", release);
  assert.equal(api.installation(root).version, "fixture");
  await task("verify", release);
  const weights = join(managed, "models/weights");
  await writeFile(weights, "corrupt");
  await assert.rejects(task("verify", release), /изменены/);
  const broken = { ...release, archives: [{ ...release.archives[0], sha256: "0".repeat(64) }] };
  await assert.rejects(task("repair", broken), /сумма/);
  assert.equal(await readFile(weights, "utf8"), "corrupt");
  const controller = new AbortController();
  await assert.rejects(task("repair", release, () => controller.abort(), controller.signal));
  assert.deepEqual((await readdir(root)).sort(), ["managed", "release", "voices"]);
  await task("repair", release);
  await task("verify", release);
  await task("remove");
  assert.equal(api.installation(root), null);
  assert.equal(await readFile(voice, "utf8"), "keep");
  assert.deepEqual((await readdir(root)).sort(), ["release", "voices"]);
  assert.equal(await api.sha256(join(archives, release.archives[0].name)), release.archives[0].sha256);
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
