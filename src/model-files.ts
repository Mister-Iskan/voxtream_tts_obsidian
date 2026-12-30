import { constants, copyFile, link, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "path";
import { modelCache, runtimePaths } from "./device";
import { download, fetchFile, run, sha256 } from "./install-process";
import { Label, UiError } from "./messages";

type Snapshot = { revision: string; files: Record<string, string> };
type Progress = (message: Label, percent: number) => void;
type Asset = { url: string; targets: string[] };

const languageModels: Record<string, Snapshot> = {
  "renikud/renikud": {
    revision: "a59c632c8cbac0f8c63f298cad77ef3a3a2547c9",
    files: { "model.onnx": "8b881a3a8f00283d86c6d1feea44d37e09c1ea6609a4de7d820d937e7f3dbbca" }
  },
  "pythainlp/thaig2p-v2.0": {
    revision: "208e1806a07c7294d109cf9f1206f276285c6808",
    files: {
      "source.spm": "61e0cbc4026de407cea3dd3fa9f5ce409eb90004568890b50432916837a8542f",
      "target.spm": "61e0cbc4026de407cea3dd3fa9f5ce409eb90004568890b50432916837a8542f",
      "tokenizer_config.json": "4a94fc6ce2999a65fbff76ad22fd06123ed24156451b77a0eeacf7802318f28c",
      "special_tokens_map.json": "5e4d1f5e759d74cb1c2fe1d165cfc62b5237aa904de759380cd6f43042eec723",
      "config.json": "2acf9a8895e3eb3b4f943b9614bbad2c280a104d2f2873a695e7e798fbe3021d",
      "pytorch_model.bin": "8db62a231fda1854229846deb65fa62dae48ba9dfc169c45adc2fadb8606f42a",
      "vocab.json": "c73e61558b5acad1e4ee0e24cba3d20164b4669821de8daca3ea083c66da882c"
    }
  }
};

const weightBytes = 2_023_378_458;
const speaker = "b3-vb2+vox2+cnc2_v0-lm.onnx";
const speakerHash = "53a581b5e579f362c86ee5909821a9241e1742bc721d2a285770b61f776da726";
const thai = "thaig2p-0.1.tar";
const thaiHash = "2adcd3d32bf7b8b85c96bba3ac1fb387ea971685f1af14ac414d8b693fa2ad20";

function weights(stage: string, core: Record<string, Snapshot>) {
  const { env } = runtimePaths(stage);
  const assets = new Map<string, Asset>();
  for (const [repo, spec] of Object.entries({ ...core, ...languageModels })) {
    const snapshot = join(env.HF_HUB_CACHE, "models--" + repo.replace("/", "--"), "snapshots", spec.revision);
    for (const [name, hash] of Object.entries(spec.files)) {
      const url = "https://huggingface.co/" + repo + "/resolve/" + spec.revision + "/" + name;
      const asset: Asset = assets.get(hash) ?? { url, targets: [] };
      asset.targets.push(join(snapshot, name));
      assets.set(hash, asset);
    }
  }
  assets.set(speakerHash, {
    url: "https://github.com/mediainbox/redimnet2-onnx/releases/download/models-v1/" + speaker,
    targets: [join(env.XDG_CACHE_HOME, "redimnet2-onnx/models-v1", speaker)]
  });
  assets.set(thaiHash, {
    url: "https://github.com/PyThaiNLP/pythainlp-corpus/releases/download/thaig2p-v0.1/" + thai,
    targets: [join(env.PYTHAINLP_DATA, thai)]
  });
  return assets;
}

async function reuse(file: string, hash: string, signal: AbortSignal) {
  const stat = await lstat(file).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!stat) return false;
  if (!stat.isFile()) throw new UiError("unsafe");
  if (await sha256(file, signal) === hash) return true;
  await unlink(file);
  return false;
}

async function reuseWeight(stage: string, target: string, file: string, hash: string, signal: AbortSignal) {
  if (await reuse(file, hash, signal)) return true;
  const name = relative(stage, target);
  if (isAbsolute(name) || name.startsWith(".." + sep)) throw new UiError("unsafe");
  const root = dirname(stage);
  const previous = join(root, "managed", name);
  const stat = await lstat(previous).catch(() => null);
  if (!stat?.isFile() || await realpath(previous) !== join(await realpath(root), "managed", name)) return false;
  signal.throwIfAborted();
  await copyFile(previous, file, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  return reuse(file, hash, signal);
}

async function place(file: string, target: string) {
  await mkdir(dirname(target), { recursive: true });
  await link(file, target);
}

export async function downloadWeights(stage: string, cache: string, assets: Map<string, Asset>,
  signal: AbortSignal, progress: Progress) {
  const transfers = new Set<string>();
  const queue = assets.entries();
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  let completed = 0;
  let last = -1;
  let timer: number | undefined;
  const report = (bytes: number) => {
    if (bytes === last) return;
    last = bytes;
    const value = "Hugging Face · GitHub · " + Math.floor(bytes / 1e6) + " / " + Math.floor(weightBytes / 1e6) + " MB";
    progress({ key: "downloadFrom", value }, 60 + Math.min(23, Math.floor(23 * bytes / weightBytes)));
  };
  const tick = async () => {
    const files = [...transfers];
    const sizes = await Promise.all(files.map(file => lstat(file).then(stat => stat.size, () => 0)));
    if (controller.signal.aborted) return;
    const bytes = sizes.reduce((sum, size, index) => sum + (transfers.has(files[index]) ? size : 0), completed);
    report(bytes);
    timer = window.setTimeout(() => void tick(), 500);
  };
  const worker = async () => {
    const { signal } = controller;
    for (const [hash, asset] of queue) {
      signal.throwIfAborted();
      if (!/^[a-f0-9]{64}$/.test(hash)) throw new UiError("invalidList");
      const file = join(cache, hash);
      if (!await reuseWeight(stage, asset.targets[0], file, hash, signal)) {
        const partial = join(stage, "temp", hash);
        transfers.add(partial);
        await download(asset.url, partial, hash, stage, signal, 512 * 1024 ** 2);
        await rename(partial, file);
        transfers.delete(partial);
      }
      completed += (await lstat(file)).size;
      for (const target of asset.targets) await place(file, target);
    }
  };
  await tick();
  const jobs = Array.from({ length: 4 }, worker);
  try {
    await Promise.all(jobs);
    signal.throwIfAborted();
    report(completed);
  } finally {
    cancel();
    window.clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    await Promise.allSettled(jobs);
  }
}

async function prepareArabic(stage: string, cache: string, signal: AbortSignal) {
  const { python } = runtimePaths(stage);
  const arabic = join(stage, "runtime", process.platform === "win32" ? "Lib" : "lib/python3.13",
    "site-packages/catt_tashkeel/onnx_models/eo_model");
  const models = [
    ["encoder.onnx", "437a99c032ec7de4249280efbc4dce2d0532f95c9fe8356debf24ce05a34ba6a"],
    ["decoder.onnx", "e6575bdba8623bf51a6d459fc4955e8a98aa3c6c2ffc5abffac26e883792bc80"]
  ];
  const archive = join(stage, "temp", "catt.zip");
  let extracted = false;
  for (const [name, hash] of models) {
    const file = join(cache, hash);
    if (!await reuseWeight(stage, join(arabic, name), file, hash, signal)) {
      if (!extracted) {
        await fetchFile("https://github.com/abjadai/catt/releases/download/v2/eo_model_onnx.zip",
          archive, stage, signal, 100 * 1024 ** 2);
        await run(python, ["-I", "-B", join(stage, "temp/prepare_environment.py"), "catt"], stage, signal, "extractFailed");
        extracted = true;
      }
      const model = join(stage, "temp", name);
      if (await sha256(model, signal) !== hash) throw new UiError("checksumFailed");
      await rename(model, file);
    }
    await place(file, join(arabic, name));
  }
}

export async function prepareWeights(stage: string, signal: AbortSignal, progress: Progress) {
  const manifest = join(stage, "temp/voxtream_tts_core/tts_core/synthesis/assets.json");
  const assets = weights(stage, JSON.parse(await readFile(manifest, "utf8")));
  const cache = modelCache(dirname(stage));
  await mkdir(cache, { recursive: true, mode: 0o700 });
  await downloadWeights(stage, cache, assets, signal, progress);
  const { env } = runtimePaths(stage);
  const refs = join(env.HF_HUB_CACHE, "models--renikud--renikud/refs");
  await mkdir(refs, { recursive: true });
  await writeFile(join(refs, "main"), languageModels["renikud/renikud"].revision);
  const entry = { name: "thai-g2p", version: "0.1", filename: thai, is_folder: false, foldername: null };
  await writeFile(join(env.PYTHAINLP_DATA, "db.json"), JSON.stringify({ _default: { "1": entry } }));
  progress({ key: "downloadFrom", value: "GitHub · CATT" }, 84);
  await prepareArabic(stage, cache, signal);
}
