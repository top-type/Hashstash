"""Boot a trusted, locally built unsigned rehearsal on its native OS with a fresh profile."""
from contextlib import contextmanager
import hashlib
import http.client
import json
import os
from pathlib import Path
import runpy
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
import zipfile


ROOT = Path(__file__).resolve().parents[1]
BUILD = runpy.run_path(str(ROOT / "scripts/build-desktop.py"))
STEM = "Hashstash-v" + BUILD["REHEARSAL"]
WINDOWS = sys.platform == "win32"


def local(path, token=None):
    conn = http.client.HTTPConnection("127.0.0.1", 8442, timeout=3)
    try:
        if token:
            conn.request("POST", path, b"{}", {"Origin": "http://127.0.0.1:8442",
                         "Content-Type": "application/json", "X-Hashstash-Token": token})
        else:
            conn.request("GET", path)
        response = conn.getresponse()
        if response.status != 200:
            raise RuntimeError(f"{path} returned HTTP {response.status}")
        return response.read()
    finally:
        conn.close()


@contextmanager
def native_app(stage, scratch, stem, offline_dir=None):
    # Never address an already running node or reuse an existing data directory.
    for port in (8442, 8443, 3333):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", port))
    if WINDOWS:
        with zipfile.ZipFile(stage / (stem + "-windows-x64.zip")) as archive:
            archive.extractall(scratch)
    else:
        with tarfile.open(stage / (stem + "-linux-x64.tar.gz")) as archive:
            archive.extractall(scratch, filter="data")
    app = scratch / "Hashstash"
    home = scratch / "isolated"
    env = dict(os.environ, LOCALAPPDATA=str(home), XDG_DATA_HOME=str(home), HOME=str(home), USERPROFILE=str(home))
    user = home / ("Hashstash/FullNode" if WINDOWS else "hashstash")
    if offline_dir:
        env["HASHSTASH_DESKTOP_OFFLINE"] = "1"
        # Keep the saved list empty too, independent of the offline switch.
        (user / offline_dir).mkdir(parents=True)
        (user / offline_dir / "peers.json").write_bytes(b"[]\n")
    exe = app / ("Hashstash.exe" if WINDOWS else "Hashstash")
    child = subprocess.Popen([str(exe), "--no-browser"], cwd=app, env=env,
                             creationflags=subprocess.CREATE_NO_WINDOW if WINDOWS else 0)
    try:
        until = time.monotonic() + 20
        while True:
            if child.poll() is not None or time.monotonic() > until:
                raise RuntimeError("The packaged launcher did not start a node")
            try:
                status = json.loads(local("/api/status"))
                break
            except ConnectionRefusedError:
                time.sleep(0.15)
        yield user, status, child
    finally:
        if child.poll() is None:
            child.terminate()
            child.wait(timeout=10)


def smoke(stage, scratch):
    names = ["REHEARSAL.txt", "light.html", "signer.html", STEM + "-windows-x64.zip", STEM + "-linux-x64.tar.gz"]
    sums = "".join(hashlib.sha256((stage / name).read_bytes()).hexdigest() + "  " + name + "\n"
                   for name in sorted(names))
    if sums.encode() != (stage / "SHA256SUMS").read_bytes():
        raise ValueError("Rehearsal files differ from the manifest")
    with native_app(stage, scratch, STEM) as (user, status, child):
        if status.get("profile") != "launch-rehearsal" or status["chainId"] != BUILD["REHEARSAL_ID"]:
            raise ValueError("Unexpected network")
        assert status["desktop"] and status["height"] == status["peers"] == 0
        assert {p.name for p in user.iterdir()} == {"curve-rehearsal-v040-r2"}
        assert local("/") == local("/light.html") == (stage / "light.html").read_bytes()
        assert local("/signer.html") == (stage / "signer.html").read_bytes()
        assert b"<title>Full node" in local("/node")
        settings = json.loads(local("/api/desktop"))
        assert settings["mode"] == "local" and settings["workers"] == 0
        assert json.loads(local("/api/desktop/peers"))["peers"] == []
        local("/api/desktop/stop", settings["token"])
        assert child.wait(timeout=15) == 0
        print(STEM, sys.platform, "wallets, local controls, isolated genesis and shutdown passed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="Hashstash rehearsal ") as tmp:
        smoke(Path(sys.argv[1]).resolve(), Path(tmp))
