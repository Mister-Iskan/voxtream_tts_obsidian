import hashlib
import json
import shutil
import sys
import tarfile
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile


def unpack_source(archive: Path, destination: Path, expected: str) -> None:
    with ZipFile(archive) as source:
        entries = [item for item in source.infolist() if not item.is_dir()]
        if sum(item.file_size for item in entries) > 8 * 1024**2:
            raise ValueError("Source archive too large")
        files = {}
        for item in entries:
            _, separator, name = item.filename.partition("/")
            if not separator or "\\" in name or ":" in name or {"", ".", ".."}.intersection(name.split("/")):
                raise ValueError("Invalid source path")
            if name in files:
                raise ValueError("Duplicate source file")
            files[name] = source.read(item)
    manifest = "".join(f"{hashlib.sha256(files[name]).hexdigest()}  {name}\n" for name in sorted(files))
    if hashlib.sha256(manifest.encode()).hexdigest() != expected:
        raise ValueError("Source checksum mismatch")
    for name, content in files.items():
        path = destination / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as output:
            output.write(content)


def unpack_windows_runtime(members: tarfile.TarFile) -> None:
    required = {"msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll"}
    for member in members:
        if member.name not in required or not member.isfile():
            continue
        if not 0 < member.size <= 4 * 1024**2:
            raise ValueError("Invalid Visual C++ library")
        with members.extractfile(member) as source:
            data = source.read()
        for directory in (Path(sys.prefix), Path("bin")):
            target = directory / member.name
            if not target.is_file():
                with target.open("xb") as output:
                    output.write(data)
        required.remove(member.name)
    if required:
        raise ValueError("Incomplete Visual C++ runtime")


def unpack_extensions(archives: list[str]) -> None:
    import zstandard

    prefix = "Lib/site-packages/" if sys.platform == "win32" else "lib/python3.13/site-packages/"
    for name in archives:
        with ZipFile(name) as archive:
            payload, = [entry for entry in archive.namelist() if entry.startswith("pkg-") and entry.endswith(".tar.zst")]
            with archive.open(payload) as data, zstandard.ZstdDecompressor().stream_reader(data) as stream:
                with tarfile.open(fileobj=stream, mode="r|") as members:
                    if sys.platform == "win32" and Path(name).name.startswith("vc14_runtime-"):
                        unpack_windows_runtime(members)
                        continue
                    for member in members:
                        if not member.isfile() or not member.name.startswith(prefix):
                            continue
                        if member.name.endswith((".pyc", "/direct_url.json")):
                            continue
                        members.extract(member, sys.prefix, filter="data")


def unpack_espeak(package: Path) -> None:
    with package.open("rb") as source:
        if source.read(8) != b"!<arch>\n":
            raise ValueError("Invalid eSpeak NG package")
        while header := source.read(60):
            size = int(header[48:58])
            if header.startswith(b"data.tar.xz "):
                with tarfile.open(fileobj=BytesIO(source.read(size)), mode="r:xz") as archive:
                    executable = archive.getmember("./usr/bin/espeak-ng")
                    if not executable.isfile() or executable.size > 2 * 1024**2:
                        raise ValueError("Invalid eSpeak NG executable")
                    with archive.extractfile(executable) as binary, Path("bin/espeak-ng").open("xb") as output:
                        shutil.copyfileobj(binary, output)
                return
            source.seek(size + size % 2, 1)
    raise ValueError("Missing eSpeak NG executable")


def check_llama_cpu() -> None:
    import llama_cpp

    llama_cpp.llama_backend_init()
    try:
        if b"CPU" not in llama_cpp.llama_print_system_info():
            raise RuntimeError("llama.cpp did not load a CPU backend")
    finally:
        llama_cpp.llama_backend_free()


def unpack_catt() -> None:
    with ZipFile("temp/catt.zip") as archive:
        for name in ("encoder.onnx", "decoder.onnx"):
            if archive.getinfo(name).file_size > 100 * 1024**2:
                raise ValueError("CATT model too large")
            with archive.open(name) as source, (Path("temp") / name).open("xb") as output:
                shutil.copyfileobj(source, output)


def check_speech(language: str) -> None:
    from threading import Event

    from tts_core import const
    from tts_core.synthesis.voxtream_bootstrap import create_voxtream_wrapper

    sample = const.LANGUAGES[language]["sample"]
    engine = create_voxtream_wrapper(language=language, download=False)
    if not sum(map(len, engine.iter_pcm(sample, language, "male", Event()))):
        raise RuntimeError("VoXtream3 produced no audio")


def record_files(directory: Path) -> None:
    directory = directory.resolve(strict=True)
    hashes = {}
    size = 0
    for folder in ("runtime", "cutter", "bin", "models", "cache/redimnet2-onnx", "cache/voxtream"):
        for path in (directory / folder).rglob("*"):
            if path.is_symlink():
                if not path.resolve(strict=True).is_relative_to(directory):
                    raise ValueError("External link in managed environment")
                continue
            if not path.is_file() or path.suffix in {".pyc", ".lock"}:
                continue
            with path.open("rb") as source:
                hashes[path.relative_to(directory).as_posix()] = hashlib.file_digest(source, "sha256").hexdigest()
            size += path.stat().st_size
    (directory / "checksums.json").write_text(json.dumps(hashes, separators=(",", ":")), encoding="utf-8")
    (directory / "temp/bytes").write_text(str(size), encoding="ascii")


if __name__ == "__main__":
    match sys.argv[1:]:
        case ["source", archive, destination, expected]:
            unpack_source(Path(archive), Path(destination), expected)
        case ["extensions", *archives]:
            unpack_extensions(archives)
        case ["espeak", package]:
            unpack_espeak(Path(package))
        case ["llama"]:
            check_llama_cpu()
        case ["catt"]:
            unpack_catt()
        case ["speech", language]:
            check_speech(language)
        case ["manifest"]:
            record_files(Path.cwd())
        case _:
            raise ValueError("Unknown preparation step")
