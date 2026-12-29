import hashlib
import io
from pathlib import Path
import re
import runpy
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import warnings
import zipfile


ROOT = Path(__file__).resolve().parents[1]
checker = runpy.run_path(str(ROOT / "scripts/check-desktop.py"))
check_app = checker["check_app"]
FILES = {
    "package.json": b'{"version":"1.2.3"}',
    "src/node.js": b"node",
    "web/index.html": b"wallet",
    "web/light.html": b"wallet",
    "web/signer.html": b"signer",
}
EXPECTED = {name: hashlib.sha256(data).hexdigest() for name, data in FILES.items()}


def archive(folder, windows, entries):
    suffix = "windows-x64.zip" if windows else "linux-x64.tar.gz"
    path = Path(folder) / ("Hashstash-v1.2.3-" + suffix)
    exe = ".exe" if windows else ""
    programs = ["Hashstash" + exe, "runtime/node" + exe]
    entries = entries + [(name, b"binary") for name in programs] + [("runtime/LICENSE", b"license")]
    with (zipfile.ZipFile(path, "w") if windows else tarfile.open(path, "w:gz")) as output:
        for name, data in entries:
            mode = 0o755 if name in programs else 0o644
            if windows:
                info = zipfile.ZipInfo("Hashstash/" + name)
                info.create_system = 3
                info.external_attr = (0o100000 | mode) << 16
                with warnings.catch_warnings():
                    warnings.filterwarnings("ignore", message="Duplicate name:")
                    output.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
            else:
                info = tarfile.TarInfo("Hashstash/" + name)
                info.size = len(data)
                info.mode = mode
                output.addfile(info, io.BytesIO(data))
    return path


class DesktopConsistencyTest(unittest.TestCase):
    def test_public_runtime_files(self):
        builder = runpy.run_path(str(ROOT / "scripts/build-desktop.py"))
        names = builder["ENTRIES"]
        self.assertEqual(names, checker["APP_FILES"])
        self.assertEqual(len(names), len(set(names)))
        for name in names:
            self.assertTrue((ROOT / name).is_file(), name)
            self.assertFalse(name.startswith(("web/curve/", "web/launch/")), name)
            self.assertFalse(name.endswith((".mp4", ".vtt")), name)
        self.assertNotIn("web/app.js", names)
        self.assertNotIn("web/cold.html", names)
        for name in ("index.html", "light.html", "signer.html", "node.html", "verify.html"):
            self.assertIn("web/" + name, checker["WEB_FILES"])
        self.assertIn("src/public-genesis.js", names)
        # Every static local import must resolve inside the portable archive.
        for name in checker["NODE_FILES"]:
            source = (ROOT / name).read_text(encoding="utf8")
            for dep in re.findall(r'''\bfrom\s+["'](\.[^"']+\.js)["']''', source):
                target = (ROOT / name).parent.joinpath(dep).resolve().relative_to(ROOT)
                self.assertIn(target.as_posix(), names, name)

    def test_live_dashboard_drift(self):
        with patch("http.client.HTTPSConnection") as connect:
            response = connect.return_value.getresponse.return_value.__enter__.return_value
            response.status = 200
            response.read.side_effect = [b"wal", b"let", b"", b"old panel", b""]
            checker["check_url"]("example.org", "/index.html", EXPECTED["web/index.html"])
            with self.assertRaisesRegex(ValueError, "example.org/index.html differs"):
                checker["check_url"]("example.org", "/index.html", EXPECTED["web/index.html"])

    def test_both_apps(self):
        entries = list(FILES.items())
        invalid = {
            "stale video": entries + [("web/intro.mp4", b"earlier intro")],
            "stale dashboard": list({**FILES, "web/index.html": b"old panel"}.items()),
            "rehearsal page": entries + [("web/launch/light.html", b"test")],
            "obsolete signer": entries + [("web/cold.html", b"signer")],
            "missing": entries[:-1],
            "extra": entries + [("web/old.html", b"obsolete")],
            "duplicate": entries + [("web/light.html", FILES["web/light.html"])],
        }
        with tempfile.TemporaryDirectory() as folder:
            for windows in (True, False):
                with self.subTest(windows=windows, case="complete"):
                    check_app(archive(folder, windows, entries), EXPECTED)
                for case, files in invalid.items():
                    with self.subTest(windows=windows, case=case):
                        path = archive(folder, windows, files)
                        with self.assertRaises(ValueError):
                            check_app(path, EXPECTED)


if __name__ == "__main__":
    unittest.main()
