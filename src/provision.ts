import { chmod, mkdir, rename, rm, writeFile } from "fs/promises";
import { basename, join } from "path";
import { runtimePaths } from "./device";
import { download, extract, fetchFile, run, setupEnv } from "./install-process";
import type { Label } from "./messages";
import { prepareNativeTools } from "./native-tools";
import prepare from "./prepare_environment.py";

const windows = process.platform === "win32";
export const supported = windows ? process.arch === "x64" : process.platform === "darwin" && process.arch === "arm64";
export const requiredGB = 10;

const platform = windows ? {
  target: "windows-x64",
  uv: "uv-x86_64-pc-windows-msvc.zip",
  uvHash: "9cb567fcd92f31431220ce620787043b946c30b9bb46ca213780e5ef471453be",
  python: "x86_64-pc-windows-msvc",
  pythonHash: "da73138f249d9eb38acf7b43225c40a8cd5ee2218474bbcf567e274626005f37",
  llama: "win_amd64",
  llamaHash: "8c6a06b7128cd9dff06e9c3d918e6a7a7f95b39554a1bec12e84537df9a4bdf4",
  extensions: [
    ["win-64/editdistance-0.8.1-py313hfe59770_0", "edbef2a4c215c95226259841f70b2165450f3fa24d5a9089db6b33e17dc7a2a6"],
    ["win-64/markupsafe-2.1.5-py313ha7868ed_1", "14c83120be6189bf934179f4e78e58791c5a6f6e24beaab4eed76d30ad81297f"]
  ]
} : {
  target: "macos-arm64",
  uv: "uv-aarch64-apple-darwin.tar.gz",
  uvHash: "12163fe09eb292d3ad1ea0f132a84485c902e2ff360d57562bf676e6615fcba0",
  python: "aarch64-apple-darwin",
  pythonHash: "718a87bf84d81cb81355488ca37be1f66c2252304be2090721016948de96e7ca",
  llama: "macosx_11_0_arm64",
  llamaHash: "1b239fcfd73288435d09f30a1c46488132cfa65a14c0d3fb71dc51daf355e197",
  extensions: [
    ["osx-arm64/editdistance-0.8.1-py313h6deaedc_0", "be33cd8afe0996a5d5f0165b93f1aefea1cb9c9dd8a6ae2d01b39696fb8f7fad"],
    ["osx-arm64/markupsafe-2.1.5-py313h20a7fcf_1", "bd060f3d95964d895ef95e9314eec5290711d917e41c1bce282bbc5418629422"]
  ]
};

const sources = [
  ["voxtream_tts_core", "96bfd7b8d4dd70f9b90101d8d981f1d94905a624", "318b15c026ea84d538cdecf52dd2b2308d24e1060397ca6deed01f514fedc7ff"],
  ["yt_cut", "e9e0de1aaedc965e8165a051643292d1a8a9e5f0", "6c6c9876c03822098ecb615148c42360c815c620907330f69d8f5552db7c7ce1"]
];

const dictionaries = [
  ["corpora/cmudict", "d07cca47fd72ad32ea9d8ad1219f85301eeaf4568f8b6b73747506a71fb5afd6"],
  ["taggers/averaged_perceptron_tagger", "e1f13cf2532daadfd6f3bc481a49859f0b8ea6432ccdcd83e6a49a5f19008de9"],
  ["taggers/averaged_perceptron_tagger_eng", "6025f530624335c67d6547d44757b357b4e79bae030a0383e9887a92c1718f0b"]
];

type Progress = (message: Label, percent: number) => void;

async function bootstrap(stage: string, signal: AbortSignal, progress: Progress) {
  const temp = join(stage, "temp");
  const uv = join(temp, windows ? "uv.exe" : "uv");
  const uvArchive = join(temp, platform.uv);
  const cpython = "cpython-3.13.11%2B20260127-" + platform.python + "-install_only_stripped.tar.gz";
  const pythonArchive = join(temp, "python.tar.gz");

  progress({ key: "downloadFrom", value: "GitHub · uv" }, 2);
  await download("https://github.com/astral-sh/uv/releases/download/0.9.28/" + platform.uv,
    uvArchive, platform.uvHash, stage, signal);
  if (windows) await extract(stage, uvArchive, temp, signal, "uv.exe");
  else {
    await extract(stage, uvArchive, temp, signal, "--strip-components=1", "uv-aarch64-apple-darwin/uv");
    await chmod(uv, 0o755);
  }
  progress({ key: "downloadFrom", value: "GitHub · Python 3.13" }, 6);
  await download("https://github.com/astral-sh/python-build-standalone/releases/download/20260127/" + cpython,
    pythonArchive, platform.pythonHash, stage, signal);
  progress("extractingTools", 10);
  for (const name of ["runtime", "cutter"]) {
    const folder = join(stage, name);
    await mkdir(folder);
    await extract(stage, pythonArchive, folder, signal, "--strip-components=1");
  }
  return uv;
}

async function installExtensions(stage: string, uv: string, helper: string, signal: AbortSignal, progress: Progress) {
  const { python } = runtimePaths(stage);
  const temp = join(stage, "temp");
  const archives = [];
  for (const [name, hash] of platform.extensions) {
    const path = join(temp, basename(name) + ".conda");
    await download("https://conda.anaconda.org/conda-forge/" + name + ".conda", path, hash, stage, signal);
    archives.push(path);
  }
  await run(uv, ["pip", "install", "--python", python, "--only-binary=:all:", "zstandard==0.25.0"],
    stage, signal, { key: "error", value: "zstandard" });
  await run(python, ["-I", "-B", helper, "extensions", ...archives], stage, signal, "extractFailed");
  progress({ key: "downloadFrom", value: "GitHub · llama-cpp-python" }, 34);
  const wheel = "llama_cpp_python-0.3.38-py3-none-" + platform.llama + ".whl";
  await download("https://github.com/abetlen/llama-cpp-python/releases/download/v0.3.38/" + wheel,
    join(temp, wheel), platform.llamaHash, stage, signal);
  if (windows) {
    progress({ key: "downloadFrom", value: "GitHub · llama.cpp (Windows x64)" }, 36);
    const archive = join(temp, "llama.zip");
    await download("https://github.com/ggml-org/llama.cpp/releases/download/b12651/llama-b12651-bin-win-cpu-x64.zip",
      archive, "b2d794fa7587aba29f654d717ff9b73e31caeabf50a7766692903008bbe0855d", stage, signal);
    await extract(stage, archive, join(stage, "runtime"), signal, "llama.dll", "mtmd.dll",
      "ggml.dll", "ggml-base.dll", "ggml-cpu-*.dll", "libomp.dll", "LICENSE-LLVM-OpenMP");
  }
  return join(temp, wheel);
}

async function prepareModels(stage: string, signal: AbortSignal, progress: Progress) {
  const { python, env } = runtimePaths(stage);
  progress({ key: "downloadFrom", value: "NLTK" }, 60);
  for (const [name, hash] of dictionaries) {
    const directory = join(env.NLTK_DATA, name.split("/")[0]);
    const file = join(env.NLTK_DATA, name + ".zip");
    await mkdir(directory, { recursive: true });
    await download("https://raw.githubusercontent.com/nltk/nltk_data/gh-pages/packages/" + name + ".zip",
      file, hash, stage, signal);
    await extract(stage, file, directory, signal);
  }
  const cert = join(stage, "runtime", windows ? "Lib" : "lib/python3.13", "site-packages/certifi/cacert.pem");
  const runPreparation = () => run(python, ["-I", "-B", "-X", "utf8", "-m", "tts_core", "--prepare"],
    stage, signal, { key: "error", value: "VoXtream3 · --prepare" },
    { ...setupEnv(stage), SSL_CERT_FILE: cert, DISABLE_SAFETENSORS_CONVERSION: "true" });
  progress({ key: "downloadFrom", value: "Hugging Face · VoXtream3" }, 65);
  try {
    await runPreparation();
  } catch {
    signal.throwIfAborted();
    progress({ key: "downloadFrom", value: "Hugging Face · VoXtream3 (2/2)" }, 65);
    await runPreparation();
  }
}

export async function provision(stage: string, signal: AbortSignal, progress: Progress): Promise<void> {
  const { python, cutter } = runtimePaths(stage);
  const temp = join(stage, "temp");
  const helper = join(temp, "prepare_environment.py");
  for (const name of ["bin", "temp", "logs", "models", "cache"]) await mkdir(join(stage, name));
  await writeFile(helper, prepare, { flag: "wx" });
  for (const [name, revision] of sources) {
    progress({ key: "downloadFrom", value: "GitHub · " + name }, 1);
    await fetchFile("https://codeload.github.com/Mister-Iskan/" + name + "/zip/" + revision,
      join(temp, name + ".zip"), stage, signal, 4 * 1024 ** 2);
  }
  const uv = await bootstrap(stage, signal, progress);
  for (const [name, , hash] of sources) {
    await run(python, ["-I", "-B", helper, "source", join(temp, name + ".zip"), join(temp, name), hash],
      stage, signal, "checksumFailed");
  }
  await prepareNativeTools(stage, uv, python, signal, progress);
  progress({ key: "downloadFrom", value: "conda-forge" }, 32);
  const llama = await installExtensions(stage, uv, helper, signal, progress);
  const core = join("temp", "voxtream_tts_core");
  const constraints = join(core, "constraints", platform.target + "-py313.txt");
  progress({ key: "downloadFrom", value: "PyPI · voxtream_tts_core" }, 38);
  await run(uv, ["pip", "install", "--python", python, "-c", constraints, llama, core],
    stage, signal, { key: "error", value: "uv · voxtream_tts_core" });
  if (windows) {
    progress("checkingTools", 52);
    await run(python, ["-I", "-B", helper, "llama"], stage, signal, { key: "startupFailed", value: "llama.cpp (CPU)" });
  }
  progress({ key: "downloadFrom", value: "PyPI · yt_cut" }, 55);
  const cut = join(temp, "yt_cut");
  await run(uv, ["pip", "install", "--python", cutter.python, "-r", join(cut, "requirements.txt")],
    stage, signal, { key: "error", value: "uv · yt_cut" });
  await run(cutter.python, ["-E", "-s", "-B", "-X", "utf8", join(cut, "build_release.py")], stage, signal, "launchFailed");
  await rename(join(cut, "dist/youtube-audio-cutter.pyz"), cutter.archive);
  await rm(join(temp, "uv-cache"), { recursive: true, force: true });
  await prepareModels(stage, signal, progress);
  progress("checkingFiles", 90);
  await run(python, ["-I", "-B", helper, "manifest"], stage, signal, "checkPackage");
}
