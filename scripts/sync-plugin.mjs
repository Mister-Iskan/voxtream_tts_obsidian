import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
const configuredTarget = process.env.OBSIDIAN_PLUGIN_DIR;
if (!configuredTarget) throw new Error("Укажите OBSIDIAN_PLUGIN_DIR для нового плагина voxtream3-tts.");
const target = resolve(configuredTarget);
if (basename(target) !== manifest.id || basename(dirname(target)) !== "plugins" || target === root) {
  throw new Error("Папка назначения должна быть plugins/voxtream3-tts; оригинальный плагин не перезаписывается.");
}

function rejectSymlink(path) {
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`Символическая ссылка не допускается: ${path}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

const sourceMain = join(root, "main.js");
rejectSymlink(sourceMain);
if (!existsSync(sourceMain)) throw new Error("Сначала выполните npm run build.");
const main = readFileSync(sourceMain);
if (!/^\/\*\r?\nVoXtream3 runtime: module\r?\n/.test(main.toString("utf8"))) {
  throw new Error("Нужна сборка с tts_core. Выполните npm run build.");
}

const entries = ["manifest.json", "styles.css", "versions.json", "THIRD_PARTY_NOTICES.txt"];
const directories = ["", "voices"];
for (const part of directories) rejectSymlink(join(target, part));
rejectSymlink(join(target, "main.js"));
for (const entry of entries) {
  if (!existsSync(join(root, entry))) throw new Error(`Не найден ${entry}; сначала выполните npm run build.`);
  rejectSymlink(join(root, entry));
  rejectSymlink(join(target, entry));
}
const installedManifest = join(target, "manifest.json");
if (existsSync(installedManifest) && JSON.parse(readFileSync(installedManifest, "utf8")).id !== manifest.id) {
  throw new Error("В папке назначения установлен другой плагин. Синхронизация отменена.");
}
mkdirSync(target, { recursive: true });
for (const entry of entries) copyFileSync(join(root, entry), join(target, entry));
const staging = mkdtempSync(join(target, ".voxtream3-sync-"));
try {
  const stagedMain = join(staging, "main.js");
  writeFileSync(stagedMain, main);
  renameSync(stagedMain, join(target, "main.js"));
} finally {
  rmSync(staging, { recursive: true, force: true });
}
console.log(`Плагин VoXtream3 скопирован в ${target}`);
