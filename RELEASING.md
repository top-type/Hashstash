# Hashstash release verification

## Verify a download

Start with a release key fingerprint you saved from a verified release. On your first download, confirm the full fingerprint with the maintainer through a channel you already trust. A fingerprint copied from the same place as the download cannot establish who signed it.

Download the file you want, `SHA256SUMS` and `SHA256SUMS.sig` from [v0.5.2](https://github.com/top-type/Hashstash/releases/tag/v0.5.2). Put them in a fresh folder. For cold storage, do the checks on the offline computer before opening the signer.

### 1. Check the signing key

Use your saved `allowed_signers` file. If you don't have one, save this single line as plain text under that name in the download folder.

```text
hashstash ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMXddL1SkQkH0yHv1A1eZ/f3l9Be/H13bSbKui0dKFjw
```

Open a terminal in that folder. Run the command for your system with a trusted installation of [OpenSSH](https://man.openbsd.org/ssh-keygen.1).

**Windows PowerShell**

```powershell
& "$env:SystemRoot\System32\cmd.exe" /d /c "%SystemRoot%\System32\OpenSSH\ssh-keygen.exe -Y verify -f allowed_signers -I hashstash -n hashstash-release -s SHA256SUMS.sig < SHA256SUMS"
if ($LASTEXITCODE -ne 0) { throw 'Signature check failed' }
```

**Linux or macOS**

```sh
ssh-keygen -Y verify -f allowed_signers -I hashstash -n hashstash-release -s SHA256SUMS.sig < SHA256SUMS
```

Continue only if OpenSSH reports a good `hashstash-release` signature for `hashstash` and the full `SHA256:` fingerprint **printed by OpenSSH** matches your independently confirmed fingerprint exactly, including case. Keep the verified `allowed_signers` file for future releases.

### 2. Check your file

Open the verified `SHA256SUMS` as text. Check that the source archive name starts with `Hashstash-v0.5.2-`. This catches an older signed release presented as the current one.

Run the command below for your file. Replace `signer.html` with `light.html` or the full node archive name as needed.

| System | Command |
| --- | --- |
| Windows PowerShell | `(Get-FileHash -Algorithm SHA256 signer.html).Hash` |
| Linux | `sha256sum signer.html` |
| macOS | `shasum -a 256 signer.html` |

Match all 64 hex digits against the line for that filename, ignoring letter case. If any check fails, stop before opening or extracting the file.

With all eight release assets and a previously trusted checkout, you can instead run `node scripts/verify-release.mjs DOWNLOAD_DIR v0.5.2 SHA256:FINGERPRINT`. Substitute your independently confirmed fingerprint. This checks the signature, release version and every signed file.

## Check the source and reproduce the wallets

Use the named tar in the signed list. GitHub's automatic source archives have different bytes. To verify a Git checkout instead, take the absolute path to the verified `allowed_signers` file above and run the following from the repository.

```sh
git -c gpg.ssh.allowedSignersFile=/absolute/path/to/allowed_signers verify-tag v0.5.2
git cat-file tag v0.5.2
```

Check the reported signing fingerprint, the internal tag name, the object ID against the signed tar filename and the manifest digest against the SHA-256 of `SHA256SUMS`. In a clean checkout of that exact commit, run `node scripts/build-curve-wallets.js --public`. Compare both files under `web/` with the signed checksums. The two builders use Node.js built-ins and the files in the repository. CI also compares fresh builds with the committed files on Windows and Linux.

## Check the desktop downloads

Run `python scripts/check-desktop.py DOWNLOAD_DIR` from the matching checkout with all eight signed release assets in the directory. This verifies the checksums and signature, then compares both apps’ bundled source and website files with the checkout, including both wallets and the node and verification pages. The check reads the archives without launching them.

After deployment, run the [Release consistency workflow](https://github.com/top-type/Hashstash/actions/workflows/release-check.yml) on `main` or add `--live` to the command. Both checks compare the public sites and their downloads with the release. GitHub runs the full check daily. At publication it checks the GitHub downloads alone so the sites can update afterward.

## Rehearse v0.5.0 locally

On Windows, use the same compiler and pinned Node.js archives described below. Run `python -I -B scripts/build-desktop.py --rehearsal` from the repository. The builder writes the two apps, both standalone wallets, `REHEARSAL.txt` and an unsigned `SHA256SUMS` to `../../outputs/Hashstash-v0.5.0-rehearsal`. For another build, supply `--out-dir` with a new directory outside the checkout.

Only run the following smoke test on a trusted local build. With port 8442 free, run `python -I -B test/rehearsal_smoke.py OUTPUT_DIR` on Windows and `python3 -I -B test/rehearsal_smoke.py OUTPUT_DIR` on Linux. Each run extracts its native app, boots it with a temporary profile, checks both wallets and the node controls, then shuts it down. The Windows compiler can produce different bytes on each build.

For a running rehearsal, `node deploy/monitor.mjs --launch preflight` verifies the local node against the rehearsal chain. Both apps use `--launch` and the separate `curve-rehearsal-v040-r2` data directory. Use test funds only. The production release process rejects rehearsal packages.

## Prepare a release

1. Update the version in `package.json` and the versioned links in `web/node.html`, `web/verify.html`, `README.md` and this file. Rebuild both wallets, review all changes, run the tests and merge through a checked pull request. Confirm the merged tree matches what you reviewed.
2. On Windows with Python 3 and the .NET Framework 4 compiler, put the Windows x64 ZIP and Linux x64 tar.xz from [Node.js v24.20.0](https://nodejs.org/dist/v24.20.0/) in `../full-node-build`. From the clean reviewed commit run `python scripts/build-desktop.py`. The builder checks both runtime hashes and packages the Git sources with the launchers. Inspect and test both archives. In PowerShell set `$env:HASHSTASH_DESKTOP_DIR = (Resolve-Path ../full-node-build).Path` and keep the same two archives for preparation and assembly. Do not recompile between those steps. Run `node scripts/release-tag.mjs prepare ../kit`. This makes the two wallets, copies of both desktop archives, the source tar, the exact LF-terminated manifest and the unsigned annotated tag payload. The tag binds the commit, version, chain ID and manifest digest. Review the archive contents and record the commit and file hashes independently.
3. Transfer those files to the signing computer. Keep the dedicated passphrase-protected Ed25519 release key and its backup offline, separate from server and wallet keys. Use trusted tools on that computer to inspect the payload and check all hashes against your records. Never run the transferred code there. Sign the original files without resaving them.

```sh
ssh-keygen -Y sign -f "$HOME/hashstash-release" -n hashstash-release SHA256SUMS
ssh-keygen -Y sign -f "$HOME/hashstash-release" -n git TAG
ssh-keygen -l -E sha256 -f "$HOME/hashstash-release.pub"
```

4. Transfer only `hashstash-release.pub`, `SHA256SUMS.sig` and `TAG.sig` to a fresh `../returned` directory. Confirm the fingerprint directly on the offline screen. On the connected computer run `node scripts/release-tag.mjs assemble ../release ../returned SHA256:FINGERPRINT` from the same clean commit. It rebuilds the payloads, verifies the signatures and Git tag, writes eight public assets and creates a local tag only if that ref is free.
5. Push that signed tag. Upload all eight assets to a draft release, verify the uploaded bytes, then publish with release immutability enabled. Keep the independently confirmed fingerprint and verified assets under `/opt/hashstash-releases/v0.5.2/` outside the site checkout. Serve the fingerprint as `fingerprint.txt`. Publish the fingerprint independently. Keep the signed Git tags as the record of earlier releases.
6. For a new genesis, stage the verified release on both hosts, close mining and peer access, stop both nodes and initialize empty data directories with the new chain ID. Set mining and its checks to paused before starting either service. Check the active systemd unit and full-index override for the new ledger path. Preserve wallet keys separately. Check zero balances and matching state roots before restoring peer access, then verify sync. Leave Stratum disabled until the operator separately authorizes mining. Refresh the monitored chain ID, production height and download hashes. For updates on the same chain, deploy the verified source to one node at a time. Confirm the chain ID, peer connections and tip, and compare both served wallets, both apps and verification files with the signed release. Recheck GitHub's published assets from a fresh download.
7. Once the latest release and both live nodes pass verification, retire previous GitHub releases and versioned download directories. Keep the active deployment, its rollback files, and the current signed downloads.
