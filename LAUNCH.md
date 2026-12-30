# Hashstash v0.5.0 launch rehearsal

Use these profiles for local testing. The rehearsal starts empty and uses test funds. It has no Bitcoin anchor or automatic connection to public peers. Running the CLI without a profile selects the public v0.5.0 chain.

| | CPU test | Launch rehearsal |
|---|---|---|
| CLI profile | `--curve` | `--launch` |
| Node data directory | `data/curve-local-v11` | `data/curve-rehearsal-v040-r2` |
| CLI key file | `wallet-curve.json` | `wallet-launch.json` |
| HTTP / P2P / Stratum | 18442 / 18443 / 13333 | 8442 / 8443 / 3333 |
| Starting target bits | `0x1f00ffff` | `0x1a021344` |
| Transaction fee per byte | 1 hash | 5 TH |
| Storage fee per added byte | 4,000 hashes | 0.02 EH |

The rehearsal chain ID is `8ee135c63834faf94c458ff8149f7f6992231fb4becff88ce339833ff1003a7a`. Both rehearsal wallets pin this ID. A saved light wallet connects to the loopback API on port 8442. The two profiles reject each other's signing requests.

## Try the public settings in isolation

With Node.js 22 or later, run the following from the repository.

```sh
node scripts/curve-demo.js --launch
node scripts/build-curve-wallets.js --launch
node src/cli.js --launch node
```

The demo runs three decisions in memory using a simulated clock and work at the launch target. It checks the exact final payouts. The node command starts a separate empty ledger. Open [the rehearsal wallet](http://127.0.0.1:8442). The first block requires ASIC-scale work. For interactive trading on a CPU, use the [CPU wallets and node](CURVE.md#run-a-node-and-wallet).

The rehearsal and current public node use the same ports. Run them on separate hosts or use explicit port overrides. From a second terminal on the rehearsal host, check the node with `node src/cli.js --launch status` and `node deploy/monitor.mjs --launch preflight`. The default listeners are local. An explicit private peer can be supplied with `--peer IP:PORT`. The desktop app exposes peer settings, mining settings and Stop at [the local node panel](http://127.0.0.1:8442/node).

## Starting rules

The initial work is approximately 50 EH a day at one block per minute. Miners receive the expected work of each block plus half of ordinary transaction fees. The other half and all new storage charges go to the buyback. A new account opened by a transfer adds 43 bytes, or 0.86 EH, to the sender's fees. There is no scheduled stash issuance. The first purchase of 1 EH on an empty curve creates 100 stash.

| Setting | Initial value |
|---|---|
| Reserve ratio | 90% |
| Ratio adjustment | 72 hours per doubling or halving |
| Reference Pass premium | 0.25% at a 90% reserve ratio |
| Nomination | 6 hours in the lead |
| Minimum backing | 1% of one block reward |
| Decision | 24 hours, strictly more than half above the premium and full escrow |
| Buyback | 6-hour half-life, with [precision carry-forward](CURVE.md#buyback-precision) |
| Reverse buyback | Off |
| Maximum block size | 16 KiB |
| Concurrent candidates | 10 |

[Ordinary transfers](CURVE.md#sending-hashes) have no expiry by default. Set **Last valid block** in **Wallet → Send hashes → Advanced** or add `--expiry HEIGHT` to `node src/cli.js --launch send ADDRESS AMOUNT` to limit when the transfer can be included. The specified block counts. The light wallet still defaults to ten blocks for swaps. The signer shows the signed deadline or **No expiry**.

## Build and verify the rehearsal

Run `node --test` and `python -I -B test/check_desktop_test.py`. Build on Windows with the compiler and pinned Windows and Linux Node.js archives described in [the release guide](RELEASING.md). Use a new output directory outside the checkout.

```sh
python -I -B scripts/build-desktop.py --rehearsal --out-dir ../Hashstash-v0.5.0-rehearsal
```

The builder checks the runtime digests, packages each full node with the same two prebuilt wallets, checks the archive contents and writes `SHA256SUMS`. These checksums are unsigned. From the output folder, `sha256sum -c SHA256SUMS` verifies the files. Extract the complete archive before launching the desktop app. Both app launchers select the rehearsal automatically. The top-level package keeps the currently published version, and `launchVersion` selects the staged version.

## Operating a public node

The [Bitcoin anchor](GENESIS.md) fixes the public network. The CLI and desktop use a separate `curve-main-v050` directory. Never relabel another ledger with the new chain ID. The node derives its identity locally. Both saved wallets pin the same chain ID.

On a Linux server, deploy the verified source and signed release downloads together. [Release verification](RELEASING.md) covers both archives and both wallets. Keep the old ledger separate. Start the systemd service with a new `/var/lib/hashstash-curve-v050` directory owned by the service account. Only initialize an empty directory. Check the effective unit with `systemctl cat hashstash`. The startup check, data directory, write permissions and any full-index override must all use the new path. Keep existing signing keys. The CLI continues to use `wallet-v040.json`.

```sh
node deploy/monitor.mjs id
node deploy/monitor.mjs init /var/lib/hashstash-curve-v050
node deploy/monitor.mjs data /var/lib/hashstash-curve-v050
```

Use explicit peers in `HASHSTASH_PEERS` in `/etc/default/hashstash` or the built-in defaults. Open TCP 8443 for peers. Keep the API on loopback and serve the site and API over HTTPS using the configuration in `deploy/`.

The full node dashboard uses the signed light wallet unchanged. Both deployment commands generate a hosted home page with an intro link and move the download tools to the footer. Run `node deploy/site.mjs` to reproduce its HTML for monitoring. The hosted page keeps the wallet's embedded script and content security policy. Check the signed wallet checksum against `/light.html`.

The service defaults to `HASHSTASH_MINING=--no-stratum`. Keep port 3333 closed at the firewall. Explicitly set `HASHSTASH_MINING=--no-stratum` in `/etc/default/hashstash` before the first start. Set `HASHSTASH_WAIT_FOR_FIRST_BLOCK=1`, `HASHSTASH_MIN_HPS=0` and `HASHSTASH_CHECK_STRATUM=paused` while staging. Verify `node deploy/monitor.mjs preflight`, connected peers, the chain ID, zero accounts, height zero, matching state roots and `mining: null` before opening mining. Restart the service after changing its environment.

Only when enabling mining, set `HASHSTASH_MINING="--stratum-host 0.0.0.0"`, enable Stratum monitoring and allow incoming TCP 3333 on the mining nodes. Monitor both nodes together. On the pair, set `HASHSTASH_PEER_URL=https://45.76.33.157/` and `HASHSTASH_CHECK_STRATUM=1` to check both sites and listeners. The first mined block creates a chain-specific monitoring marker. After that, a return to genesis or stale tip raises an alert. The Windows desktop monitor recognizes a `stratum.paused` file in its PublicWatch directory. Remove that marker when opening mining.

The first stash purchase funds the reserve. Nominations can begin once the reserve has stash outstanding. There is no privileged bootstrap transaction.
