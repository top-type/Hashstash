# Hashstash v0.5.0 bonding curve

Hashstash v0.5.0 supports continuous trading. Send hashes to another address or buy and sell stash on the curve. A proposal specifies the payment and any rule changes. The curve sets the exchange rate. The chain measures how long the Pass price clears a premium over the Fail price.

The CPU test network and [launch rehearsal](LAUNCH.md) both start empty. Each has its own genesis, chain ID, data directory, light wallet and signer. The [public chain](GENESIS.md) starts with its own empty ledger. Public commands use neither test flag.

## Try a complete round

Run from the repository with Node.js 22 or later.

```sh
node scripts/curve-demo.js
```

The demo runs three decisions in memory with the default settings and a simulated block clock. Each requests 20,003 hashes. A buy on Pass leads to approval in the first round. The second round has no trades and ends in rejection. In the third, a sale on Fail puts Pass ahead for long enough to approve the payment without a single purchase on Pass. The reserve supplies the escrow in all three rounds. No node or miner is required.

| Elapsed | Pass escrow | Paid so far on approval path | Paid so far on rejection path |
|---|---:|---:|---:|
| 6 hours | 5,000 | 0 | 0 |
| 12 hours | 10,001 | 0 | 0 |
| 18 hours | 15,002 | 0 | 0 |
| 24 hours | 20,003 | 20,003 | 0 |

The provisional escrow balance alone cannot approve a payment. See [Settlement](#settlement). Add `--launch` to rehearse the three decisions with the proposed public fees, block reward and larger trades. That run requests 0.020003 EH per decision.

## Run a node and wallet

For the public network follow [Run it](README.md#run-it). The examples here use the separate CPU test network.

```sh
node src/cli.js --curve node
```

Open [the local light wallet](http://127.0.0.1:18442). It verifies headers and state proofs. Use only test passphrases on this local chain.

1. Under **Wallet → Signer**, choose **Open in browser** or **Download signer**. Paste the public address into **Wallet → Watcher** and choose **Watch address**.
2. Receive test hashes from another local account or mine to this address. The light wallet remembers the public address in your browser.

Use **Save light wallet** and **Download signer** to keep local copies. You can also build them with `node scripts/build-curve-wallets.js data/curve-wallets`. For separate signing, exchange request and reply files between `curve-light.html` and `curve-signer.html`. Trading requires a running local node.

For local CPU mining, use a second terminal. Replace `ADDRESS` with the test address. Stop each process with Ctrl+C.

```sh
node src/cli.js --curve mine --address ADDRESS
```

The CPU node listens on loopback only. It uses HTTP 18442, P2P 18443 and Stratum 13333. The default data directory is `data/curve-local-v11`. The local chain ID in display order is `2bbf22331a894e1424182c86f41ecf6252b9e8c6daf34d8ffb33bc9840164a5a`. Addresses retain the `hash1` prefix. Use separate test keys. The separate identity prevents signatures from earlier test chains from being accepted under these rules.

### Review a swap

Choose **Buy stash** or **Sell stash** and enter an amount. Selling requires stash in circulation in the selected market. For **Both markets**, each market must have stash in circulation. For a funded address the spot preview shows the output before fees and the net change after fees. **Max** uses available funds after fees and includes credits usable in the selected market. The public wallet uses EH for all hash amounts, including sell limits and fees. One EH is 10¹⁸ hashes. The wallet marks rounded values with ≈. The signer shows every digit of the input, minimum and fees.

During a decision, read the proposal above the prices. **If approved** trades on Pass, **If rejected** trades on Fail and **Both markets** trades the same input on each side. The preview shows the estimated balances after fees, including existing market credits. It excludes any payment from the proposal. If the two outcomes leave you with identical balances, the wallet shows one result.

Buybacks can move the price while you sign, even if nobody else trades. By default the wallet allows up to 0.5% less output than the quote at review, rounding the allowance down to whole atomic units. For **Both markets**, the wallet applies that allowance to the lower quote. The higher quote can fall as far as the shared minimum. The default expiry is ten blocks ahead.

Under **Advanced**, enter your own minimum or select **Use exact quote** (**Use lower quote** for both markets). This pins the amount even if you edit the input. Clear the field to restore the default. Switching market or direction also clears the minimum.

Select **Review swap** and check the exact terms. Copy or save the request, open it in the Signer and check it there before signing. Return the signed reply to the light wallet and select **Broadcast**.

After a new block, **Refresh quote** updates the estimate. Blank fields get a fresh minimum and deadline. Any limits you set stay fixed. If the request changes, sign it again. Both versions use the same nonce. Refreshing a quote does not cancel a previously signed swap.

### CLI alternative

Use `--curve` on every command. The CLI creates a separate local key file, `wallet-curve.json`, when you run `node src/cli.js --curve wallet new`. Run `node src/cli.js --curve mine` to credit that wallet. The web signer and this CLI key are independent.

```sh
node src/cli.js --curve help
node src/cli.js --curve status
node src/cli.js --curve balance
node src/cli.js --curve buy 0.00000000000001 --min-out 0.00000000001 --expiry 100
node src/cli.js --curve propose --backing 0.000000000000001 --premium 3000
node src/cli.js --curve proposal 1
```

The example spends 10,000 hashes on the initial curve and proposes a premium of 0.30%. Adjust the expiry, minimum and backing for the current block and balance. The CLI uses EH and whole stash with up to 18 decimal places. The public wallet also uses EH. The local test wallet lets you switch between whole hashes and EH for small test amounts. Each asset has 10¹⁸ atomic units per displayed EH or stash.

## Sending hashes

Only hashes can be sent directly. In **Wallet → Send**, enter the recipient and amount or use **Max** to leave room for network and storage fees. Review the details in the signer along with the fee and optional memo. On the CLI, `node src/cli.js send ADDRESS 0.1` sends 0.1 EH.

**Last valid block** is optional. Leave it blank for no expiry. Enter a future block height to set a deadline. If the current height is 490, entering 500 means the transfer can be included in blocks 491 through 500. Both wallets show the deadline before you sign. On the CLI, add `--expiry 500` to the send command. The same option works with `--launch`.

The signature covers the deadline. Setting one adds eight transaction bytes and no storage charge. At the launch rate that adds 0.00004 EH to the fee. Once block 500 is mined, an unconfirmed transfer with that deadline drops out of the queue. No funds or fees are taken. To send again, review and sign a new transfer. A transfer already included by its deadline stays confirmed unless a reorganization removes it.

Stash stays with the address that bought it until sold. If you hold only stash and want to make a payment, sell enough on Spot or Both first. You can reuse a conditional sale’s proceeds in that same market. Only hashes available in both outcomes can be sent.

### Storage and transaction fees

An inactive account pays nothing. The signer shows the ordinary network fee and any one-time storage fee separately. The entire storage fee goes to the buyback. The ordinary fee is split between the miner and the buyback.

| Action | New storage billed to the signer |
|---|---:|
| Send hashes to an address without an account | 43 bytes |
| Send to an existing account or change a balance or nonce | 0 bytes |
| Grow a public account memo from 8 to 13 bytes | 5 bytes |
| Replace a memo with one of the same length, shorten it or clear it | 0 bytes |

The account footprint is fixed so changes in the encoded size of balances never trigger a charge. Only `setmemo` stores memo bytes on the account. A transaction memo is covered by the ordinary fee. Text uses UTF-8. Shrinking an account earns no refund, and growing it again pays for the new bytes. Mining rewards, proposal payouts and refunds credit their full amounts, including when they open accounts. Temporary governance records incur only the ordinary transaction fee.

At the launch rate of **0.02 EH per new byte**, opening an account adds **0.86 EH** to the sender’s fees. The disposable CPU network scales both rates down by the same factor. It charges 4,000 hashes per new byte and 1 hash per transaction byte. Sending to a new recipient without a memo costs 172,000 hashes for storage plus 257 hashes for the transaction, or 265 with a deadline. The recipient gets the amount entered.

The light wallet verifies the recipient and sender at the same tip. The signature fixes both fees in hashes. If another transaction opens the account first or a rate change alters the required charge, review and sign again. The CLI accepts `--max-storage-fee` in EH on `send` and `setmemo`. Use `--max-storage-fee 0` to refuse storage charges.

Fees come from the hashes left after a payment, backing or trade. A stash sale can cover its own fee with hashes available immediately. That includes spot proceeds and hashes released in both outcomes during a decision. A credit in only one outcome cannot pay the fee. If there are too few hashes, the whole transaction fails. The swap minimum applies before fees.

After settlement and mining rewards, the chain removes an account and its memo if it has no hashes, stash, conditional claims or refundable backing. A refill within the block preserves the nonce. A later transfer to that address opens a fresh account with a new birth height, so previous signatures cannot be reused.

## Trading orders

A swap executes once in block order. It specifies an exact input and a minimum acceptable output. There is no resting order, cancellation, partial fill or trading fee. The ordinary transaction fee is paid once. A buy spends hashes and receives stash. A sale spends stash and receives hashes.

| Signed field | Meaning |
|---|---|
| `side` | `buy` or `sell` stash |
| `market` | `spot` between decisions, or `pass`, `fail`, `both` during one |
| `amount` | Positive input in atomic units, excluding the network fee |
| `minOut` | Positive output floor in the other asset |
| `expiry` | Last valid block height, inclusive |
| `proposal`, `key` | Required during a decision. The proposal number and creating transaction ID bind the order to that proposal. Omitted on spot. |

The signature also covers the chain ID, public key, account birth height, nonce, fee and optional memo. For example, `node src/cli.js --curve buy 10 --market pass --proposal 42 --min-out 95 --expiry 8000` authorizes exactly 10 EH for at least 95 stash if proposal 42 passes. The CLI obtains the proposal key. A quote is an estimate until the swap is included. A failed minimum invalidates the entire swap.

* **Spot** settles immediately at the curve price.
* **Pass** and **Fail** each let you trade on a single outcome. If you spend 10 EH buying stash on Pass, you can immediately resell that stash on Pass. You also have 10 EH available on Fail, since you only spent it if the proposal passes. You cannot sell the Pass stash on Fail.
* **Both** trades the same amount on each side. Both outputs must meet the signed minimum. Each side uses its own credits first. The account supplies the larger remaining shortfall once. Any unused input stays available on that side.

Matching balances become spendable immediately. If a purchase leaves you with 95 stash on Pass and 100 on Fail, you can already use 95 on either side or on Both. The extra 5 is available on Fail. When the decision ends, the winning balance becomes yours automatically. The account uses one nonce throughout.

### Next-block quotes

The wallet uses the verified header times, both books, proposal and buyback pool to calculate what the next block will do before swaps. It applies the reserve-ratio adjustment, revenue, reverse buybacks and escrow. On the closing block it quotes Spot on the surviving book. Winning credits and proposal payouts become available after the block closes.

The node reports the committed books in `/status` under `curve`. Its `nextBlock.curve` shows the books before pending trades. The CLI uses that view to choose the market. The light wallet verifies the ledger totals and current proposal with `/stateproof?keys=g,p`. These two records contain the settings, pool balance and rounding fractions needed for the quote. Earlier transactions in the same block can still move the price. The signed minimum remains binding.

## The curve

Let `R` be redeemable hashes, `S` be the stash supply and `r` be the current reserve ratio, initially 0.90.

| Quantity | Formula |
|---|---|
| Marginal price in hashes per stash | `R / (r × S)` |
| Stash minted for h hashes | `S × ((1 + h/R)^r − 1)` |
| Hashes paid for s stash | `R × (1 − (1 − s/S)^(1/r))` |

An empty curve starts at 100 stash for the first EH. A purchase of `h` EH from an empty curve returns `100 × h^r` stash at the current reserve ratio `r`, initially 0.90. A full redemption returns the remaining reserve. The next purchase starts from the same opening rule. When the stash supply is zero, buybacks and reverse buybacks pause and a new proposal cannot open. Miners still receive the full expected work reward. Only mining creates hashes.

The same [integer math](web/lib/curve.js) supplies node and wallet quotes. Small rational powers, including 9/10 and 10/9, use exact integer roots. Other exponents use conservative fixed-point bounds. Outputs round down. Zero outputs and amounts outside the wire range are rejected.

## Selection and timing

1. Anyone can propose payments, a burn, rule changes or a combination. The wallets calculate the requested total by adding the payments and any burn. A rules-only proposal requests zero. The signed transaction contains the instructions once.
2. Once a proposal leads on hash backing for the nomination period (initially six governance hours), its backing joins buybacks. Competing backers receive refunds. Pass and Fail start with identical reserves, supply and policy.
3. Each interval counts only if the previous committed Pass price was **strictly above** the Fail price by the effective premium at that time. Time above the threshold accumulates across lead changes. A larger price difference earns no extra seconds. The window starts at 24 governance hours.
4. The clock uses the parent-derived median block times with the existing cap of ten target block intervals. An order cannot rewrite time that elapsed before its inclusion. Only seconds up to the deadline count. A tie, including exactly half the window, rejects.

### How the premium follows the reserve ratio

The reference premium is quoted at a 90% reserve ratio. As the ratio approaches 100%, the same trade moves the price less. A buy that adds a fraction `x` to the reserve multiplies the marginal price by `(1 + x)^(1 − r)`. For reference premium `p` expressed as a fraction and current ratio `r`, the protocol therefore tests

```text
Pass price > Fail price × (1 + p)^((1 − r) / 0.10)
```

At the initial 0.25% reference premium, the effective premium is 0.25% at 90%, about 0.02497% at 99%, and 0.002497% at 99.9%. With unchanged Fail and no other flows, each requires a Pass purchase of just over 2.5283% of the reserve, up to trade rounding. Escrow withdrawals and trades on either side can also change the comparison.

The node compares integer cross-products using a multiplier scaled by 10³⁰ and the same conservative power calculation as the curve. The display value never enters consensus. A ratio change affects subsequent intervals only.

Both durations are set in seconds. Changing the target block time leaves them unchanged. A proposal must leave room for at least three target block intervals in the decision window. The chain checks the proposed window and block time together.

### Verifying the competition

The ledger totals commit the full list of competing proposal IDs in ascending order. The light wallet reads that list and verifies the corresponding proposals and the watched address’s backing against the same block. If a record is missing, the wallet reports an incomplete proof. When the competition is full, the wallet calculates the backing needed to displace the weakest entry and checks again before broadcast.

## Settlement

The Pass book sets aside hashes over the decision window. Each block computes the cumulative amount due using integer arithmetic.

```text
requested = sum(payments) + burn
target = floor(requested × min(elapsed, duration) / duration)
installment = target − already_in_escrow
```

Each installment reduces the redeemable Pass reserve. At the deadline the target is exactly the requested amount, even with irregular block times. An installment that would exhaust the reserve, or an empty outcome, ends the decision in Fail.

Approval requires **a price majority and full escrow**. Pass must clear the premium for strictly more than half the window. A payment also needs every requested hash in escrow. The reserve can cover the entire payment even if nobody buys on Pass. For example, selling on Fail can leave Pass ahead by the required premium.

The first block reaching the deadline freezes the outcome before new trades. Spot trades can use the surviving reserve. The closing block credits winning outputs, refunds unused collateral and, on approval, executes the entire instruction. Recipients can spend from the next block. There is no claim transaction. Failure discards the Pass book and escrow. A reorg reverses the settlement along with any later spends on the displaced branch.

## Monetary policy

A proposal’s **One-time burn** works like a payment from escrow. On approval, the network destroys the specified amount at settlement. This leaves the ongoing burn rate unchanged unless the proposal also changes that setting.

The buyback and ongoing reserve burn use the same decay formula. With no new input and enough room for the scheduled amounts, half the balance remains after one half-life and a quarter after two. Governance sets each half-life in seconds.

* **Buyback.** The network’s share of fees, direct contributions and the selected proposal’s backing enter one pool. Hashes flow from that pool into the reserve. The initial half-life is six hours. With no new receipts, 100 EH in the pool becomes 50 EH after six hours and 25 EH after twelve.
* **Reverse buyback.** The wallet calls this setting **Ongoing reserve burn half-life**. The network burns hashes directly from the reserve. Reserve burns are off by default. If governance sets a one-year half-life, a reserve of 100 EH falls to 50 EH in one year with no other flows. Setting it back to zero stops burns.

Neither operation changes stash supply. Both pause when no stash is outstanding. On resumption, only new elapsed time counts.

For each active interval of `t` governance seconds, the scheduled amount is `balance × (1 − 2^(−t / halfLife))`. The node deposits pool hashes first, burns from the updated reserve, then sets aside any Pass installment. New receipts start flowing in the next interval.

During a decision the pool pays once. Both books receive the same deposit and burn the same fraction of their respective reserves. Only the winning book’s burn becomes final.

The node carries fractional hashes between blocks. The pool releases its last hash when half a hash or less remains. Reserve burns always leave at least one hash backing outstanding stash. Reaching that floor or switching burns off clears the fractional burn.

### Buyback precision

If almost everyone sells their stash, a large deposit into the remaining reserve could make the smallest unit of stash too expensive to trade. The chain limits how much the pool deposits in that interval. Unused hashes stay in the pool, and normal decay resumes as capacity returns. Existing reserves stay in place. Swaps have no new price or size limit.

The precision check uses one gigahash (1 GH, or 0.000000001 EH). Let `S` be supply in atomic stash units, `R` the reserve in hashes, `r` the current reserve ratio as a fraction and `X = 1,000,000,000` hashes. The [shared calculation](web/lib/curve-flow.js) uses integer arithmetic.

```text
room = max(0, floor(X × (r × S − 1)) − R)
deposit = min(scheduled whole hashes, room)
```

For a positive deposit, the new reserve `R′` satisfies `S × r × X / (R′ + X) ≥ 1`. This lower bound on the curve output preserves at least one atom of precision for a 1 GH buy. The check applies only to buybacks. Trading, approved parameter changes and transaction fees have their own rules.

During a decision the smaller of the two capacities applies to both outcomes. The pool pays once. A fully blocked interval leaves the pool and its fractional remainder unchanged. When a partial deposit fills the capacity, the chain clears its sub-hash remainder. The retained balance earns no catch-up deposit. Reserve burns, escrow and the governance clock continue independently.

## Exact governance settings

A proposal specifies the values it wants to change. Other settings keep their current values. The closing block uses the old settings. If Pass wins, the chain applies the approved settings together at the end of that block. The next interval uses the new buyback settings. The reserve ratio moves toward the approved target at up to one doubling or halving per adjustment period.

For example, `node src/cli.js --curve propose --backing 0.000000000000001 --window 43200 --miners 600000` puts 1,000 hashes behind a proposal for a 12-hour decision window and a 60% miner share of ordinary fees. The light wallet and signer show the exact proposed settings. The wallet uses percentages where the CLI uses parts per million (PPM).

| CLI setting | Initial value | Meaning |
|---|---:|---|
| `--ratio` | 900000 | Target reserve ratio in PPM, 1 through 999999 |
| `--adjustment` | 259200 | Seconds per doubling or halving |
| `--premium` | 2500 | Reference premium at a 90% reserve ratio in PPM. Zero is allowed |
| `--half-life` | 21600 | Seconds for half the buyback pool to enter the reserve |
| `--reverse-half-life` | 0 | Seconds for half the reserve to burn. Zero disables burns |
| `--storage` | 4000 | Hashes per new storage byte on the CPU network |
| `--tx-fee` | 1 | Minimum hashes per signed transaction byte |
| `--min-backing` | 10000 | Minimum proposal backing in PPM of the block reward, initially 1%. The minimum is always at least one hash |
| `--miners` | 500000 | Miner share of ordinary fees in PPM, from 0 to 1000000. The rest goes to the buyback |
| `--lead` | 21600 | Seconds the best-backed candidate must stay ahead. Zero allows immediate selection |
| `--window` | 86400 | Decision duration in seconds. Minimum of three target block intervals |
| `--blocktime` | 60 | Target seconds per block, from 1 to 8191 |
| `--blocksize` | 16384 | Maximum block bytes. A conditional order needs at least 686 bytes including block framing |
| `--candidates` | 10 | Maximum competing proposals, at least 1 |

The transaction and storage rates can both be zero and can later be restored. The fee for a minimal 283-byte conditional trade must fit in the 128-bit fee field. `--fee` pays for the transaction itself. `--tx-fee` proposes a new minimum per byte. Likewise `--backing` commits hashes to one proposal and `--min-backing` sets the future requirement.

## Checks

Run `node --test` for the full suite. The curve tests include signed CLI and browser orders, pool deposits, reserve burns, exact policy changes, exact payouts, both sides of the time boundary, checkpoint recovery, two-node synchronization and reversal of a spent payment. An independent calculation checks both flows over 2,500 irregular intervals with changing half-lives.

The [launch plan](LAUNCH.md) separates the CPU test profile and the production-rate rehearsal from the public chain. See [the public genesis](GENESIS.md) for the Bitcoin anchor and derivation.
