import hashlib
import io
from pathlib import Path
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
    "web/app.js": b"dashboard",
    "web/intro.mp4": b"current intro",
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
    def test_live_dashboard_drift(self):
        with patch("http.client.HTTPSConnection") as connect:
            response = connect.return_value.getresponse.return_value.__enter__.return_value
            response.status = 200
            response.read.side_effect = [b"dash", b"board", b"", b"old panel", b""]
            checker["check_url"]("example.org", "/app.js", EXPECTED["web/app.js"])
            with self.assertRaisesRegex(ValueError, "example.org/app.js differs"):
                checker["check_url"]("example.org", "/app.js", EXPECTED["web/app.js"])

    def test_both_apps(self):
        entries = list(FILES.items())
        invalid = {
            "stale video": list({**FILES, "web/intro.mp4": b"earlier intro"}.items()),
            "stale dashboard": list({**FILES, "web/app.js": b"old panel"}.items()),
            "missing": entries[:-1],
            "extra": entries + [("web/old.html", b"obsolete")],
            "duplicate": entries + [("web/app.js", FILES["web/app.js"])],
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
