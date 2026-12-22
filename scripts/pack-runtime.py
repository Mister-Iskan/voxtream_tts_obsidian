"""Package native tools and two prepared, trusted Python environments."""
import gzip
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
from importlib.metadata import Distribution
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INPUT = ROOT / "release"
OUTPUT = ROOT / "dist"
CORE = ROOT.parent / "voxtream_tts_core"
CUTTER = ROOT.parent / "yt_cut"
WINDOWS = platform.system() == "Windows"
TARGET = "win32-x64" if WINDOWS else "darwin-arm64"
PYTHON = INPUT / "standalone/cpython-3.13.11-windows-x86_64-none"
MAC_PYTHON = INPUT / "uv-mirror/20260127/cpython-3.13.11+20260127-aarch64-apple-darwin-install_only_stripped.tar.gz"
MAC_PYTHON_SHA256 = "718a87bf84d81cb81355488ca37be1f66c2252304be2090721016948de96e7ca"
SITE = Path("Lib/site-packages" if WINDOWS else "lib/python3.13/site-packages")
VERSION = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))["version"]
CUTTER_ARCHIVE = CUTTER / "dist/youtube-audio-cutter.pyz"
CUTTER_ENV = Path(os.environ.get(
    "CUTTER_ENV", CUTTER / ".venv" if WINDOWS else Path.home() / "Library/Application Support/youtube-audio-cutter/runtime/.venv"
))


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def copy_tree(source: Path, target: Path, *exclude: str) -> None:
    ignore = shutil.ignore_patterns("__pycache__", "*.pyc", ".DS_Store", "direct_url.json", "*.log", *exclude)
    shutil.copytree(source, target, ignore=ignore, dirs_exist_ok=True, symlinks=True)


def copy_windows_binaries(source: Path, folder: Path, *required: str) -> None:
    folder.mkdir()
    files = {source / name for name in required} | set(source.glob("*.dll"))
    for binary in sorted(files):
        if not binary.is_file() or binary.is_symlink():
            raise ValueError(f"Missing or redirected Windows binary: {binary.name}")
        shutil.copy2(binary, folder / binary.name)


def bundle_windows_tools(folder: Path) -> None:
    source = INPUT / "windows-tools"
    copy_windows_binaries(source, folder, "ffmpeg.exe", "ffprobe.exe", "espeak-ng.exe", "node.exe", "libespeak-ng.dll")
    copy_tree(source / "espeak-ng-data", folder / "espeak-ng-data")


def bundle_macos_tools(folder: Path) -> None:
    folder.mkdir()
    pending = {name: Path(shutil.which(name) or name).resolve(strict=True)
               for name in ("ffmpeg", "ffprobe", "espeak-ng", "node")}
    copied = {}
    while pending:
        name, source = pending.popitem()
        if name in copied:
            if copied[name] != source:
                raise ValueError(f"Conflicting libraries: {name}")
            continue
        copied[name] = source
        target = folder / name
        shutil.copyfile(source, target)
        target.chmod(0o755)
        lines = subprocess.check_output(["otool", "-arch", "arm64", "-L", source], text=True).splitlines()
        edits = []
        for line in lines[1:]:
            path = line.strip().split(" (compatibility")[0]
            if path.startswith(("/usr/lib/", "/System/", "@")):
                continue
            dependency = Path(path).resolve(strict=True)
            if dependency == source:
                edits.extend(["-id", f"@loader_path/{name}"])
            else:
                pending[Path(path).name] = dependency
                edits.extend(["-change", path, f"@loader_path/{Path(path).name}"])
        if edits:
            subprocess.run(["install_name_tool", *edits, target], check=True, capture_output=True)
            subprocess.run(["codesign", "-fs", "-", target], check=True, capture_output=True)
    copy_tree(copied["espeak-ng"].parents[1] / "share/espeak-ng-data", folder / "espeak-ng-data")


def bundle_snapshots(target: Path, assets: Path) -> None:
    hub = (CORE / ".runtime/huggingface/hub").resolve(strict=True)
    specs = json.loads(assets.read_text(encoding="utf-8"))
    hebrew = hub / "models--renikud--renikud/refs/main"
    revision = hebrew.read_text(encoding="utf-8").strip()
    if len(revision) != 40 or any(char not in "0123456789abcdef" for char in revision):
        raise ValueError("Invalid Renikud revision")
    specs["renikud/renikud"] = {"revision": revision, "files": {"model.onnx": None}}
    specs["pythainlp/thaig2p-v2.0"] = {
        "revision": "208e1806a07c7294d109cf9f1206f276285c6808",
        "files": dict.fromkeys(("pytorch_model.bin", "config.json", "source.spm", "target.spm", "vocab.json",
                                "tokenizer_config.json", "special_tokens_map.json")),
    }
    for repo, spec in specs.items():
        snapshot = Path("models--" + repo.replace("/", "--")) / "snapshots" / spec["revision"]
        for name, checksum in spec["files"].items():
            source = (hub / snapshot / name).resolve(strict=True)
            if not source.is_relative_to(hub) or not source.is_file() or not source.stat().st_size:
                raise ValueError(f"Invalid model: {repo}/{name}")
            destination = target / snapshot / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, destination)
            if checksum and digest(destination) != checksum:
                raise ValueError(f"Invalid model: {repo}/{name}")
    reference = target / hebrew.relative_to(hub)
    reference.parent.mkdir(parents=True, exist_ok=True)
    reference.write_text(revision, encoding="utf-8")


def check_language_resources(folder: Path) -> None:
    site = folder / "runtime" / SITE
    models = folder / "models"
    arabic = site / "catt_tashkeel/onnx_models/eo_model"
    packages = ("renikud_onnx", "pythainlp", "catt_tashkeel", "ruaccent", "pyopenjtalk", "jieba",
                "pypinyin", "ToJyutping", "pycantonese", "epitran", "espeakng_loader", "g2p_en")
    required = [site / name / "__init__.py" for name in packages]
    required.extend([
        arabic / "encoder.onnx", arabic / "decoder.onnx",
        models / "pythainlp-data/thaig2p-0.1.tar", models / "pythainlp-data/db.json",
        site / "pyopenjtalk/dictionary/sys.dic", site / "epitran/data/map/mlt-Latn.csv",
        site / "epitran/data/map/mon-Cyrl-bab.csv",
    ])
    for path in required:
        if not path.is_file() or not path.stat().st_size:
            raise ValueError(f"Missing language resource: {path.relative_to(folder)}")


def bundle_python(runtime: Path, environment: Path, interpreter: Path) -> None:
    if WINDOWS:
        copy_windows_binaries(interpreter, runtime, "python.exe", "python313.dll")
        for license_file in interpreter.glob("LICENSE*"):
            if license_file.is_file():
                shutil.copy2(license_file, runtime / license_file.name)
        copy_tree(interpreter / "DLLs", runtime / "DLLs")
        copy_tree(interpreter / "Lib", runtime / "Lib", "site-packages")
    else:
        (runtime / "bin").mkdir(parents=True)
        shutil.copy2(interpreter / "bin/python3.13", runtime / "bin/python3.13")
        copy_tree(interpreter / "lib", runtime / "lib", "pkgconfig", "site-packages")
    copy_tree(environment / SITE, runtime / SITE, "pip", "pip-*.dist-info", "libllama-common*.dylib")


def install_release_wheels(site: Path, scratch: Path) -> None:
    wheels = scratch / "wheels"
    packages = [f"voxtream3-tts-core=={VERSION}"]
    if not WINDOWS:
        packages.extend(["llama-cpp-python", "editdistance", "MarkupSafe"])
    platform = "windows-x64" if WINDOWS else "macos-arm64"
    subprocess.run([
        ROOT / ".venv" / ("Scripts/python.exe" if WINDOWS else "bin/python"), "-I", "-m", "pip",
        "--isolated", "install", "--no-index", "--no-deps", "--no-cache-dir", "--no-compile",
        "--disable-pip-version-check", "--only-binary=:all:", "--target", wheels,
        "--find-links", CORE / "dist", "--find-links", INPUT / "clean-wheels",
        "-c", CORE / f"constraints/{platform}-py313.txt", *packages,
    ], check=True, stdout=subprocess.DEVNULL)
    for package in wheels.iterdir():
        if not package.is_dir() or package.name == ("Scripts" if WINDOWS else "bin"):
            continue
        destination = site / package.name
        if destination.exists():
            shutil.rmtree(destination)
        copy_tree(package, destination, "pkgconfig", "libllama-common*.dylib")


def build(folder: Path) -> None:
    core = next(Distribution.discover(name="voxtream3-tts-core", path=[str(ROOT / ".venv" / SITE)]))
    interpreter = CUTTER_ENV / ("Scripts/python.exe" if WINDOWS else "bin/python")
    cutter = subprocess.check_output([interpreter, "-I", CUTTER_ARCHIVE, "--version"], text=True).strip()
    if core.version != VERSION or cutter != f"youtube-audio-cutter {VERSION}":
        raise ValueError(f"Expected both tts_core and youtube-audio-cutter to match plugin version {VERSION}")
    with tempfile.TemporaryDirectory(dir=OUTPUT) as temporary:
        scratch = Path(temporary)
        interpreter = PYTHON
        if not WINDOWS:
            if not MAC_PYTHON.is_file() or digest(MAC_PYTHON) != MAC_PYTHON_SHA256:
                raise ValueError(f"Missing or invalid CPython archive: {MAC_PYTHON.relative_to(ROOT)}")
            with tarfile.open(MAC_PYTHON) as archive:
                archive.extractall(scratch, filter="data")
            interpreter = scratch / "python"
        for name, environment in (("runtime", ROOT / ".venv"), ("cutter", CUTTER_ENV)):
            bundle_python(folder / name, environment, interpreter)
        install_release_wheels(folder / "runtime" / SITE, scratch)
    installed = folder / "runtime" / SITE / "tts_core"
    for source in (CORE / "tts_core").rglob("*"):
        if source.suffix in {".py", ".json"} and digest(source) != digest(installed / source.relative_to(CORE / "tts_core")):
            raise ValueError(f"Reinstall tts_core before packaging: {source.name}")
    shutil.copyfile(CUTTER_ARCHIVE, folder / "cutter/cut.pyz")
    if WINDOWS:
        bundle_windows_tools(folder / "bin")
    else:
        bundle_macos_tools(folder / "bin")
    for name in ("nltk_data", "pythainlp-data"):
        copy_tree(CORE / ".runtime" / name, folder / "models" / name)
    for name in ("voxtream", "redimnet2-onnx"):
        copy_tree(CORE / ".runtime/cache" / name, folder / "cache" / name)
    check_language_resources(folder)
    bundle_snapshots(folder / "models/huggingface/hub", installed / "synthesis/assets.json")


def archive_filter(info: tarfile.TarInfo) -> tarfile.TarInfo:
    if not (info.isfile() or info.isdir()):
        raise ValueError(f"Unsupported archive entry: {info.name}")
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    info.mtime = 0
    info.pax_headers = {}
    info.mode = 0o755 if info.isdir() or info.mode & 0o111 else 0o644
    return info


def package(folder: Path) -> None:
    with tempfile.TemporaryDirectory(dir=OUTPUT) as temporary:
        staging = Path(temporary)
        prepare_archives(folder, staging)
        names = [f"voxtream3-{part}-{TARGET}.tar.gz" for part in ("runtime", "models")]
        names.append("runtime-win32-x64.json" if WINDOWS else "runtime.json")
        backups = {}
        installed = []
        try:
            for name in names:
                destination = OUTPUT / name
                if destination.exists():
                    backup = staging / (name + ".backup")
                    destination.replace(backup)
                    backups[destination] = backup
                (staging / name).replace(destination)
                installed.append(destination)
        except OSError:
            for destination in installed:
                destination.unlink()
            for destination, backup in backups.items():
                backup.replace(destination)
            raise


def private_markers() -> tuple[bytes, ...]:
    home = Path.home()
    paths = {str(home), home.as_posix(), str(ROOT)}
    if len(home.name) >= 6 and home.name.lower() not in {"runner", "ubuntu", "builder", "administrator"}:
        paths.add(home.name)
    temporary = Path(tempfile.gettempdir())
    if "folders" in temporary.parts:
        paths.add(str(temporary.parent))
    return tuple(value.encode(encoding) for value in paths for encoding in ("utf-8", "utf-16le"))


def release_digest(path: Path, name: str, markers: tuple[bytes, ...]) -> str:
    overlap = max(map(len, markers)) - 1
    previous = b""
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        while block := stream.read(1024 * 1024):
            window = previous + block
            if any(marker in window for marker in markers):
                raise ValueError(f"Personal build path in {name}")
            checksum.update(block)
            previous = block[-overlap:]
    return checksum.hexdigest()


def prepare_archives(folder: Path, staging: Path) -> None:
    checks = folder / "checksums.json"
    hashes = {}
    size = 0
    markers = private_markers()
    for path in sorted(folder.rglob("*")):
        name = path.relative_to(folder).as_posix()
        if (path.is_symlink() or path.is_junction() or any(marker in name.encode() for marker in markers)
                or path.name in {"token", "stored_tokens", ".env", "data.json"}):
            raise ValueError("Unexpected file in runtime staging")
        if path.is_file():
            hashes[name] = release_digest(path, name, markers)
            size += path.stat().st_size
    checks.write_text(json.dumps(hashes, separators=(",", ":")))
    archives = []
    for part, entries in (("runtime", ["runtime", "cutter", "bin", "checksums.json"]), ("models", ["models", "cache"])):
        archive = staging / f"voxtream3-{part}-{TARGET}.tar.gz"
        print(f"Packing {archive.name}", flush=True)
        with archive.open("wb") as stream:
            with gzip.GzipFile(filename="", mode="wb", fileobj=stream, compresslevel=1, mtime=0) as compressed:
                with tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as bundle:
                    bundle.dereference = True
                    for entry in entries:
                        bundle.add(folder / entry, arcname=entry, filter=archive_filter)
        archives.append(dict(name=archive.name, bytes=archive.stat().st_size, sha256=digest(archive)))
    manifest = dict(platform=TARGET, version=VERSION, bytes=size, checks=digest(checks), archives=archives)
    metadata = "runtime-win32-x64.json" if WINDOWS else "runtime.json"
    (staging / metadata).write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Ready: {len(hashes)} files, {size:,} bytes")


if __name__ == "__main__":
    if (platform.system(), platform.machine().lower()) not in {
        ("Darwin", "arm64"), ("Windows", "amd64"), ("Windows", "x86_64")
    } or sys.maxsize <= 2**32 or sys.version_info[:2] != (3, 13):
        raise SystemExit("Build with native Python 3.13 on macOS arm64 or Windows x64")
    OUTPUT.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=OUTPUT) as staging:
        build(Path(staging))
        package(Path(staging))
