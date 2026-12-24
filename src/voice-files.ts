import { constants, FSWatcher, watch } from "fs";
import { copyFile, lstat, mkdir, readdir, unlink } from "fs/promises";
import { join } from "path";
import { checkRoot } from "./device";
import { sha256 } from "./install-process";
import { UiError } from "./messages";
import { isRecord, isVoiceFileName } from "./types";

const voiceOrder = new Intl.Collator("ru", { numeric: true });

async function checkDirectory(directory: string): Promise<void> {
  if (!(await lstat(directory)).isDirectory()) throw new UiError("voiceFolderUnavailable");
}

export async function ensureVoiceDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await checkDirectory(directory);
}

export async function migrateVoices(plugin: string, root: string): Promise<number> {
  const source = join(plugin, "voices");
  const destination = join(root, "voices");
  checkRoot(root);
  await checkDirectory(plugin);
  await checkDirectory(source);
  await ensureVoiceDirectory(destination);
  const origin = await lstat(source);
  const target = await lstat(destination);
  if (origin.dev === target.dev && origin.ino === target.ino) return 0;
  const names = (await readdir(source)).filter(isVoiceFileName);
  const copies = [];
  for (const name of names) {
    const from = join(source, name);
    const to = join(destination, name);
    const digest = await sha256(from);
    try {
      await copyFile(from, to, constants.COPYFILE_EXCL);
    } catch (error) {
      if (!isRecord(error) || error.code !== "EEXIST") throw error;
    }
    if (await sha256(to) !== digest) {
      throw new UiError("duplicate");
    }
    copies.push({ from, to, digest });
  }
  for (const { from, to, digest } of copies) {
    await checkDirectory(source);
    await checkDirectory(destination);
    if (await sha256(from) !== digest || await sha256(to) !== digest) {
      throw new UiError("modified");
    }
    await unlink(from);
  }
  return copies.length;
}

export function observeVoiceFiles(directory: string, onFiles: (files: string[] | null) => void): {
  refresh: () => void;
  close: () => void;
} {
  let closed = false;
  let generation = 0;
  let watcher: FSWatcher | null = null;
  let previous: string[] | null | undefined;

  function publish(files: string[] | null): void {
    const last = previous;
    if (files === last || (files && last && files.length === last.length
      && files.every((name, index) => name === last[index]))) return;
    previous = files;
    onFiles(files);
  }

  function closeWatcher(): void {
    watcher?.close();
    watcher = null;
  }

  function refresh(): void {
    void readFiles();
  }

  async function readFiles(): Promise<void> {
    if (closed) return;
    const request = ++generation;
    try {
      await checkDirectory(directory);
      if (closed || request !== generation) return;
      if (!watcher) {
        try {
          watcher = watch(directory, { persistent: false }, refresh);
          watcher.on("error", closeWatcher);
        } catch {
          watcher = null;
        }
      }
      const entries = await readdir(directory, { withFileTypes: true });
      if (closed || request !== generation) return;
      const files = entries.filter((entry) => entry.isFile() && isVoiceFileName(entry.name))
        .map((entry) => entry.name).sort((first, second) => voiceOrder.compare(first, second));
      publish(files);
    } catch {
      if (!closed && request === generation) {
        closeWatcher();
        publish(null);
      }
    }
  }

  void ensureVoiceDirectory(directory).then(refresh, refresh);
  return {
    refresh,
    close: () => {
      closed = true;
      closeWatcher();
    }
  };
}
