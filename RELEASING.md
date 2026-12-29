# Hashstash release verification

## Verify a download

Use a trusted installation of OpenSSH with `ssh-keygen -Y`. Start with a clean directory. Copy the downloads, `hashstash-release.pub`, `SHA256SUMS` and `SHA256SUMS.sig` into it. For cold storage, do the checks on the offline machine before opening the HTML file.

1. Confirm the full release key fingerprint independently of the download. Check [hashstash.org](https://hashstash.org/releases/v0.4.20/fingerprint.txt) against a previously trusted copy. Save it for future releases. A checksum or key from the same compromised account could be replaced along with the files.
2. Verify the signed checksum file using the commands below or the [Windows and Unix guide](https://hashstash.org/verify.html). Require a successful exit, the principal `hashstash` and the exact trusted fingerprint in the **Good signature** output.
3. Read the signed list. Expect both wallets, a source tar named with the version and full commit, and the Windows x64 ZIP and Linux x64 tar.gz. Compare the SHA-256 of every file you plan to use with its entry. The light wallet downloads as `light.html` and the signer as `signer.html`. Releases through v0.4.19 use `cold.html` for the signer. If any check fails, stop.

On Linux or macOS, run these commands in the download directory.

```sh
awk 'NR==1 && $1=="ssh-ed25519" {print "hashstash",$1,$2}' hashstash-release.pub > allowed_signers
ssh-keygen -Y verify -f allowed_signers -I hashstash -n hashstash-release -s SHA256SUMS.sig < SHA256SUMS
```

After confirming the fingerprint, run `sha256sum -c SHA256SUMS` on Linux or `shasum -a 256 -c SHA256SUMS` on macOS for all five files. For a single wallet use `sha256sum light.html`, `shasum -a 256 light.html` or, in Windows PowerShell, `(Get-FileHash -Algorithm SHA256 light.html).Hash` and compare all 64 digits. Use your actual filename.

From an **already trusted** copy of this repository, you can also run `node scripts/verify-release.mjs DOWNLOAD_DIR v0.4.20 SHA256:FINGERPRINT` with your saved fingerprint and all eight release assets. Verify new code before running it, including any verifier.

## Check the source and reproduce the wallets

Use the named tar in the signed list. GitHub's automatic source archives have different bytes. To verify a Git checkout instead, take the absolute path to the verified `allowed_signers` file above and run the following from the repository.

```sh
git -c gpg.ssh.allowedSignersFile=/absolute/path/to/allowed_signers verify-tag v0.4.20
git cat-file tag v0.4.20
```

Check the reported signing fingerprint, the internal tag name, the object ID against the signed tar filename and the manifest digest against the SHA-256 of `SHA256SUMS`. In a clean checkout of that exact commit, run `node scripts/build-curve-wallets.js --public`. Compare both files under `web/` with the signed checksums. The two builders use Node.js built-ins and the files in the repository. CI also compares fresh builds with the committed files on Windows and Linux.

## Check the desktop downloads

Run `python scripts/check-desktop.py DOWNLOAD_DIR` from the matching checkout with all eight signed release assets in the directory. This verifies the checksums and signature, then compares both apps’ bundled source and website files with the checkout, including both wallets and the node and verification pages. The check reads the archives without launching them.

After deployment, run the [Release consistency workflow](https://github.com/top-type/Hashstash/actions/workflows/release-check.yml) on `main` or add `--live` to the command. Both checks compare the public sites and their downloads with the release. GitHub runs the full check daily. At publication it checks the GitHub downloads alone so the sites can update afterward.

## Rehearse v0.4.20 locally

On Windows, use the same compiler and pinned Node.js archives described below. Run `python -I -B scripts/build-desktop.py --rehearsal` from the repository. The builder writes the two apps, both standalone wallets, `REHEARSAL.txt` and an unsigned `SHA256SUMS` to `../../outputs/Hashstash-v0.4.20-rehearsal`. For another build, supply `--out-dir` with a new directory outside the checkout.

Only run the following smoke test on a trusted local build. With port 8442 free, run `python -I -B test/rehearsal_smoke.py OUTPUT_DIR` on Windows and `python3 -I -B test/rehearsal_smoke.py OUTPUT_DIR` on Linux. Each run extracts its native app, boots it with a temporary profile, checks both wallets and the node controls, then shuts it down. The Windows compiler can produce different bytes on each build.

For a running rehearsal, `node deploy/monitor.mjs --launch preflight` verifies the local node against the rehearsal chain. Both apps use `--launch` and the separate `curve-rehearsal-v040-r2` data directory. Use test funds only. The production release process rejects rehearsal packages.

## Prepare a release

1. Update the version in `package.json` and the versioned links in `web/node.html`, `web/verify.html` and this file. Rebuild both wallets, review all changes, run the tests and merge through a checked pull request. Confirm the merged tree matches what you reviewed.
2. On Windows with Python 3 and the .NET Framework 4 compiler, put the Windows x64 ZIP and Linux x64 tar.xz from [Node.js v24.20.0](https://nodejs.org/dist/v24.20.0/) in `../full-node-build`. From the clean reviewed commit run `python scripts/build-desktop.py`. The builder checks both runtime hashes and packages the Git sources with the launchers. Inspect and test both archives. In PowerShell set `$env:HASHSTASH_DESKTOP_DIR = (Resolve-Path ../full-node-build).Path` and keep the same two archives for preparation and assembly. Do not recompile between those steps. Run `node scripts/release-tag.mjs prepare ../kit`. This makes the two wallets, copies of both desktop archives, the source tar, the exact LF-terminated manifest and the unsigned annotated tag payload. The tag binds the commit, version, chain ID and manifest digest. Review the archive contents and record the commit and file hashes independently.
3. Transfer those files to the signing computer. Keep the dedicated passphrase-protected Ed25519 release key and its backup offline, separate from server and wallet keys. Use trusted tools on that computer to inspect the payload and check all hashes against your records. Never run the transferred code there. Sign the original files without resaving them.

```sh
ssh-keygen -Y sign -f "$HOME/hashstash-release" -n hashstash-release SHA256SUMS
ssh-keygen -Y sign -f "$HOME/hashstash-release" -n git TAG
ssh-keygen -l -E sha256 -f "$HOME/hashstash-release.pub"
```

4. Transfer only `hashstash-release.pub`, `SHA256SUMS.sig` and `TAG.sig` to a fresh `../returned` directory. Confirm the fingerprint directly on the offline screen. On the connected computer run `node scripts/release-tag.mjs assemble ../release ../returned SHA256:FINGERPRINT` from the same clean commit. It rebuilds the payloads, verifies the signatures and Git tag, writes eight public assets and creates a local tag only if that ref is free.
5. Push that signed tag. Upload all eight assets to a draft release, verify the uploaded bytes, then publish with release immutability enabled. Keep the independently confirmed fingerprint and verified assets under `/opt/hashstash-releases/v0.4.20/` outside the site checkout. Serve the fingerprint as `fingerprint.txt`. Publish the fingerprint independently and keep earlier release keys and records available.
6. For a new genesis, stage the verified release on both hosts, close mining and peer access, stop both nodes and initialize empty data directories with the new chain ID. Check zero balances and matching state roots before restoring peer access, then verify sync. Leave Stratum disabled until the operator separately authorizes mining. Refresh the monitored chain ID, production height and download hashes. For updates on the same chain, deploy the verified source to one node at a time. Confirm the chain ID, peer connections and tip, and compare both served wallets, both apps and verification files with the signed release. Recheck GitHub's published assets from a fresh download.
