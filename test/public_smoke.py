"""Run a trusted full-node archive offline on its native OS. Never use a real profile."""
import argparse
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]
TOOLS = runpy.run_path(str(ROOT / "test/rehearsal_smoke.py"))
CHECKS = TOOLS["BUILD"]["CHECKS"]
LOCAL = TOOLS["local"]
VERSION = "v" + json.loads((ROOT / "package.json").read_bytes())["version"]
STEM = "Hashstash-" + VERSION


def verify(stage, test):
    if not test:
        # Verify the release key, signature, every signed file and both apps
        # against the checkout before running the native launcher.
        CHECKS["check"](stage, False, False)
    else:
        # Trusted unsigned --test builds only. The builder already verified
        # its runtime digests. Compare the application itself again here.
        CHECKS["check_public"](True)
        expected = {k: CHECKS["file_hash"](ROOT / k) for k in CHECKS["APP_FILES"]}
        suffix = "-windows-x64.zip" if TOOLS["WINDOWS"] else "-linux-x64.tar.gz"
        if not TOOLS["WINDOWS"]:
            expected["Hashstash"] = CHECKS["file_hash"](ROOT / "desktop/Hashstash")
        CHECKS["check_app"](stage / (STEM + suffix), expected)

    # Derive genesis from this checkout even when the public network is live.
    script = """
        import { NETWORK_DIR, getPublicParams } from './src/params.js';
        import { Chain } from './src/chain.js';
        import { displayHash } from './src/pow.js';
        const chain = new Chain({ params: getPublicParams() });
        console.log(JSON.stringify({ dir: NETWORK_DIR, id: displayHash(chain.chainId),
          root: chain.stateRoot.toString('hex'), reward: String(chain.next.reward) }));
        chain.close();
    """
    return json.loads(subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=ROOT))


def smoke(stage, test):
    expected = verify(stage, test)
    with tempfile.TemporaryDirectory(prefix="Hashstash public ") as tmp:
        with TOOLS["native_app"](stage, Path(tmp), STEM, expected["dir"]) as (user, status, child):
            if status.get("profile") != "curve-main" or status["chainId"] != expected["id"]:
                raise ValueError("Unexpected public chain")
            assert status["desktop"] and status["height"] == status["accounts"] == status["peers"] == 0
            assert status["tip"] == expected["id"] and status["stateRoot"] == expected["root"]
            assert str(status["nextBlock"]["reward"]) == expected["reward"]
            assert int(status["hashes"]["minted"]) == int(status["buyback"]) == 0
            assert {p.name for p in user.iterdir()} == {expected["dir"]}
            assert LOCAL("/") == LOCAL("/light.html")
            for name in CHECKS["WEB_FILES"]:
                assert LOCAL("/" + name[4:]) == (ROOT / name).read_bytes(), name
            panel = LOCAL("/node")
            for text in ("Full node " + VERSION, "Restore default peers", "Stop node"):
                assert text.encode() in panel, text
            settings = json.loads(LOCAL("/api/desktop"))
            assert settings["mode"] == "local" and settings["workers"] == 0
            peers = json.loads(LOCAL("/api/desktop/peers"))
            assert peers["peers"] == peers["defaults"] == []
            LOCAL("/api/desktop/stop", settings["token"])
            assert child.wait(timeout=15) == 0
            print(STEM, sys.platform, "public wallets, controls, offline genesis and shutdown passed", expected["id"])


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--test", action="store_true", help="use only for a trusted unsigned --test build")
    args = parser.parse_args()
    smoke(args.directory.resolve(), args.test)
