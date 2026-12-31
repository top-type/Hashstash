# Hashstash

Hashstash is a proof-of-work blockchain with permissionless governance. Anyone can propose a payment or a change to the rules. Traders use **hashes** to price **stash** under two possible outcomes. The blockchain compares those prices and settles the decision automatically.

[Watch the intro (2:34)](https://hashstash.org/intro.html) · [hashstash.org](https://hashstash.org/) · [X](https://x.com/HashstashOrg) · [Telegram](https://t.me/HashstashOrg)

[Wallet](#the-wallet) · [Full node](https://hashstash.org/node.html) · [Run from source](#run-it) · [Mining](#pointing-an-asic-at-it) · [Protocol](CURVE.md) · [Release verification](RELEASING.md)

## How it works

Bitcoin-compatible SHA-256d miners earn hashes equal to the expected work of each block, plus their share of fees. One exahash (EH) is 10¹⁸ hashes. You can send hashes directly.

When you buy stash on the [bonding curve](CURVE.md#the-curve), your hashes enter the reserve and the curve issues stash to your account. Stash stays at that address until you sell it back to the curve for hashes.

### A slow, fair launch

Hashstash [launched](GENESIS.md) with no premine, no team allocation and zero stash in circulation. Everyone gets stash the same way. Mine hashes or receive them from someone else, then exchange them for stash on the curve.

The initial reserve ratio is deliberately high at **90%**. At that ratio, buying enough stash to double the reserve raises the price of the next stash by about **7.2%**. The idea is to give people who discover Hashstash weeks or even months later a fair shot at participating.

Governance can gradually lower the reserve ratio as the network matures.

### The governance cycle

Once the first purchase establishes the reserve, anyone can submit a proposal and back it with hashes.

1. **Nominate.** A proposal specifies recipients and amounts, rule changes or both. Other accounts can add backing. The proposal with the most backing advances after holding the lead for six governance hours. Its backing goes to the buyback pool. The chain refunds the other backers.
2. **Trade.** The curve splits into **Pass** and **Fail**, each starting with the same price and reserve. Buy or sell on either outcome or both. Proceeds that depend on a particular outcome can be reused on that side. During the decision the Pass reserve sets aside the proposed payment in installments.
3. **Settle.** Pass must clear the [price premium](CURVE.md#how-the-premium-follows-the-reserve-ratio) for more than half the decision window in total and have the full payment in escrow. Otherwise Fail wins. Only the winning trades settle. On approval the chain executes the instruction and credits recipients in the closing block. No claim is needed.

The starting decision window is 24 governance hours. The reference premium is 0.25% at a 90% reserve ratio. Governance can change [these settings](CURVE.md#exact-governance-settings). The price test measures time above the threshold. A larger price difference earns no extra time.

A payment can cover a retroactive reward, an investment or payouts from a separate service. The chain only needs to decide which addresses receive how many hashes. A side system can handle its own activity and propose settlement on Hashstash without reproducing every operation on the main chain.

### Buybacks

A share of transaction fees, storage fees and the selected proposal’s backing enter the buyback pool. Anyone can add hashes under **Wallet → Send hashes → Advanced → Destination → Contribute to buyback pool**. No recipient address is needed. You receive no stash for a contribution.

The pool feeds the reserve with an initial half-life of six hours. If no stash is in circulation, the pool holds its balance until a purchase creates stash.

Under **Governance → Advanced**, a **one-time burn** destroys a fixed amount at settlement if the proposal passes. The **ongoing reserve burn half-life** controls how quickly the network burns hashes from the reserve over time. This setting starts at zero (off). See [monetary policy](CURVE.md#monetary-policy).

## The wallet

**Overview** shows network totals, stash price history, the bonding curve and active proposals. Price history opens on **All**, from block 1 to the latest block. The chart samples long ranges and keeps the first recorded stash price. **1D** shows the last day. **1W**, **1M** and **1Y** appear when the last 7, 30 or 365 days cover less than the full history. Drag across the chart or press **+** to zoom down to individual blocks. Hover, tap or use the arrow keys to see the price in EH per stash. During a decision, both charts show Pass and Fail separately. You can browse the network and preview trades without setting up a wallet.

In [Explorer](https://hashstash.org/#explorer), search by block height, block hash, transaction ID or address. Select a height to see the block, a miner to see its account, or expand a row to see the full hash and exact amounts. Times are in UTC.

The wallet derives difficulty and expected work from verified headers. It checks each historical price and balance against the corresponding block’s state commitment and confirmed transactions against their inclusion proofs. The node supplies miner addresses, block contents, fees and the list of matching transactions. Miner fees are the miner’s share, separate from the block reward.

With a fully indexed node, you can search by transaction ID back to genesis. If a history lookup stalls, another indexed node with the same verified tip can answer it. Open an address and choose **Load more** to see older transactions. The Explorer keeps verified rows on screen if an index goes offline. After a large burst, choose **Load missing transactions** to fill any gap above those rows. A chain reorganization reloads the history. Address history includes transactions signed by the account and direct transfers it received. The wallet checks pending activity between blocks. Mining rewards and proposal settlements are separate.

If you start a swap, proposal or backing first, select **Set up wallet**. Watch an address in the same tab to resume the draft. Check the updated quote before review. Reloading clears drafts.

Open **Wallet** on the [website](https://hashstash.org/#wallet), in the [saved light wallet](https://hashstash.org/light.html) or in the full node app. The light wallet verifies headers, account proofs and the [proposal list](CURVE.md#verifying-the-competition).

The **Signer** creates your address and signs transactions. The **Watcher** needs only your public address to show balances, prepare transactions and broadcast them once signed. Your passphrase belongs only in the Signer.

**Download signer** and **Open in browser** use the same `signer.html` file. The saved light wallet includes a copy.

1. Under **Wallet → Signer**, choose where to run it. For cold storage, [verify the download](RELEASING.md) and open it on a dedicated computer that stays offline. For small amounts, you can open it in your browser with a separate passphrase. **Never enter a cold storage passphrase online.**
2. Enter a long, unique passphrase in the signer. Every character counts, including spaces. Back it up offline and check that retyping it gives the same address before receiving funds.
3. Copy the public `hash1…` address into the **Public address** field under **Wallet → Watcher** and choose **Watch address**. The browser remembers the address across reloads. Use **Change address** to watch another one.
4. To spend, review the transaction in the Watcher and copy or save the request. Select **View text** to copy it manually. In the Signer, paste the request or select **Open file**. Check the recipient, amounts, fees and limits before signing. Paste or open the signed reply in the Watcher and select **Broadcast**.

To change nodes, open **Overview → Network and nodes**.

**Transfers** need a recipient and amount. Open **Advanced** under **Send hashes** to add a payment memo, set a last valid block or edit your public account memo separately. Transfers have no expiry by default. A transfer valid through block 500 can be included in block 500. If still unconfirmed after that block, it expires without a charge. The signature covers the optional deadline. It adds eight transaction bytes.

**Amounts** in the public wallet use EH. One EH is 10¹⁸ hashes. The ≈ symbol marks rounded estimates and balances. Both wallets show the exact amount, fees and limits before signing. **Use minimum** fills the current proposal backing to the last hash. Changing the watched address clears unfinished transactions.

**Swaps** allow up to 0.5% less output than the quote at review and expire after ten blocks by default. For **Both markets**, the lower quote sets one minimum for both sides. Each market must meet that minimum before fees. Set a different minimum or expiry under **Trade → Advanced**. **Refresh quote** keeps any limits you set. Sign again if the request changes. See [trading orders](CURVE.md#trading-orders).

**Proposals** can include a memo under **New proposal → Advanced**, alongside the burn and policy settings.

On **Trade**, enter an amount to see the price before your swap, the average price you get and the estimated price afterward. The graph shows EH per stash against total stash outstanding. Before the first purchase it shows the opening rule. **Sell stash** becomes available once the market has stash in circulation. Move across the curve to inspect prices at other supplies.

During a decision, **Pass** and **Fail** share the same axes. If you have a position, **Your market credits** appears above the order form and shows what you can use in each market. **Trade** previews the next block. **Governance** shows the last verified block. The time bar counts only confirmed time above the threshold, with the halfway point marked. Editing a quote never adds time.

### Wallet files for v0.5.6

[Light wallet](https://hashstash.org/releases/v0.5.6/light.html) · [Signer](https://hashstash.org/releases/v0.5.6/signer.html) · [Signed checksums](https://github.com/top-type/Hashstash/releases/tag/v0.5.6)

[Verify the download](RELEASING.md#verify-a-download) with a release key fingerprint you confirmed independently.

### Building the wallets locally

Run `node scripts/build-curve-wallets.js --public` to reproduce both files from this checkout. The hashes below identify this source build. Use the signed checksums above for published downloads.

**Light wallet SHA-256** is `1e76061be39710095b746aa413daea6997df3fc5a6baba4787bad8b834648940`.

[Signer source](cold/). **Its SHA-256** is `536d9d2b6b1e820c6ebffbf0b035cfc510acfdb57da7c753f77f31edb5ac1d0f`.

### Fees

At the starting rates, each transaction byte costs 0.000005 EH. A plain transfer to an existing account costs 0.001205 EH. Opening an account adds 43 storage bytes at 0.02 EH per byte and a signed storage amount in the transaction. The combined fee for a plain first transfer is 0.861285 EH. An account memo pays storage fees only for added bytes. There is no recurring rent.

Fees are paid in hashes. A stash sale can pay its own fee from immediately available proceeds. **Max** accounts for fees on payments, buyback contributions and trades. See [storage and transaction fees](CURVE.md#storage-and-transaction-fees).

## Run it

Download the [Windows or Linux full node](https://hashstash.org/node.html), or use Node.js 22 or later with the [verified v0.5.6 source](https://github.com/top-type/Hashstash/releases/tag/v0.5.6). The node uses built-in modules.

```sh
node src/cli.js node --no-stratum
```

Open [the local wallet](http://127.0.0.1:8442). The node stores data in `data/curve-main-v050` by default. It checks the public chain from [genesis](GENESIS.md). Peer connections use port 8443. Set `--peer HOST:PORT` to select a peer, or `--no-peers` to disable outgoing connections. Keep the API on loopback.

### Optional transaction and address history

By default a node searches pending transactions and the latest 1,440 blocks or 4 MiB of block data, whichever fills first. It always includes the newest block. Older blocks remain available by height or hash.

In the full node app, open **Overview → Node settings → Enable full history**, then choose **Stop node** and reopen the app. For the command line, add `--full-index` to your usual node command with Node.js 22.13+ or 24 LTS.

```sh
node src/cli.js node --full-index --no-stratum
```

The index uses extra disk space. The node serves recent history while it indexes existing blocks in the background. Check progress in Node settings or `/api/status` under `fullIndex`. Turning indexing off leaves the database on disk for reuse. To rebuild, stop the node and move only `full-index.sqlite` and its `full-index.sqlite-*` sidecar files out of the chain data directory, then start with indexing enabled. The block files contain everything needed to rebuild.

```sh
node src/cli.js status
node src/cli.js help
node src/cli.js proposal 1
```

The CLI uses a separate key file, `wallet-v040.json`. Use `wallet new` only if you want a CLI wallet. A transfer uses `node src/cli.js send ADDRESS 0.1` for 0.1 EH. Append `--expiry HEIGHT` to set the last valid block or `--max-storage-fee 0` to refuse new storage charges.

### Verify a server backup

Save the node's `/status` response as `status.json` and take a consistent snapshot at the same tip with the same pending transactions. Include the service's `chain-id`, `blocks.dat` and, if present, `pending.dat`. From the verified source directory run

```sh
node scripts/verify-recovery.js BACKUP_DIR status.json
```

The verifier replays a temporary copy on the public chain without using cached ledgers. It checks the chain ID, height, tip, state root and pending count. Keep its JSON report to check pending transaction IDs and order on a later restore. Back up wallet keys separately.

### Pointing an ASIC at it

Use a SHA-256d ASIC with Stratum v1. The [Mine page](https://hashstash.org/#/mine) shows connection details. Check availability before connecting a rig. Use your public address as the username, optionally followed by `.rigname`, and `x` as the password. The block finder receives the full reward. Shares provide a hashrate estimate.

| Public endpoint | URL |
|---|---|
| New Jersey | `stratum+tcp://hashstash.org:3333` |
| Amsterdam | `stratum+tcp://ams.hashstash.org:3333` |

For your own node, use the desktop mining controls or start the CLI without `--no-stratum`. The default listener is local. To allow a miner on your LAN, bind `--stratum-host` to the node’s LAN address and restrict access to the intended devices.

## HTTP API

Read the current [status](https://hashstash.org/api/status) and [recent blocks](https://hashstash.org/api/blocks). The public API uses `/api/`. The local API also accepts paths without that prefix. See [src/api.js](src/api.js) for the routes and response fields. Amounts use integer strings in atomic units. A block commits to both the transactions it includes and the resulting ledger state.

`GET /api/pricehistory?heights=101,102,103` returns global state proofs in request order for up to 120 distinct heights anywhere from block 1 through the active tip. The wallet checks the proofs against its verified headers before calculating marginal prices. Each node builds `price-history.dat` from the chain independently of transaction indexing. While a requested block is still being indexed, the endpoint returns HTTP 503. To rebuild the price index, stop the node, move that file out of the data directory and restart.

`GET /api/tx/<id>` and `/api/inclusion/<id>` use the full active chain when `fullIndex.ready` is true. For address history start with `/api/activity/<address>?limit=20`. If `next` is present, pass its value as `cursor` to the same node for the next page. Restart at the first page if the chain tip changes. A recent-only lookup returning `unknown` does not establish that a transaction failed.

## Development

Run `npm run preview` and open [the local wallet](http://127.0.0.1:18442). Preview uses the CPU test chain with outbound peers and the mining listener disabled.

GitHub Actions checks the wallet layout in Chrome on every pull request. To repeat the checks locally, follow the [layout workflow](.github/workflows/layout-check.yml).

Run `node --test` and `python -I -B test/check_desktop_test.py`. Use [the local CPU network](CURVE.md#run-a-node-and-wallet) for interactive tests and [the isolated rehearsal](LAUNCH.md) for production-rate tests. Each has its own signing identity and ledger. Use separate test keys.

[Genesis and anchor](GENESIS.md) · [Operators and deployment](LAUNCH.md) · [Release procedure](RELEASING.md)
