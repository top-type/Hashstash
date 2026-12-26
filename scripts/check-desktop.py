"""Check both packaged dashboards against this checkout and, optionally, the live sites."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import json
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import time
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SITES = ("hashstash.org", "45.76.33.157")
RELEASE_KEY = "SHA256:4IO9EJf1IXh2OdySjyrK/y5hRz7q2ITdmrXoOzXOmiM"


def digest(stream):
    h = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        h.update(block)
    return h.hexdigest()


def file_hash(path):
    with path.open("rb") as f:
        return digest(f)


def check_app(path, expected):
    """Read members in place. Never extract or run a downloaded program."""
    windows = path.suffix == ".zip"
    executables = {"Hashstash.exe", "runtime/node.exe"} if windows else {"Hashstash", "runtime/node"}
    remaining = set(expected) | executables | {"runtime/LICENSE"}

    def member(name, regular, size, mode, read):
        key = name.removeprefix("Hashstash/")
        if name == key or key not in remaining or not regular or not size:
            raise ValueError(f"{path.name}: unexpected, empty or duplicate file {name}")
        remaining.remove(key)
        if key in executables and not windows and not mode & 0o111:
            raise ValueError(f"{path.name}: {key} is not executable")
        if key in expected:
            with read() as f:
                if digest(f) != expected[key]:
                    raise ValueError(f"{path.name}: {key} differs from the checkout")

    if windows:
        with zipfile.ZipFile(path) as archive:
            for entry in archive.infolist():
                mode = entry.external_attr >> 16
                member(entry.filename, stat.S_ISREG(mode), entry.file_size, mode, lambda: archive.open(entry))
    else:
        with tarfile.open(path, "r|gz") as archive:
            for entry in archive:
                member(entry.name, entry.isfile(), entry.size, entry.mode, lambda: archive.extractfile(entry))
    if remaining:
        raise ValueError(f"{path.name}: missing {', '.join(sorted(remaining))}")
    print(f"Checked {path.name} against {len(expected)} files")


def check_url(host, path, expected):
    for attempt in range(3):
        conn = http.client.HTTPSConnection(host, timeout=60)
        try:
            conn.request("GET", path, headers={"Cache-Control": "no-cache", "Accept-Encoding": "identity"})
            with conn.getresponse() as response:
                if response.status != 200:
                    raise OSError(f"HTTP {response.status}")
                if digest(response) != expected:
                    raise ValueError(f"https://{host}{path} differs from the release")
                return
        except (OSError, http.client.HTTPException) as err:
            if attempt == 2:
                raise OSError(f"https://{host}{path}: {err}") from err
            time.sleep(2)
        finally:
            conn.close()


def check(directory, unsigned, live):
    version = "v" + json.loads((ROOT / "package.json").read_bytes())["version"]
    if not unsigned:
        subprocess.run(["node", "scripts/verify-release.mjs", str(directory), version, RELEASE_KEY],
                       cwd=ROOT, check=True)
    tracked = subprocess.check_output(["git", "ls-files", "-z", "--", "web", "src", "package.json"], cwd=ROOT)
    expected = {k: file_hash(ROOT / k) for k in tracked.decode().split("\0") if k}
    for wallet in ("light.html", "cold.html"):
        if file_hash(directory / wallet) != expected["web/" + wallet]:
            raise ValueError(f"Standalone {wallet} differs from the checkout")
    check_app(directory / f"Hashstash-{version}-windows-x64.zip", expected)
    check_app(directory / f"Hashstash-{version}-linux-x64.tar.gz",
              {**expected, "Hashstash": file_hash(ROOT / "desktop/Hashstash")})

    if live:
        # Check entire files, including videos, both wallet entry points and the
        # archives actually served to visitors. Leave the minute health probe small.
        urls = {"/" + k[4:]: v for k, v in expected.items() if k.startswith("web/")}
        urls["/"] = expected["web/index.html"]
        files = [line.split("  ")[1] for line in (directory / "SHA256SUMS").read_text().splitlines()]
        for name in files + ["SHA256SUMS", "SHA256SUMS.sig", "hashstash-release.pub"]:
            urls[f"/releases/{version}/{name}"] = file_hash(directory / name)
        urls[f"/releases/{version}/fingerprint.txt"] = hashlib.sha256((RELEASE_KEY + "\n").encode()).hexdigest()
        with ThreadPoolExecutor(4) as pool:
            jobs = [pool.submit(check_url, host, path, h) for host in SITES for path, h in urls.items()]
            for job in jobs:
                job.result()
        print(f"Checked {len(urls)} URLs on each of {', '.join(SITES)}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--unsigned", action="store_true", help="local release preparation before signing")
    mode.add_argument("--live", action="store_true", help="also compare both public sites and versioned downloads")
    args = parser.parse_args()
    try:
        check(args.directory.resolve(), args.unsigned, args.live)
    except (ValueError, OSError, subprocess.CalledProcessError, tarfile.TarError, zipfile.BadZipFile) as err:
        sys.exit(str(err))
