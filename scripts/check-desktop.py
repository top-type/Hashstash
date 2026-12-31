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

# The app serves the standalone public wallet. Its bundled JS already contains
# the UI modules. Only the consensus modules below are also needed by Node.
NODE_MODULES = """activity api bech32 block chain cli coinbase commands consensus curve-market
    desktop-main desktop-panel desktop discovery full-index keys ledgerfile merkle miner mining node
    p2p params places port-check pow price-history proof public-genesis statetree stratum tx-error tx util""".split()
NODE_FILES = tuple("src/" + name + ".js" for name in NODE_MODULES) + tuple(
    "web/lib/" + name + ".js" for name in ("curve", "curve-flow", "curve-state", "curve-policy", "storage"))
WEB_FILES = tuple("web/" + name for name in (
    "index.html", "light.html", "signer.html", "node.html", "verify.html", "logo-64.png",
    "style.css", "verify.css", "fonts/inter.woff2", "fonts/inter-LICENSE.txt",
    "fonts/space-grotesk.woff2", "fonts/space-grotesk-LICENSE.txt",
))
WEB_FILES += tuple("web/" + name for name in ("logo.svg", "favicon.ico", "apple-touch-icon.png")
                   if (ROOT / "web" / name).is_file())
APP_FILES = ("package.json", *NODE_FILES, *WEB_FILES)


def check_public(test=False):
    # Rebuild in memory. Reject stale generated files and provisional identity
    # before publishing or signing either platform's app.
    script = "import { requireFinalIdentity, checkPublicBuild } from './scripts/prepare-release.mjs';"
    if not test:
        script += "requireFinalIdentity();"
    subprocess.run(["node", "--input-type=module", "-e", script + "checkPublicBuild();"], cwd=ROOT, check=True)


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
    check_public()
    version = "v" + json.loads((ROOT / "package.json").read_bytes())["version"]
    if not unsigned:
        subprocess.run(["node", "scripts/verify-release.mjs", str(directory), version, RELEASE_KEY],
                       cwd=ROOT, check=True)
    expected = {name: file_hash(ROOT / name) for name in APP_FILES}
    for wallet in ("light.html", "signer.html"):
        if file_hash(directory / wallet) != expected["web/" + wallet]:
            raise ValueError(f"Standalone {wallet} differs from the checkout")
    check_app(directory / f"Hashstash-{version}-windows-x64.zip", expected)
    check_app(directory / f"Hashstash-{version}-linux-x64.tar.gz",
              {**expected, "Hashstash": file_hash(ROOT / "desktop/Hashstash")})

    if live:
        # Runtime-only modules under web/lib do not belong to the public site.
        urls = {"/" + k[4:]: expected[k] for k in WEB_FILES}
        home = subprocess.check_output(["node", "deploy/site.mjs"], cwd=ROOT)
        urls["/"] = urls["/index.html"] = hashlib.sha256(home).hexdigest()
        for video in ("intro", "wallet-tutorial"):
            for suffix in ("html", "jpg", "mp4", "vtt"):
                name = f"{video}.{suffix}"
                urls["/" + name] = file_hash(ROOT / "web" / name)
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
