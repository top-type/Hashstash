"""Package the full node with a pinned Node.js runtime for Windows and Linux x64."""
import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import struct
import subprocess
import tarfile
import tempfile
import zipfile


ROOT = Path(__file__).resolve().parents[1]
BUILD = ROOT.parent / "full-node-build"
NODE = "node-v24.20.0"
WINDOWS = NODE + "-win-x64"
LINUX = NODE + "-linux-x64"
SHA256 = {
    WINDOWS + ".zip": "6cac9ffbca8f6a47091e4b5c772e0606049c3871cb67d900c0cedde630e545ba",
    LINUX + ".tar.xz": "2f2c0da162318f0de47665410c7c8c2ed3d36c8f3105de4bbc61176c70a7cbf2",
}
LAUNCHERS = ["desktop/Hashstash.cs", "desktop/Hashstash"]
CHECKS = runpy.run_path(str(ROOT / "scripts/check-desktop.py"))
ENTRIES = CHECKS["APP_FILES"]
EXECUTABLES = {"Hashstash", "Hashstash.exe", "runtime/node", "runtime/node.exe"}
REHEARSAL = json.loads((ROOT / "package.json").read_bytes())["launchVersion"] + "-rehearsal"
REHEARSAL_ID = "8ee135c63834faf94c458ff8149f7f6992231fb4becff88ce339833ff1003a7a"


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT)


def sources(test):
    # Only these tree entries can enter the archives. Never walk the local
    # filesystem looking for application files, data, credentials or settings.
    CHECKS["check_public"](test)
    paths = [*ENTRIES, *LAUNCHERS]
    if test:
        files = {name: (ROOT / name).read_bytes() for name in paths}
        print("Development build from working files. Do not publish.", flush=True)
    else:
        if git("status", "--porcelain"):
            raise SystemExit("A release build requires a clean Git checkout. Use --test during development.")
        revision = git("rev-parse", "HEAD").decode().strip()
        print("Git commit " + revision, flush=True)
        archive = git("archive", "--format=tar", revision, "--", *paths)
        files = {}
        with tarfile.open(fileobj=io.BytesIO(archive), mode="r:") as source:
            for item in source:
                if item.isdir():
                    continue
                if not item.isfile():
                    raise SystemExit("Unexpected Git archive entry " + item.name)
                files[item.name] = source.extractfile(item).read()
    if set(files) != set(paths):
        raise SystemExit("The desktop source tree is incomplete.")
    if files["web/index.html"] != files["web/light.html"]:
        raise SystemExit("The desktop index must be the same public light wallet.")
    version = json.loads(files["package.json"])["version"]
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise SystemExit("Unexpected version " + version)
    return version, files


def verified_runtime(directory, name):
    data = (directory / name).read_bytes()
    if hashlib.sha256(data).hexdigest() != SHA256[name]:
        raise SystemExit("Node.js SHA-256 mismatch for " + name)
    return io.BytesIO(data)


def rehearsal_sources():
    # Worktree-only rehearsal. Never package arbitrary untracked files or depend
    # on having a production index, signer, build script or Git on the user's PC.
    if REHEARSAL != "0.4.25-rehearsal":
        raise ValueError("Update the rehearsal identity before building another version")
    paths = [*LAUNCHERS, "web/logo-64.png", *CHECKS["NODE_FILES"]]
    files = {name: (ROOT / name).read_bytes() for name in paths}
    manifest = dict(name="hashstash-rehearsal", private=True, type="module", version=REHEARSAL,
                    scripts={"start": "node src/cli.js --launch node"})
    files["package.json"] = (json.dumps(manifest, indent=2) + "\n").encode()
    original = b'exec ./runtime/node src/desktop-main.js "$@"'
    if files["desktop/Hashstash"].count(original) != 1:
        raise ValueError("Unexpected Linux launcher")
    files["desktop/Hashstash"] = files["desktop/Hashstash"].replace(
        original, b'exec ./runtime/node src/desktop-main.js --launch "$@"')
    # Render in memory. Never overwrite a tracked public wallet or sign anything.
    wallets = json.loads(subprocess.check_output(["node", "--input-type=module", "-e", """
        import { getLaunchParams } from './src/params.js';
        import { genesis } from './src/block.js';
        import { displayHash } from './src/pow.js';
        import { buildLaunchWallets } from './scripts/build-curve-wallets.js';
        const params = getLaunchParams();
        if (!params.launch) throw new Error('Expected the launch rehearsal profile');
        console.log(JSON.stringify({ ...buildLaunchWallets(), id: displayHash(genesis(params).hash) }));
    """], cwd=ROOT))
    if wallets["id"] != REHEARSAL_ID:
        raise ValueError("Unexpected rehearsal chain ID")
    for key, filename in (("light", "light.html"), ("cold", "signer.html")):
        if REHEARSAL_ID not in wallets[key]:
            raise ValueError(f"{key} wallet lacks the rehearsal chain ID")
        files[f"web/launch/{filename}"] = wallets[key].encode()
    files["REHEARSAL.txt"] = (f"Hashstash v{REHEARSAL} | UNSIGNED | test funds only\n"
                               f"Chain ID {REHEARSAL_ID}\n"
                               "Extract the full app before starting it. Dashboard http://127.0.0.1:8442/\n"
                               "Keep real wallet passphrases and real funds out of this rehearsal.\n").encode()
    return files


def runtimes(directory):
    # Keep Node's complete upstream license, including third-party notices.
    # npm, headers and the system's own Node installation are unnecessary.
    with zipfile.ZipFile(verified_runtime(directory, WINDOWS + ".zip")) as archive:
        win = {"runtime/" + name: archive.read(WINDOWS + "/" + name)
               for name in ("node.exe", "LICENSE")}
    with tarfile.open(fileobj=verified_runtime(directory, LINUX + ".tar.xz"), mode="r:xz") as archive:
        linux = {"runtime/node": archive.extractfile(LINUX + "/bin/node").read(),
                 "runtime/LICENSE": archive.extractfile(LINUX + "/LICENSE").read()}
    return win, linux


def launcher(source, icon, version, work, rehearsal=False):
    if icon[:8] != b"\x89PNG\r\n\x1a\n" or struct.unpack_from(">II", icon, 16) != (64, 64):
        raise SystemExit("Expected a 64x64 PNG application icon.")
    # A single PNG entry is a valid Windows ICO resource.
    header = struct.pack("<HHHBBBBHHII", 0, 1, 1, 64, 64, 0, 0, 1, 32, len(icon), 22)
    (work / "Hashstash.ico").write_bytes(header + icon)
    (work / "Hashstash.cs").write_bytes(source)
    (work / "Version.cs").write_text(
        '[assembly: System.Reflection.AssemblyVersion("' + version + '.0")]\n', encoding="ascii")
    csc = Path(os.environ["SystemRoot"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    subprocess.run([
        str(csc), "/nologo", "/noconfig", "/target:winexe", "/platform:x64",
        *(["/define:REHEARSAL"] if rehearsal else []),
        "/optimize+", "/debug-", "/warnaserror+", "/utf8output",
        "/reference:System.dll", "/reference:System.Windows.Forms.dll",
        "/reference:System.Drawing.dll", "/win32icon:Hashstash.ico",
        "/out:Hashstash.exe", "Hashstash.cs", "Version.cs",
    ], cwd=work, check=True)
    return (work / "Hashstash.exe").read_bytes()


def mode(name):
    return 0o755 if name in EXECUTABLES else 0o644


def write_zip(output, files):
    with zipfile.ZipFile(output, "w") as archive:
        for name, data in sorted(files.items()):
            info = zipfile.ZipInfo("Hashstash/" + name)
            info.create_system = 3
            info.external_attr = (0o100000 | mode(name)) << 16
            archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)


def write_tar(output, files):
    with output.open("wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw,
                                                compresslevel=6, mtime=0) as zipped:
        with tarfile.open(fileobj=zipped, mode="w|", format=tarfile.USTAR_FORMAT) as archive:
            for name, data in sorted(files.items()):
                info = tarfile.TarInfo("Hashstash/" + name)
                info.size = len(data)
                info.mode = mode(name)
                archive.addfile(info, io.BytesIO(data))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--test", action="store_true", help="build from working files before committing")
    mode.add_argument("--rehearsal", action="store_true", help="build the isolated unsigned launch rehearsal")
    parser.add_argument("--runtime-dir", type=Path, default=BUILD, help="directory of the two upstream Node.js archives")
    parser.add_argument("--out-dir", type=Path, help="output directory for both portable downloads")
    args = parser.parse_args()
    if args.rehearsal:
        version, files = REHEARSAL, rehearsal_sources()
        output = args.out_dir or (ROOT.parent.parent / "outputs" / ("Hashstash-v" + REHEARSAL))
        output = output.resolve()
        if output == ROOT or ROOT in output.parents or output.exists():
            parser.error("Use a new rehearsal output directory outside the checkout")
        output.parent.mkdir(parents=True, exist_ok=True)
    else:
        version, files = sources(args.test)
        output = args.out_dir or (BUILD / "test" if args.test else BUILD)
        output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output.parent if args.rehearsal else output) as tmp:
        work = Path(tmp).resolve()
        app = launcher(files.pop(LAUNCHERS[0]), files["web/logo-64.png"], version.split("-")[0], work, args.rehearsal)
        shell = files.pop(LAUNCHERS[1])
        windows, linux = runtimes(args.runtime_dir)
        stem = "Hashstash-v" + version
        win = work / (stem + "-windows-x64.zip")
        nix = work / (stem + "-linux-x64.tar.gz")
        write_zip(win, {**files, **windows, "Hashstash.exe": app})
        write_tar(nix, {**files, **linux, "Hashstash": shell})
        def hashes(data):
            return {k: hashlib.sha256(v).hexdigest() for k, v in data.items()}
        CHECKS["check_app"](win, hashes({**files, **windows, "Hashstash.exe": app}))
        CHECKS["check_app"](nix, hashes({**files, **linux, "Hashstash": shell}))
        if args.rehearsal:
            stage = work / "rehearsal"
            stage.mkdir()
            for name in ("light.html", "signer.html"):
                (stage / name).write_bytes(files["web/launch/" + name])
            (stage / "REHEARSAL.txt").write_bytes(files["REHEARSAL.txt"])
            for package in (win, nix):
                package.rename(stage / package.name)
            sums = "".join(hashlib.sha256(f.read_bytes()).hexdigest() + "  " + f.name + "\n"
                           for f in sorted(stage.iterdir(), key=lambda item: item.name))
            (stage / "SHA256SUMS").write_bytes(sums.encode())
            stage.rename(output)
            print("Unsigned launch rehearsal", output, REHEARSAL_ID, sums, sep="\n")
            return
        for package in (win, nix):
            digest = hashlib.sha256(package.read_bytes()).hexdigest()
            package.replace(output / package.name)
            print(digest + "  " + package.name, flush=True)


if __name__ == "__main__":
    main()
