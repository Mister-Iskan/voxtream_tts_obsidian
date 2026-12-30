import { chmod, link, mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import { basename, join } from "path";
import { runtimePaths } from "./device";
import { download, extract, fetchFile, run } from "./install-process";
import type { LanguageCode } from "./languages";
import type { Label } from "./messages";
import { prepareWeights } from "./model-files";
import { prepareNativeTools } from "./native-tools";
import { target } from "./platform";
import prepare from "./prepare_environment.py";

const windows = process.platform === "win32";
export const supported = target !== null;
export const requiredGB = 10;

const linux = process.platform === "linux";
const platform = linux ? linuxTools(process.arch === "arm64") : windows ? {
  uv: "uv-x86_64-pc-windows-msvc.zip",
  uvHash: "9cb567fcd92f31431220ce620787043b946c30b9bb46ca213780e5ef471453be",
  python: "x86_64-pc-windows-msvc",
  pythonHash: "da73138f249d9eb38acf7b43225c40a8cd5ee2218474bbcf567e274626005f37",
  llama: "win_amd64",
  llamaHash: "8c6a06b7128cd9dff06e9c3d918e6a7a7f95b39554a1bec12e84537df9a4bdf4",
  extensions: [
    ["win-64/vc14_runtime-14.44.35211-hb23f87c_46", "b30991eb5d5142bb97f062f9d56b737f4b0d024b0623c5ae117ca985943ba0ef"],
    ["win-64/editdistance-0.8.1-py313hfe59770_0", "edbef2a4c215c95226259841f70b2165450f3fa24d5a9089db6b33e17dc7a2a6"],
    ["win-64/markupsafe-2.1.5-py313ha7868ed_1", "14c83120be6189bf934179f4e78e58791c5a6f6e24beaab4eed76d30ad81297f"]
  ]
} : {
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

function linuxTools(arm: boolean) {
  const cpu = arm ? "aarch64" : "x86_64";
  const python = cpu + "-unknown-linux-gnu";
  return {
    uv: "uv-" + python + ".tar.gz",
    uvHash: arm ? "382c342735ff29f8ba4574d88e39bca798bcbac50bff6742710ca9cd8143e7d2"
      : "66ad1822dd9cf96694b95c24f25bc05cff417a65351464da01682a91796d1f2b",
    python,
    pythonHash: arm ? "f0f53642d65155007cbfa8601722f9bc189a5c8633f54fb78fcfef8bc817545f"
      : "ec6aef3fec3183593445c2a57378d7f140e3a1fe637e7fec1dbfba10c5076549",
    llama: "manylinux2014_" + cpu + ".manylinux_2_17_" + cpu,
    llamaHash: arm ? "ba02704e16b02e2f6f85b0c9b01f6efcb86b8427385f825788493d949a80778a"
      : "9a27213ff2b65614f3a25d87cf1721829588ed475650e84ded16a8dedb033426",
    extensions: arm ? [
      ["linux-aarch64/editdistance-0.8.1-py313he352c24_0", "df4128d824b3d1eed54105966fd88121eb724a1651e8df28691822ea9ddb555b"],
      ["linux-aarch64/markupsafe-2.1.5-py313h6a51379_1", "e3560631c85d1f92d2ebe914efe0c2990c5d62491c2ccfa596cba654f5a3d4cf"]
    ] : [
      ["linux-64/editdistance-0.8.1-py313h7033f15_0", "2fde67d9457c043776880b0b5da2c929f38bf50756485bbc9c3a8b373b869843"],
      ["linux-64/markupsafe-2.1.5-py313h536fd9c_1", "3b35bdffec10a421aecc3393b5ce74da717a96953848a775effc16c502cf74c5"]
    ]
  };
}

export function linuxCpuWheels() {
  const arm = target === "linux-arm64";
  const base = "https://download.pytorch.org/whl/cpu/";
  const suffix = "-cp313-cp313-manylinux_2_28_" + (arm ? "aarch64" : "x86_64") + ".whl#sha256=";
  return [
    base + "torch-2.8.0%2Bcpu" + suffix + (arm ? "a5064b5e23772c8d164068cc7c12e01a75faf7b948ecd95a0d4007d7487e5f25"
      : "8f81dedb4c6076ec325acc3b47525f9c550e5284a18eae1d9061c543f7b6e7de"),
    base + "torchaudio-2.8.0" + (arm ? "" : "%2Bcpu") + suffix + (arm ? "09535a9b727c0793cd07c1ace99f3f353626281bcc3e30c2f2314e3ebc9d3f96"
      : "e1b1f530e8b71b1d079e23db45a0e621709061710ef8540aae8280aa039554ee")
  ];
}

export async function coreConstraints(stage: string) {
  const directory = join("temp", "voxtream_tts_core", "constraints");
  const file = join(directory, windows ? "windows-x64-py313.txt" : "macos-arm64-py313.txt");
  if (target !== "linux-arm64") return file;
  const linuxFile = join(directory, "linux-arm64-py313.txt");
  const pins = await readFile(join(stage, file), "utf8");
  await writeFile(join(stage, linuxFile), pins.replace(/^sphn==0\.2\.1$/m, "sphn==0.2.2"), { flag: "wx" });
  return linuxFile;
}

const sources = [
  ["voxtream_tts_core", "d41bc7d32b499ddba441605ed081830510fdd796", "36211c7b0a2fbf47185cd8014a4b376232bf26626f18bd0582baa8b883ccb084"],
  ["yt_cut", "e9e0de1aaedc965e8165a051643292d1a8a9e5f0", "6c6c9876c03822098ecb615148c42360c815c620907330f69d8f5552db7c7ce1"]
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
    await extract(stage, uvArchive, temp, signal, "--strip-components=1", "uv-" + platform.python + "/uv");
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
    const cpuVariants = ["x64", "sse42", "sandybridge", "ivybridge", "piledriver", "haswell"];
    await extract(stage, archive, join(stage, "runtime"), signal, "llama.dll", "mtmd.dll",
      "ggml.dll", "ggml-base.dll", ...cpuVariants.map(cpu => `ggml-cpu-${cpu}.dll`),
      "libomp.dll", "LICENSE-LLVM-OpenMP");
  }
  return join(temp, wheel);
}

async function prepareModels(stage: string, signal: AbortSignal, progress: Progress, language: LanguageCode) {
  const { python, env } = runtimePaths(stage);
  await prepareWeights(stage, signal, progress);
  progress("warming", 88);
  await run(python, ["-I", "-X", "utf8", join(stage, "temp/prepare_environment.py"), "speech", language],
    stage, signal, { key: "error", value: "VoXtream3 · " + language }, env);
}

export async function provision(stage: string, signal: AbortSignal, progress: Progress, language: LanguageCode): Promise<void> {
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
  const constraints = await coreConstraints(stage);
  progress({ key: "downloadFrom", value: "PyPI · voxtream_tts_core" }, 38);
  await run(uv, ["pip", "install", "--python", python, "-c", constraints,
    ...(linux ? ["--only-binary=sphn", ...linuxCpuWheels()] : []), llama, core],
    stage, signal, { key: "error", value: "uv · voxtream_tts_core" });
  if (target === "linux-arm64") {
    const torchLibs = join(stage, "runtime/lib/python3.13/site-packages/torch.libs");
    await link(join(torchLibs, "libgomp-947d5fa1.so.1.0.0"), join(stage, "bin/libgomp.so.1"));
  }
  if (windows || linux) {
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
  await prepareModels(stage, signal, progress, language);
  progress("checkingFiles", 90);
  await run(python, ["-I", "-B", helper, "manifest"], stage, signal, "checkPackage");
}
