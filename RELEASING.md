# Hashstash release verification

## Verify a download

Use a trusted installation of OpenSSH with `ssh-keygen -Y`. Start with a clean directory. Copy the downloads, `hashstash-release.pub`, `SHA256SUMS` and `SHA256SUMS.sig` into it. For a cold wallet, do the checks on the offline machine before opening the HTML file.

1. Confirm the full release key fingerprint independently of the download. Check [hashstash.org](https://hashstash.org/releases/v0.2.3/fingerprint.txt) and a previously trusted source, such as [Telegram](https://t.me/HashstashOrg) or [X](https://x.com/HashstashOrg). Save it for future releases. A checksum or key from the same compromised account could be replaced along with the files.
2. Verify the signed checksum file using the commands below or the [Windows and Unix guide](https://hashstash.org/verify.html). Require a successful exit, the principal `hashstash` and the exact trusted fingerprint in the **Good signature** output.
3. Read the signed list. Expect exactly two wallets and a source tar named with the intended version and full commit. Compare the SHA-256 of every file you plan to use with its entry. The site saves `cold.html` as `hashstash-cold-wallet.html`. If any check fails, stop.

On Linux or macOS, run these commands in the download directory.

```sh
awk 'NR==1 && $1=="ssh-ed25519" {print "hashstash",$1,$2}' hashstash-release.pub > allowed_signers
ssh-keygen -Y verify -f allowed_signers -I hashstash -n hashstash-release -s SHA256SUMS.sig < SHA256SUMS
```

After confirming the fingerprint, run `sha256sum -c SHA256SUMS` on Linux or `shasum -a 256 -c SHA256SUMS` on macOS for all three files. For a single wallet use `sha256sum light.html`, `shasum -a 256 light.html` or, in Windows PowerShell, `(Get-FileHash -Algorithm SHA256 light.html).Hash` and compare all 64 digits. Use your actual filename.

From an **already trusted** copy of this repository, you can also run `node scripts/verify-release.mjs DOWNLOAD_DIR v0.2.3 SHA256:FINGERPRINT` with your saved fingerprint and all six release assets. Verify new code before running it, including any verifier.

## Check the source and reproduce the wallets

Use the named tar in the signed list. GitHub's automatic source archives have different bytes. To verify a Git checkout instead, take the absolute path to the verified `allowed_signers` file above and run the following from the repository.

```sh
git -c gpg.ssh.allowedSignersFile=/absolute/path/to/allowed_signers verify-tag v0.2.3
git cat-file tag v0.2.3
```

Check the reported signing fingerprint, the internal tag name, the object ID against the signed tar filename and the manifest digest against the SHA-256 of `SHA256SUMS`. In a clean checkout of that exact commit, run `node scripts/build-cold.js` and `node scripts/build-light.js`. Compare both files under `web/` with the signed checksums. The two builders use Node.js built-ins and the files in the repository. CI also compares fresh builds with the committed files on Windows and Linux.

## Prepare a release

1. Update the version in `package.json` and the versioned links in the verification guide and this file. Rebuild both wallets, review all changes, run the tests and merge through a checked pull request. Confirm the merged tree matches what you reviewed.
2. From the clean reviewed commit run `node scripts/release-tag.mjs prepare ../kit`. This makes the two wallets, the source tar, the exact LF-terminated manifest and the unsigned annotated tag payload. The tag binds the commit, version, chain ID and manifest digest. Review the archive contents and record the commit and file hashes independently.
3. Transfer those files to the signing computer. Keep the dedicated passphrase-protected Ed25519 release key and its backup offline, separate from server and wallet keys. Use trusted tools on that computer to inspect the payload and check all hashes against your records. Never run the transferred code there. Sign the original files without resaving them.

```sh
ssh-keygen -Y sign -f "$HOME/hashstash-release" -n hashstash-release SHA256SUMS
ssh-keygen -Y sign -f "$HOME/hashstash-release" -n git TAG
ssh-keygen -l -E sha256 -f "$HOME/hashstash-release.pub"
```

4. Transfer only `hashstash-release.pub`, `SHA256SUMS.sig` and `TAG.sig` to a fresh `../returned` directory. Confirm the fingerprint directly on the offline screen. On the connected computer run `node scripts/release-tag.mjs assemble ../release ../returned SHA256:FINGERPRINT` from the same clean commit. It rebuilds the payloads, verifies the signatures and Git tag, writes six public assets and creates a local tag only if that ref is free.
5. Push that signed tag. Upload all six assets to a draft release, verify the uploaded bytes, then publish with release immutability enabled. Keep the independently confirmed fingerprint and verified assets under `/opt/hashstash-releases/v0.2.3/` outside the site checkout. Serve the fingerprint as `fingerprint.txt`. Publish the fingerprint independently and keep earlier release keys and records available.
6. Deploy the verified source to one node at a time. Confirm the chain ID, peer connections and tip, and compare both served wallets and verification files with the signed release. Recheck GitHub's published assets from a fresh download.
