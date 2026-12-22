import hashlib
import json
import runpy
import tarfile
import tempfile
import unittest
from pathlib import Path


class ReleasePrivacyTests(unittest.TestCase):
    def setUp(self):
        script = Path(__file__).resolve().parents[1] / "scripts/pack-runtime.py"
        self.pack = runpy.run_path(str(script))["package"]
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.pack.__globals__["OUTPUT"] = self.root
        self.stage = self.root / "source"
        for name in ("runtime", "cutter", "bin", "models", "cache"):
            (self.stage / name).mkdir(parents=True)
        self.tool = self.stage / "bin" / "tool"
        self.tool.write_bytes(b"fixture")
        self.tool.chmod(0o755)

    def test_archive_headers_and_hashes(self):
        self.pack(self.stage)
        manifest = json.loads(next(self.root.glob("runtime*.json")).read_text())
        for part in manifest["archives"]:
            path = self.root / part["name"]
            self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), part["sha256"])
            with tarfile.open(path) as archive:
                for entry in archive:
                    self.assertFalse(entry.uid or entry.gid or entry.uname or entry.gname)
                    self.assertFalse(entry.pax_headers)
                    self.assertEqual(entry.mtime, 0)
                if "bin/tool" in archive.getnames():
                    self.assertEqual(archive.getmember("bin/tool").mode, 0o755)
                    checks = archive.extractfile("checksums.json").read()
                    self.assertEqual(hashlib.sha256(checks).hexdigest(), manifest["checks"])
                    self.assertEqual(json.loads(checks)["bin/tool"], hashlib.sha256(b"fixture").hexdigest())

    def test_path_crossing_chunk_boundary_blocks_replacement(self):
        self.pack(self.stage)
        before = {path: path.read_bytes() for path in self.root.iterdir() if path.is_file()}
        for encoding in ("utf-8", "utf-16le"):
            self.tool.write_bytes(b"0" * (1024 * 1024 - 3) + str(Path.home()).encode(encoding))
            with self.assertRaisesRegex(ValueError, "Personal build path"):
                self.pack(self.stage)
            self.assertEqual(before, {path: path.read_bytes() for path in before})

    def test_private_settings_are_not_packaged(self):
        (self.stage / "runtime" / "data.json").write_text("{}")
        with self.assertRaisesRegex(ValueError, "Unexpected file"):
            self.pack(self.stage)
        self.assertFalse(list(self.root.glob("*.tar.gz")))
