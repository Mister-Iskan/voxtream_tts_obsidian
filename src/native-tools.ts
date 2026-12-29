import { chmod, copyFile, cp, mkdir, rm } from "fs/promises";
import { basename, join } from "path";
import { download, extract, run } from "./install-process";
import { Label, UiError } from "./messages";
import { target } from "./platform";

const wheels = {
  "linux-x64": [
    ["https://files.pythonhosted.org/packages/58/57/92f6dfa40647702a9fa6d32393ce4595d0fc03c1daa9b245df66cc60e959/nodejs_wheel_binaries-24.13.1-py2.py3-none-manylinux_2_28_x86_64.whl", "978328e3ad522571eb163b042dfbd7518187a13968fe372738f90fdfe8a46afc"],
    ["https://files.pythonhosted.org/packages/de/1e/25ec5ab07528c0fbb215a61800a38eca05c8a99445515a02d7fa5debcb32/espeakng_loader-0.2.4-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl", "08721baf27d13d461f6be6eed9a65277e70d68234ff484fd8b9897b222cdcb6d"]
  ],
  "linux-arm64": [
    ["https://files.pythonhosted.org/packages/14/be/8e8a2bd50953c4c5b7e0fca07368d287917b84054dc3c93dd26a2940f0f9/nodejs_wheel_binaries-24.13.1-py2.py3-none-manylinux_2_28_aarch64.whl", "f795e9238438c4225f76fbd01e2b8e1a322116bbd0dc15a7dbd585a3ad97961e"],
    ["https://files.pythonhosted.org/packages/d9/ad/1b768d8daffc2996e07bbcb6f534d8de3202cd75fce1f1c45eced1ce6465/espeakng_loader-0.2.4-py3-none-manylinux_2_28_aarch64.whl", "d1e798141b46a050cdb75fcf3c17db969bb2c40394f3f4a48910655d547508b9"]
  ],
  darwin: [
    ["https://files.pythonhosted.org/packages/aa/04/1ffe1838306654fcb50bcf46172567d50c8e27a76f4b9e55a1971fab5c4f/nodejs_wheel_binaries-24.13.1-py2.py3-none-macosx_13_0_arm64.whl", "360ac9382c651de294c23c4933a02358c4e11331294983f3cf50ca1ac32666b1"],
    ["https://files.pythonhosted.org/packages/a8/26/258c0cd43b9bc1043301c5f61767d6a6c3b679df82790c9cb43a3277b865/espeakng_loader-0.2.4-py3-none-macosx_11_0_arm64.whl", "d27cdca31112226e7299d8562e889d3e38a1e48055c9ee381b45d669072ee59f"]
  ],
  win32: [
    ["https://files.pythonhosted.org/packages/cc/c0/22001d2c96d8200834af7d1de5e72daa3266c7270330275104c3d9ddd143/nodejs_wheel_binaries-24.13.1-py2.py3-none-win_amd64.whl", "d4c969ea0bcb8c8b20bc6a7b4ad2796146d820278f17d4dc20229b088c833e22"],
    ["https://files.pythonhosted.org/packages/9d/ed/a3d872fbad4f3a3f3db0e8c31768ab14e77cd77306de16b8b20b1e1df7ea/espeakng_loader-0.2.4-py3-none-win_amd64.whl", "41f1e08ac9deda2efd1ea9de0b81dab9f5ae3c4b24284f76533d0a7b1dd7abd7"]
  ]
};

const archives = {
  "linux-x64": [
    ["https://registry.npmjs.org/@ffmpeg-installer/linux-x64/-/linux-x64-4.1.0.tgz", "Y5BWhGLU/WpQjOArNIgXD3z5mxxdV8c41C+U15nsE5yF8tVcdCGet5zPs5Zy3Ta6bU7haGpIzryutqCGQA/W8A=="],
    ["https://registry.npmjs.org/@ffprobe-installer/linux-x64/-/linux-x64-5.2.0.tgz", "D3UeqTLYPNs7pBWPLUYGehPdRVqU8eACox4OZy3pZUZatxye2YKlvBwEfaLdL1v2Z4FOAlLUhms0kY8m8kqSRA=="]
  ],
  "linux-arm64": [
    ["https://registry.npmjs.org/@ffmpeg-installer/linux-arm64/-/linux-arm64-4.1.4.tgz", "dljEqAOD0oIM6O6DxBW9US/FkvqvQwgJ2lGHOwHDDwu/pX8+V0YsDL1xqHbj1DMX/+nP9rxw7G7gcUvGspSoKg=="],
    ["https://registry.npmjs.org/@ffprobe-installer/linux-arm64/-/linux-arm64-5.2.0.tgz", "X1VvWtlLs6ScP73biVLuHD5ohKJKsMTa0vafCESOen4mOoNeLAYbxOVxDWAdFz9cpZgRiloFj5QD6nDj8E28yQ=="]
  ],
  darwin: [
    ["https://registry.npmjs.org/@ffmpeg-installer/darwin-arm64/-/darwin-arm64-4.1.5.tgz", "hYqTiP63mXz7wSQfuqfFwfLOfwwFChUedeCVKkBtl/cliaTM7/ePI9bVzfZ2c+dWu3TqCwLDRWNSJ5pqZl8otA=="],
    ["https://registry.npmjs.org/@ffprobe-installer/darwin-arm64/-/darwin-arm64-5.0.1.tgz", "vwNCNjokH8hfkbl6m95zICHwkSzhEvDC3GVBcUp5HX8+4wsX10SP3B+bGur7XUzTIZ4cQpgJmEIAx6TUwRepMg=="]
  ],
  win32: [
    ["https://registry.npmjs.org/@ffmpeg-installer/win32-x64/-/win32-x64-4.1.0.tgz", "Drt5u2vzDnIONf4ZEkKtFlbvwj6rI3kxw1Ck9fpudmtgaZIHD4ucsWB2lCZBXRxJgXR+2IMSti+4rtM4C4rXgg=="],
    ["https://registry.npmjs.org/@ffprobe-installer/win32-x64/-/win32-x64-5.1.0.tgz", "jMGYeAgkrdn4e2vvYt/qakgHRE3CPju4bn5TmdPfoAm1BlX1mY9cyMd8gf5vSzI8gH8Zq5WQAyAkmekX/8TSTg=="]
  ]
};

const cli = {
  "linux-x64": ["https://deb.debian.org/debian/pool/main/e/espeak-ng/espeak-ng_1.51+dfsg-10+deb12u2_amd64.deb", "a11396a690f85f55e6e6b2965505237ddf3dc95c51936aa61de936f1ccf8f4d0"],
  "linux-arm64": ["https://deb.debian.org/debian/pool/main/e/espeak-ng/espeak-ng_1.51+dfsg-10+deb12u2_arm64.deb", "a2d8d5677f4a0d54d76705f16abc8b4133e45001ab39a37b496812f684ef31ca"],
  darwin: ["https://raw.githubusercontent.com/joseluisbz/espeak-ng-binaries/baef3309a977625316f2d9c2b2d82333b9ead7ea/bin/espeak-ng", "31a70260cec15b7c30bf9bb7eacb2032231a95053c001478a27fece9c383003c"],
  win32: ["https://raw.githubusercontent.com/joseluisbz/espeak-ng-binaries/25e3ee2c16e11d02dbe94d28e67ea572b3a19556/bin/espeak-ng.exe", "4693867e41f444c34ae9b3249285ff0c2bd89045a6ab2aaf4ed699b41174393a"]
};

export async function prepareNativeTools(
  stage: string, uv: string, python: string, signal: AbortSignal,
  progress: (message: Label, percent: number) => void
): Promise<void> {
  const platform = target;
  if (!platform) throw new UiError("unsupported");
  const linux = process.platform === "linux";
  const temporary = join(stage, "temp", "native-tools");
  const bin = join(stage, "bin");
  const suffix = platform === "win32" ? ".exe" : "";
  await mkdir(temporary, { recursive: true });
  try {
    progress({ key: "downloadFrom", value: "PyPI · Node.js, eSpeak NG" }, 15);
    for (const [url, digest] of wheels[platform]) {
      const wheel = join(temporary, basename(url));
      await download(url, wheel, digest, stage, signal);
      await run(uv, ["pip", "install", "--python", python, "--no-index", "--no-deps",
        "--target", join(temporary, "wheels"), wheel], stage, signal, { key: "error", value: basename(wheel) });
    }
    progress({ key: "downloadFrom", value: "npm · FFmpeg, ffprobe" }, 22);
    for (const [index, [url, digest]] of archives[platform].entries()) {
      const archive = join(temporary, String(index) + ".tgz");
      const folder = join(temporary, String(index));
      await download(url, archive, "sha512-" + digest, stage, signal);
      await mkdir(folder);
      const name = (index === 0 ? "ffmpeg" : "ffprobe") + suffix;
      await extract(stage, archive, folder, signal, "package/" + name);
      await copyFile(join(folder, "package", name), join(bin, name));
    }
    const wheelRoot = join(temporary, "wheels");
    const node = platform === "win32" ? "node.exe" : "bin/node";
    await copyFile(join(wheelRoot, "nodejs_wheel", node), join(bin, "node" + suffix));
    const loader = join(wheelRoot, "espeakng_loader");
    const library = platform === "win32" ? "libespeak-ng.dll" : linux ? "libespeak-ng.so.1" : "libespeak-ng.1.dylib";
    const source = platform === "win32" ? "espeak-ng.dll" : linux ? "libespeak-ng.so.1" : "libespeak-ng.dylib";
    await copyFile(join(loader, source), join(bin, library));
    await cp(join(loader, "espeak-ng-data"), join(bin, "espeak-ng-data"), { recursive: true });
    progress({ key: "downloadFrom", value: linux ? "Debian · eSpeak NG" : "GitHub · eSpeak NG" }, 28);
    const speak = "espeak-ng" + suffix;
    const archive = linux ? join(temporary, "espeak.deb") : join(bin, speak);
    await download(cli[platform][0], archive, cli[platform][1], stage, signal);
    if (linux) {
      await run(python, ["-I", "-B", join(stage, "temp/prepare_environment.py"), "espeak", archive],
        stage, signal, "extractFailed");
    }
    if (platform !== "win32") {
      for (const name of ["node", "ffmpeg", "ffprobe", "espeak-ng"]) await chmod(join(bin, name), 0o755);
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
