# hashstash

Hashstash is a proof-of-work blockchain with **permissionless governance**. Anyone can propose a payment or a change to a network setting. People decide together by trading two tokens, **hashes** and **stash**.

[hashstash.org](https://hashstash.org/) · [X](https://x.com/HashstashOrg) · [Telegram](https://t.me/HashstashOrg)

[Download full node](https://hashstash.org/node.html) · [Run from source](#run-it) · [Wallet](#the-wallet) · [Mining](#pointing-an-asic-at-it) · [Governance](#the-governance-cycle) · [API](#http-api)

**Why two tokens?** Would people pay more hashes for one stash if a proposal went ahead? Having a second token to spend lets people answer with real offers to trade. Anyone can verify those offers.

**Why save in stash if you can keep your hashes?** Governance is designed to select proposals that make **each stash worth more hashes**. A change that attracts new buyers could let you sell the stash you hold today for more hashes later.

Miners earn hashes for securing the chain. If they can do twice the work with the same electricity, they can expect to earn twice as many new hashes. That extra work creates no stash. The chain [schedules new stash](#scheduled-issuance) by time, and a successful proposal can issue extra stash to pay for itself. A proposal can still benefit existing holders if it attracts enough buyers for demand to outgrow supply. Hashes can be sent at any time, while selling stash requires a proposal market to settle.

**How does a proposal go to market?** People back proposals with hashes. The one that keeps the most backing gets two markets. In **Pass**, orders trade if the proposal goes ahead. In **Fail**, orders trade if it is rejected. The proposer sets one asking price for both when submitting the proposal.

**What can one price tell us?** Suppose you would pay up to 3 exahashes (EH) for one stash with the change and only 1 EH without it. At **2 EH per stash**, you bid only in Pass. If Pass were cheaper, you might simply be choosing the better deal. With the same price in both markets, your bid suggests the proposal is what makes 2 EH worth paying.

**How does the chain decide?** Anyone can bid hashes or offer stash in either market or both. Each market starts with the same scheduled amount of new stash. Pass adds extra stash to pay for the proposal. The chain checks whether bids cover everything for sale in each market at the common price.

If only Pass sells out, the orders suggest stash is worth more with the proposal, even after paying for it. Fail wins whenever it sells out, including ties. The result must hold for the full decision period.

**How does the proposer choose the price?** Before trading starts, the proposer estimates the highest price at which each market could sell all the stash on offer. If they expect Pass to support a higher price than Fail, they aim between those estimates. They have to account for the extra stash in Pass. A lower price means selling more stash to raise the same number of hashes.

In this example, buyers cover the entire sale at up to 1 EH per stash in Fail and 3 EH in Pass.

| Asking price per stash | Which markets sell out? | Result |
|---|---|---|
| 1 EH, too low | Both | Fail wins. |
| 2 EH, between the estimates | Only Pass | The proposal passes. |
| 4 EH, too high | Neither | No trades happen. |

**Where does the buyback fit in?** In addition to individual buyers, the chain bids for stash with hashes it collects. This [buyback](#the-buyback) places the same bid in both markets and burns the stash it buys. A proposal might increase future buybacks per stash, attract more people who want to hold stash, or both. The price can rise even if the buyback stays the same.

**Why not a stablecoin?** Some issuers can block transfers to or from particular addresses. [Circle’s USDC terms](https://www.circle.com/legal/usdc-terms) describe this power. If proposal markets required that stablecoin, its issuer could keep someone from bidding. Even one missing bid could be enough to defeat a proposal.

**Why permissionless?** Both tokens live on the chain. Each order commits funds, so creating more addresses gives a trader no extra buying power. Every node can verify the orders and settle the winning trades without anyone approving voters, providing a dollar price or releasing the payment. This is a form of [mint futarchy](#the-governance-cycle).

- **Mining is Bitcoin's.** Double SHA-256 over the same 80-byte block header, handed to miners over Stratum v1. A Bitcoin ASIC mines this chain once it is pointed at a node. Two fields are filled in differently. A header names the block before it by that block's hash with the top 64 bits set to zero, because mining hardware refuses anything else at this difficulty. And the low bits of its version state the block time it was mined for. See [What the hardware insists on](#what-the-hardware-insists-on).
- **Mining creates hashes.** A block mints exactly the expected number of hashes needed to find it, so 10 expected hashes of work make 10 hashes. The hashes ever mined equal the total work in the chain, and the supply is that less what has been burned (see [Money](#money)). Anyone can transfer hashes, back proposals with them or bid for stash.
- **Proposal markets issue stash.** The chain starts with zero stash. Miners earn hashes. Buyers acquire newly issued stash in the market that settles each proposal, including proposals that fail. Stash changes hands only in these markets.
- **Governance decides one proposal at a time**, in the cycle below.
- **Accounts pay by size.** Each block charges for every byte of the account, including its [public memo](#account-memos). The memo expires first if the account runs short of hashes.
- **Fees are paid by size, and split between miners and the buyback.** A transaction pays for each of its bytes, and can carry a memo of any length a block has room for. Half of every fee goes to the miner and half to the buyback, to start with. The buyback, which also gets all the rent, buys and burns stash through governance.
- **Side systems** let Hashstash scale by handling activity off-chain. They can send fees to the buyback and request payouts through proposals. Future fees give traders a reason to support the payouts. Nodes can settle them without running the side system’s software.
- **Every block commits to the ledger state** with a Merkle root, so a balance can be proven from a block without replaying the chain.
- **Nodes form a network.** They pass blocks and transactions to each other, a new node catches up from the others, and all of them follow the branch with the most work.
- **The web wallet is a light client.** Use it [on the site](https://hashstash.org/#/wallet) or [save it as one HTML file](https://hashstash.org/light.html). It checks balances and live markets against block headers. A [separate signer](web/cold.html) holds the key. See [The wallet](#the-wallet).

## The governance cycle

**1. Competition.** While nothing is under consideration, anyone can enter a proposal and anyone can back any proposal with hashes. The proposal that has held the lead in backing for a set period is taken under consideration. Every other proposal is refunded and dropped, and no new one is taken until this one is decided: the block after the one that decides it takes proposals again. The competition starts with room for 10 proposals. Governance can change this number. When it is full, a new one gets in only with more backing than the least-backed one there, and that one is refunded and dropped.

**2. Consideration.** The selected proposal names a price in hashes per stash, an amount to raise and an instruction. Two conditional markets open at the same price. Each includes the same [scheduled issuance](#scheduled-issuance), fixed when trading opens.

| Market | Stash for sale | What settlement does |
|---|---|---|
| **Pass** (`mint`) | Scheduled stash + holder offers in Pass + extra stash to fund the proposal | Burns the scheduled proceeds, pays sellers and executes the instruction with the proposal raise |
| **Fail** (`nonmint`) | Scheduled stash + holder offers in Fail | Burns the scheduled proceeds and pays sellers. The proposal raises nothing and makes no rule changes. |

A market fills when bids, including the buyback, cover all its supply. **Fail wins if both fill.** Pass wins only when it fills and Fail does not. The leading outcome has to hold for the stability window. Each change restarts that window.

Only the winning market trades. The chain allocates stash to its bidders in proportion to their bids and returns unused collateral. If neither fills for the full window, the chain issues no stash, returns the traders' collateral and carries the entire scheduled amount into the next round. The buyback's unspent hashes burn in every outcome.

An instruction can pay the raised hashes to as many addresses as fit in the proposal, burn them, or both. Like any transaction, a proposal can carry a memo: bytes of its proposer's choosing, such as a few words, a whole text, or the hash of one kept somewhere else (see [Fees and memos](#fees-and-memos)). A node shows the memo with the proposal, and the chain does nothing with it. A proposal can also halve some of the chain's parameters or raise them by half: see [Parameters a proposal can change](#parameters-a-proposal-can-change).

**3. The buyback.** When the markets open, the selected proposal's backing joins the [buyback](#the-buyback). The buyback bids in both markets and burns any stash it acquires. If it buys the entire scheduled issue, that sale leaves no new stash in circulation.

### Scheduled issuance

The ledger starts by scheduling **1,000 stash per day** of governance time. It accrues as the clock advances, reaching 250 stash after six hours and exactly 1,000 after 86,400 seconds. The governance clock uses median block timestamps and counts at most ten block intervals per block. Mining difficulty and the number of proposals have no effect on the rate.

When trading opens, both markets offer the entire pending amount at the proposal’s price. It enters circulation only once, when a market settles. Stash that accrues during trading goes toward the next proposal. If neither market fills, the unsold amount joins that balance in full.

A proposer can set a lower price after a long gap. Selling 10,000 stash at 0.0005 EH each after ten days takes the same 5 EH as selling 1,000 stash at 0.005 EH each after one day. At the lower price, funding the same proposal also requires ten times as much extra stash in Pass.

Suppose 4 stash has accrued and the proposal would sell 1 extra stash at 2 EH per stash. With no holder offers, Pass needs bids for 5 stash and Fail needs bids for 4. Either sale burns 8 EH. Only Pass raises the extra 2 EH for the proposal. Holders can add offers to either market and receive the proceeds if that market settles.

The scheduled sale uses the proposal's exact price. Its proceeds round down to whole hashes, like a holder's sale. The ledger burns any rounding remainder separately. The proposer cannot redirect scheduled sale proceeds to a recipient.

## Account memos

An account can publish a short description, contact details or arbitrary bytes. Only the owner can set, replace or clear it. In **Wallet → Account memo**, enter text or hex starting with `0x`, then sign the update. Leaving the field empty clears it. Sending a payment with a transaction memo never changes either account’s public memo.

```sh
node src/cli.js setmemo --memo-text "Payouts every Friday"
node src/cli.js setmemo --memo 00ff
node src/cli.js setmemo --memo-file ./memo.txt
node src/cli.js setmemo --clear
```

Every update pays the usual transaction fee. The signed transaction must fit in a block. At launch that leaves up to **15,774 bytes** for an account memo. Replacing or clearing it changes the live account. Previous versions remain in the blocks that recorded them.

## Rent

**Rent per block = account size in bytes × rent per byte.** All rent goes to the buyback. Governance can change the rate per byte.

The chain counts the exact bytes of the account’s state-tree key and value. That includes the address and its tag, the signed balance and rent checkpoint, stash, nonce, birth block and memo. Each memo byte adds exactly one byte. The balances use variable-length integers, so receiving a payment can also change the size.

- **An unaffordable memo expires first.** When hashes fall short, the chain clears the memo and charges only for the remaining bytes that block.
- **An account without stash is deleted in the block its hashes no longer cover the rent.** The remaining hashes go to the buyback. The ledger removes the account record, including its nonce.
- **Stash keeps an account open while rent accrues.** Rent continues to accrue after the account runs out of hashes. Incoming hashes pay the debt first. The rest becomes spendable.
- **Rent sales require a price check.** When trading opens, the ledger checks whether the buyback alone could buy all the scheduled stash. If it could, each account that owes rent offers enough stash in Pass to cover its debt at that price, up to its balance. If it could not, the debt carries forward without a forced sale in this round.
- **Why this condition matters.** A shortage of bids for scheduled stash can leave Fail unfilled even if nobody volunteered to sell. Requiring the buyback to cover scheduled supply before forcing a sale means that, for the sale to execute, holders must also have offered more stash in Fail than the remaining bids could absorb. If Pass loses, the forced offers return to the accounts.
- **An account that has sold all its stash and still cannot pay is deleted.** It holds nothing by then. Stash on offer counts as stash the account holds, so it is not deleted while a sale is still open.
- **Hashes backing a proposal or locked in an order pay no rent.** They are not in an account. When they are released they are credited to the address, which creates the account again if it is gone.
- **An address can be funded again later.** That is a new account. Every transaction carries the number of the block in which its sender's account was created, so nothing signed for the address's earlier life can be replayed. That number stays the same for as long as the account lives, so it sets no deadline for a signed transaction.

### How rent is collected

Each block adds its rate to a running total of hashes per byte. Whenever an account changes, the ledger records its balance and the total at that moment. Subtracting the subsequent increase times the stored size gives the current balance. A negative balance is rent owed.

At 2 hashes per byte, a 60-byte account pays 120 hashes per block. Adding 100 bytes raises the bill to 320 hashes per block if the other fields keep their size. A rate change affects only future charges.

The node tracks the total paying size and orders accounts by when they run out. It only needs to inspect accounts that come due. Rent runs before transactions, so a new account or an edit affects the bill starting with the next block.

Three things to know as a holder:

- **Keep some hashes in an account that holds stash.** `node src/cli.js balance` shows how many blocks of rent your hashes cover, or what the account owes once they have run out.
- **Incoming hashes pay unpaid rent first.** This includes transfers, mining rewards, refunds and proceeds from stash sales.
- **A forced sale can execute only in Pass.** Paying the rent before a proposal is taken up avoids a forced offer. Until the debt is paid it keeps growing with each block.

## The buyback

The buyback is an automatic buyer in both proposal markets. At opening, the chain calculates how much stash the collected hashes can buy at the proposer’s price. It places that bid in both markets alongside other buyers. Only the winning market can spend those hashes.

For example, 6 EH at 2 EH per stash puts a bid for 3 stash in each market. If the winning market issues 5 new stash and the buyback receives all 3 it bid for, it burns those 3 and only 2 new stash remain in circulation. If buyers bid for more stash than is available, the buyback gets a proportional allocation like any other buyer.

Buyers may favor a proposal if they expect higher future buybacks per stash, even after the extra issuance. Demand from new holders can also raise the price on its own.

- Every transaction fee is split between the miner of its block and the buyback: half each to start with. A proposal can move that split (see [Parameters a proposal can change](#parameters-a-proposal-can-change)).
- All rent goes into the buyback. Miners also keep the block reward.
- Anyone can pay hashes straight into the buyback: `node src/cli.js buyback <amount>`. The whole amount goes there, where a fee would be split with the miner.
- When a proposal is taken under consideration, its backing is added to the buyback.
- The chain burns the stash the buyback receives and any hashes left unspent from that round. If neither market settles, the entire committed amount burns as hashes.
- Hashes collected after the markets open go toward the next proposal.

More scheduled stash makes either market harder to fill. A larger buyback makes it easier. Operators can send side system fees, project profits or investment returns to the buyback.

## Fees and memos

- **Fees depend on transaction size.** The minimum starts at 5 TH (0.000005 EH) per byte. A plain transfer of 241 bytes costs at least 0.001205 EH. A bid of 258 bytes costs at least 0.00129 EH in fees. Only a proposal can change the rate.
- **Any transaction can carry a memo**: bytes of its sender's choosing. It is part of what is signed, and each of its bytes pays the fee like any other byte of the transaction.
- **A memo can be as long as a block has room for.** With the initial 16,384-byte blocks, a node accepts a transfer with up to 15,738 bytes of memo. If a memo exceeds the limit, the node reports how many bytes will fit.
- **Only a signed `setmemo` update changes an account memo.** The current value is covered by the account proof. A proposal’s memo stays with its proposal, committed by its transaction ID. Other memos remain in their transactions.

On the command line, anything that sends a transaction takes `--memo-text <words>`, `--memo <hex>` or `--memo-file <file>`. On the site, the forms that send hashes, pay into the buyback and enter a proposal have a memo field: the words typed, without the blanks and line ends before and after them, or `0x` and hex for bytes. Wherever a memo is shown it stands as words in quotes if its bytes read as words, and as hex if they do not. They read as words when they are text and every character of it is one a reader sees: a memo holding anything else (a control character, one that changes the direction of writing, one a screen leaves out) is shown as hex, so that a memo shown as words shows all there is of it. A line end inside the words is the one exception: the site and the wallet show such a memo as words, with its lines, and the command line, which prints a memo on one line, shows it as hex.

How long a transaction is:

| | Bytes |
|---|---|
| Set or clear an account memo | 205 |
| Payment into the buyback | 221 |
| Transfer | 241 |
| Backing a proposal | 257 |
| Bid, offer | 258 |
| Proposal | 271 plus 36 per payment and 2 per parameter step. Add 2 bytes for 253–65,535 payments or 4 bytes for 65,536 and above. |
| Memo | its own length, and 2 more once it is longer than 252 bytes, 4 more once it is longer than 65,535 |

171 of every transaction's bytes are its public key and its signature.

The payment count uses canonical CompactSize encoding. The node reserves 400 bytes for block overhead, then includes each signed transaction and its CompactSize length. The launch template can include a proposal with **436 payments** and no memo or parameter steps. There is no separate recipient limit. A longer memo or other transactions leave less room.

## Parameters a proposal can change

Ten parameters can change through proposals. An instruction can carry steps that move them. A step does one of two things to a number: **halve** it, or raise it by half (**up**).

| Name | What it is | Stays between |
|---|---|---|
| `stash` | scheduled issuance per day of governance time | 0 to 86,400 × (2^128 − 1) atomic units of stash per day |
| `rent` | hashes per account byte per block | 1 hash and up |
| `fee` | minimum fee for each byte of a transaction | 1 hash and up |
| `backing` | minimum backing of a new proposal | 1 hash and up |
| `lead` | the lead period: how long a proposal must lead the competition to be taken up, in block times | 1 block time and 2^32 - 1 block times |
| `window` | the stability window: how long a leading outcome must hold to lock in, in block times | 1 block time and 2^32 - 1 block times |
| `miners` | the miners' part of every transaction fee, against the buyback's part | from 2^128 : 1 to 1 : 2^128 |
| `blocktime` | seconds between blocks that the difficulty aims for | 1 second and 8,191 seconds |
| `blocksize` | the most bytes a block may have | 676 bytes to 2^32 − 1 bytes |
| `candidates` | proposals competing for consideration at once | 1 to 2^32 − 1 |

The two kinds of step do not undo each other: half of one and a half is three quarters. So between them they can take a number as close as anyone likes to any value in its range. From 1, the reachable values are 1/2, 3/4, 3/8, 9/16, 27/32 and so on. The chain stores how many times each number has been raised and how many times halved, and works the number out from its starting value each time, so no rounding is carried from one step to the next.

- A passing proposal applies its steps after settlement. A rejected proposal leaves parameters unchanged.
- One step per parameter per proposal.
- A step that would take a number out of its range changes nothing, and the rest of the proposal stands. The same goes for a parameter that is switched off.
- From the starting rate of 1,000 stash per day, `--halve stash` sets the rate to 500 per day and `--up stash` sets it to 1,500 per day. The next block accrues at the new rate. A rate change leaves all previously accrued stash intact.
- Rent, fees and backing each have a maximum of 2^128 − 1 hashes. The equivalent limit on scheduled issuance is 2^128 − 1 atomic units of stash per second. The lead period and stability window each span a whole number of block times. The block time has to fit in the header. The chain counts each parameter's raises and halvings separately up to 2^32 − 1. Further steps in that direction have no effect.
- The fee split is a ratio, miners : buyback. It starts at 1 : 1, half each. Raising `miners` by half makes it 3 : 2, three fifths to miners. Halving it makes it 1 : 2, one third. No step sets a side to nothing, but the miner's part is rounded down, so far enough to one side it comes to nothing all the same: halved 55 times, the miners' part of a 0.03 EH fee is less than one hash.
- The block time is the gap between blocks that the difficulty steers toward. Each block's header states the block time it was mined for (see [What the hardware insists on](#what-the-hardware-insists-on)), so a chain of headers can be checked without the ledger; the ledger then confirms every header stated the right one. The lead period and the stability window are each so many block times, so they get shorter or longer in minutes with it.
- A block must always have room for a proposal to raise the size again. Its minimum is the 400-byte reserve plus a 273-byte proposal with a single `blocksize` step and its 3-byte length prefix. The upper bound comes from the four-byte length in the peer protocol and block files. There is no separate 32 MiB rule. Raising the limit does not provision more memory, processing time or bandwidth on existing nodes.
- The `candidates` limit applies to the next competition. A full competition still admits a proposal with more backing than the weakest entry and refunds the displaced backers. One proposal at a time goes to trading.

Governance can raise rent if dust accounts pile up or lower it if active accounts keep running out of hashes.

## Run it

**[Download the full node](https://hashstash.org/node.html)** for Windows or Linux x64. [Verify](https://hashstash.org/verify.html) and extract the archive. Open `Hashstash.exe` on Windows or run `./Hashstash` on Linux. It opens [your dashboard](http://127.0.0.1:8442/), connects to both public peers and validates the chain. The wallet reads from your node. Closing the tab leaves the node running. Choose **Stop node** in the footer to quit.

The app keeps the chain and mining settings in `%LOCALAPPDATA%\Hashstash\FullNode\launch-981360` on Windows or `$XDG_DATA_HOME/hashstash/launch-981360` (normally `~/.local/share/hashstash/launch-981360`) on Linux.

**From source**, use Node.js 22 or newer. There are no packages to install. The chain ID shown by `/status` is `ea399d56363244f09feaa028cb231a5a8eeafd4bf49072b29653bcd3fa6216e1`. Hashstash uses the hash and timestamp of [Bitcoin block 981,360](https://mempool.space/block/0000000000000000000013fa47420b123dd099268e7867eafbecd0bd0e36ecea). The [genesis commitment](GENESIS.md) and its [derivation script](scripts/derive-genesis.mjs) were [published before that block](https://github.com/top-type/Hashstash/pull/5).

**Upgrading to v0.2.6.** Stop the old node, extract the new app into a fresh folder and download the new light wallet. The desktop app and CLI use a fresh chain directory by default. If you set `--data`, choose an empty directory. Mining access starts on this computer only. Reconfigure any remote miners and custom wallet endpoints. Public addresses and the cold wallet still work. Balances and transactions from earlier networks do not carry over. Prepare new signing requests.

Join both public peers, [New Jersey](https://hashstash.org/) and [Amsterdam](https://45.76.33.157/). Each uses port 8443. Both are operated by this project. The default data directory is `data/launch-981360`. Keep the same directory and peer settings when you restart.

```
npm start -- --peer hashstash.org:8443 --peer 45.76.33.157:8443
```

To check that two nodes agree, compare their chain IDs, then compare the tip hash and state root at the same height. [New Jersey status](https://hashstash.org/api/status) · [Amsterdam status](https://45.76.33.157/api/status)

To start a standalone node instead, run the commands below. Omit the wallet command if you already have an address or use an offline wallet.

```
node src/cli.js wallet new
node src/cli.js node --data data/launch-981360
```

Then, in a second terminal:

```
node src/cli.js status
node src/cli.js balance
```

`node src/cli.js help` lists every command. The node also serves the site: open `http://127.0.0.1:8442/`.

### Before the first sale

- **The launch estimate is 50 EH of work per day** at a combined 578.7 TH/s. The initial difficulty targets one block per minute with a reward of about 0.03472 EH before fees. See [Pointing an ASIC at it](#pointing-an-asic-at-it). The CPU miner in `node src/cli.js mine` is practical only at the lower difficulties used by the tests and preview.
- **Stash starts at zero.** Anyone with hashes can back a proposal or bid once trading opens. A bidder in Fail can acquire scheduled stash even if the proposal is rejected.

**Example first proposal.** The first sale needs a proposal, and its author chooses the price. At **0.005 EH per stash**, a proposal to raise and burn 0.005 EH would add 1 stash to Pass. This example makes no payments or rule changes.

| First markets open after | Scheduled stash | Bids needed in Fail | Bids needed in Pass |
|---|---:|---:|---:|
| 6 hours of governance time | 250 | 1.25 EH | 1.255 EH |
| 24 hours of governance time | 1,000 | 5 EH | 5.005 EH |

The totals include the buyback. Anyone can submit the first proposal. To open trading at hour 24, a proposal needs to take the lead at hour 18 and hold it for six hours. Once trading starts, an outcome must lead for 24 hours to settle.

**Plan continuous mining.** At the launch settings the first settlement needs about 30 hours of governance time from the moment a proposal takes the lead. A change in the leading outcome restarts the 24-hour window. The initial plan allows 72 hours at about 579 TH/s. Arrange continued coverage before that ends. Without new blocks the governance clock stops.

A non-miner can receive hashes from a miner or another holder by sharing a public address. Wait for the transfer to confirm. At the initial difficulty, the minimum backing is about 0.03473 EH when rounded up. Check the current minimum in `status` and allow for the fee as well. The first block alone cannot cover both.

The `propose` and `bid` commands below submit real transactions. Check the proposal number and terms before bidding.

```
node src/cli.js propose --raise 0.005 --price 0.005 --burn 0.005 --backing 0.04
node src/cli.js proposal 1
node src/cli.js bid 1 pass --stash 10
node src/cli.js bid 1 fail --stash 10
```

At the example price the two bids share a 0.05 EH lock. Each bid costs 0.00129 EH in fees at launch. Neither bid can be withdrawn. These sample bids alone leave both markets short in the six-hour example. Check the remaining amount on the live proposal. Only the winning market settles.

To check the code without waiting for blocks:

```
npm test        # the test suite, including real Bitcoin block and Stratum data
npm run demo    # a throwaway chain with both settlement outcomes and a ledger audit
npm test -- --test-name-pattern="three simulated days" test/p2p.test.js
```

The demo mines its first block through Stratum on loopback. It then advances the chain one block at a time, checks each submitted transaction against its block on the active chain and accounts for the rent charged while bids are open.

The three-day test runs on three local nodes with simulated block times, CPU-sized work and lower fees. One node disconnects when the markets open, misses the entire auction and catches up afterward. All three must agree on the settlement, pending issuance and state root.

Back up the data folder before upgrading. Blocks made under incompatible consensus rules require a separate data folder. If the node reports corruption, preserve the original and investigate a copy.

## Running several nodes

Every node listens for other nodes on port 8443. Tell a node about another one with `--peer`, and it connects and stays connected:

```
node src/cli.js node --data data/launch-981360 --peer HOST:8443
```

For DNS discovery, use `npm start -- --seed seed.example.org` with a real DNS name you trust. Operators can publish several nodes as A and AAAA records. Names are looked up at startup and roughly once per minute. Each name can include a port, which defaults to 8443. You can supply up to eight names. At most eight discovered connections are opened at once. Only public addresses are used. Use `--peer` for a private address. Explicit peers are retried independently.

The default has no preset peers. With zero peers, the node may mine alone and has no way to compare its chain to others. Before joining an existing network, compare the chain ID, block hash and state root at a common height with independent operators. A node can report that it has finished syncing while disconnected.

A second node on the same machine needs its own data folder and ports:

```
node src/cli.js node --data data-second --api-port 8452 --stratum-port 3343 --p2p-port 8453 --peer 127.0.0.1:8443
```

`--peer` can be given several times. A node only accepts connections from this machine unless you start it with `--p2p-host 0.0.0.0`. `node src/cli.js peers` lists the nodes it is connected to, and `status` shows how many there are and whether it is still catching up.

How nodes agree:

- **The chain is the branch with the most work.** A node keeps every block it has checked, on whatever branch, and follows the one with the most total work. To take over, another branch has to be ahead by more than half a block's work (half the work of the last block of either branch, whichever is the lighter); short of that the node stays with the branch it saw first. The reason is that a block's difficulty follows from the date of the block before it: a branch whose blocks are dated early has slightly harder blocks, and two of them outweigh two honest ones. Without the margin, someone withholding blocks would only have to match the chain's length to replace it. With it they have to bring a block more, as on Bitcoin. This is how a node chooses, not a rule a block can break.
- **Switching branches.** When another branch gets ahead, the node switches to it. Its ledger becomes exactly what running that branch from the first block gives, and what the dropped blocks decided (proposals and all) is replaced by what the new ones decided. Transactions from the dropped blocks wait for a block again. Connected miners are told to drop their work and start on the new tip.
- **Headers first.** A header is small and proves the work behind it. A node that is behind asks for headers, then for the blocks of the header chain with the most work, a few at a time and never more than fit in one answer. It never downloads or runs blocks for a branch that could not win. It asks a peer from the last header that peer gave it, and goes on until an answer brings nothing, so it finds its way along a chain that is not its own. Headers are only ever an answer to that question.
- **New blocks are passed on at once**, whole to nodes that have the block before, as a header (a `tip` message) to nodes further behind. Transactions are passed on as they arrive.
- **Deep forks.** If a fork outgrows the header cache before it overtakes the local chain, the node scans forward from the last fully checked block on that branch. It checks each header and keeps a digest for each page of up to 2,000 headers. Once the fork proves more work, the node fetches each page again and checks its digest before asking for the blocks. It still validates every block before switching.
- **If a source disconnects**, the node continues with the strongest branch available from the remaining peers. Each peer has its own place in the header download. A returning peer can supply blocks for headers already seen. Only fully checked blocks can change the active chain.
- **Nothing a peer sends is trusted.** Proof of work is checked before anything else: a block's header is looked at before its body is read, and a body cannot list more transactions than it has bytes for. Message sizes are capped, a new block may be no bigger than the block size in force, and nothing is waited for from a peer that has not said hello. A peer that sends an invalid block or header, or headers nobody asked for, or does not send what it announced, is disconnected.
- **A transaction's signature is checked last.** It is what costs the most to check, so everything else about a transaction is looked at first: whether it can be read, its nonce, its fee, what it asks for. One that fails there has cost next to nothing, and it may have been in order where it came from, so the peer that sent it stays. A peer that sends one that cannot be read, or one in order in everything but its signature, is disconnected.
- **A node's memory is not a peer's to fill.** A message has a minute and a half to arrive in full. Answers a peer does not read are queued up to a little over eight megabytes (one answer and two blocks of the size in force), and then the peer is let go. Of the headers that have no block and are not on the way to the header with the most work, a node keeps 50,000 or so: the ones with the most work behind them. The chain's own headers are kept in memory, so a question for headers is answered without a read from disk, and one at a time: a peer that asks again before its last answer has gone out is disconnected.
- **A place goes to whoever is of use.** A node has 32 places for nodes that call it, and its mining server has 2,000 for miners. One address holds a quarter of them at most. When every place is taken, a new caller is let in and the one that has been of least use makes way. Of use is a node that sent a block or a transaction this node did not have, and a miner that sent a share. One that never was goes before any that was; among those, the address that holds the most places gives one up, so an address that fills its quarter and does nothing pushes out its own; and when all have been of use, the one whose last time is longest ago goes.

A block's body is checked by running it on the ledger its parent produced. The node keeps the ledgers of the 16 blocks it checked last at hand for that, on whatever branch they are. A block whose parent's ledger is not among them needs it rebuilt by replaying blocks, which the node only does once that block's branch has shown more work than its own chain.

The same test decides whether a block that a peer sends unasked is looked at. One that builds on the tip, or on a branch close behind (more work than the chain had 16 blocks ago, and the ledger before the block still at hand), is run and stored at once. Any other is kept as a header until its branch has the most work. The reason is that a branch sets its own dates, and the difficulty schedule counts from each branch's own first block: a branch that claims to have stood still since the chain began can make its later blocks for almost nothing. Such blocks are valid, and they never add up to more work than the real chain, so a node does not run them or write them to disk.

A block's body is matched to its header by the merkle root of its transactions. Two bodies can have the same root: one that repeats a transaction, or one that passes off two transaction ids side by side (64 bytes) as a transaction. Neither is the block's body. A node refuses both without holding it against the block, so a tampered copy cannot turn a node against the real one.

## The site

Each node serves [web](web) alongside its API at `http://127.0.0.1:8442/` by default. The site loads its assets from the node.

- **Overview** shows circulating hashes, stash supply, pending issuance, the next buyback, current proposals and recent blocks. Select the introduction to play the [video](https://hashstash.org/intro.mp4) with optional [captions](https://hashstash.org/intro.vtt).
- **Wallet** watches a public address. Check available and locked balances, edit the [public account memo](#account-memos), prepare a transfer or open the [wallet](#the-wallet). **Stop watching** clears the saved address. Expand **Account details & advanced actions** to pay into the buyback or broadcast a signed transaction.
- **Governance** lets you propose a change or back a candidate. When trading opens, compare the Pass and Fail orders, check how much your order would lock and submit a bid or offer. Under **Past decisions**, expand a proposal to inspect its settlement.
- **Explorer** finds a block by height or hash, a transaction by ID or an account by address.
- **Mine** shows connection settings for a Bitcoin ASIC, live statistics for a payout address and network history.

Explorer and Mine show hashrate and difficulty over the last 20, 50 or 90 blocks. Drag on a chart or use the arrow keys to inspect the same block on both charts. Each hashrate estimate uses up to ten preceding block intervals. A gap means no positive elapsed time was available.

The site honors reduced motion settings. It serves two Latin variable fonts from [web/fonts](web/fonts), [Inter](web/fonts/inter-LICENSE.txt) from Fontsource 5.3.2 and [Space Grotesk](web/fonts/space-grotesk-LICENSE.txt) from Fontsource 5.3.1. Both ship under the SIL Open Font License. The downloadable light wallet includes the fonts and their licenses. The cold wallet uses system fonts.

For a local preview, run `npm run preview` and open `http://127.0.0.1:18442/`. This starts a temporary chain in memory, with a CPU miner and a public test address. It uses different parameters from the launch network.

<a id="the-cold-wallet"></a>

### The wallet

**Watch online. Sign offline.** We designed the [web wallet](https://hashstash.org/#/wallet) to use a separate signer so your private key can stay offline. Other wallets can prepare and sign transactions in the same app. If you already have an address, go straight to step 2.

1. **Create your address.** Select **Download cold wallet**. Transfer the file to a dedicated offline computer, [verify the signed checksum](RELEASING.md#verify-a-download) and open it. Enter a long, unpredictable passphrase. Your `hash1…` address appears automatically. Back up the passphrase offline, then retype it and check that the full address matches.
2. **Watch your address.** Bring only the public address back to the light wallet. Paste it into **Public address** and select **Watch address**. You can now share the address to receive hashes, check your balance and prepare transactions. The account appears on the blockchain when it first receives funds. No registration is needed.

To send a payment, prepare it in the light wallet and take the unsigned request to the cold wallet. Check the recipient, amount and fee on the offline screen before signing. Bring the signed reply back to the light wallet to broadcast it. Even if someone takes over the online computer, the public address and signed reply alone cannot authorize a different payment.

**Save app locally** downloads [light.html](https://hashstash.org/light.html). Open the file in a browser on a connected computer. It includes the wallet, network overview, governance and explorer. It contacts only your selected nodes for data and broadcasts. The intro video, mining setup and external links stay on the website. The file contains no personal keys, watched addresses or settings.

**Verify downloads before opening them.** Starting with v0.2.3, look for `SHA256SUMS`, `SHA256SUMS.sig` and `hashstash-release.pub` on the [release page](https://github.com/top-type/Hashstash/releases). Check the key fingerprint independently of GitHub, verify the signature, then compare your file with its signed entry. Follow the [verification guide](https://hashstash.org/verify.html) or the [manual steps](RELEASING.md#verify-a-download). From v0.2.5 the signed manifest covers both wallets, both full node downloads and the named source archive. It does not authenticate a live browser tab.

The hashes below describe this checkout. Use the signed manifest for your specific release. A development build can differ from the signed download even when the footer shows the same version.

**Light wallet SHA-256** is `91dea766e459c9e7948b711dccc26af8fdfb4f5f0dba48187641d0218bcf0a56`. Check the saved file with `sha256sum light.html` or `Get-FileHash -Algorithm SHA256 .\light.html`. To reproduce it from this checkout run `node scripts/build-light.js` after building the cold wallet.

**Wallet nodes** shows the selected servers. The public site and saved wallet start with New Jersey and Amsterdam. Both are operated by this project. A self-hosted site starts with its own node. Enter one HTTPS origin per line or use a local node at `http://127.0.0.1:8442`. A server that receives an address query can see that address. Signed replies go to the selected nodes at the verified tip.

**Signing** takes place separately. The [cold wallet](web/cold.html) generates addresses and signs locally. The saved light wallet exports its embedded copy without contacting a server. This is the same file as the release’s `cold.html`, saved as `hashstash-cold-wallet.html`.

- **Download cold wallet** saves the signer as a single file. Transfer it to a dedicated computer that never connects to a network. Verify the file, then open it and choose a new passphrase that you use only there. Only your public address and signed replies go back to the online computer.
- **Open signer in browser** is available only on the website. It opens the hosted signer in a separate tab. You can receive and send real funds this way. Use only small amounts and a separate passphrase. Never enter your cold-storage passphrase here.

Disconnecting temporarily does not protect a passphrase from malware that records it and sends it later. The website tab keeps the online warning even if your connection drops. A downloaded copy shows the browser’s connection status, which cannot verify an air gap.

- **Which checksum to use.** Compare `hashstash-cold-wallet.html` with the signed entry for `cold.html`.
- **Its SHA-256** is `1753637d15d1c45ffd9009a8f7c584b31a000a43ff82f367f31047f3cc08d53a`. On the air-gapped computer, run the command for your system and compare all 64 characters. If they differ, stop before entering your passphrase.
  - Linux — `sha256sum hashstash-cold-wallet.html`
  - macOS — `shasum -a 256 hashstash-cold-wallet.html`
  - Windows — `certutil -hashfile hashstash-cold-wallet.html SHA256`
- **The wallet is a passphrase.** Choose a long, unpredictable passphrase and keep a backup offline. Anyone who guesses it has the key. The wallet derives the Ed448 key from the first 57 bytes of SHAKE256 of the exact UTF-8 text. Every character counts, including spaces and capitalization. The wallet itself does not save your passphrase.
- **Signing.** Review the transaction, fee, any new locks and estimated balance on the site. Keep the signing dialog open. Paste the request into the wallet tab or use **Save request** and **Open request** to take `hashstash-request.txt` to the air-gapped computer. Check the details and fee again in the wallet before signing. The wallet displays the memo separately and signs only for its own address.
- **Broadcasting.** Paste the signed reply into the dialog or transfer `hashstash-signed.txt` with **Save signed reply** and **Open signed reply**. Select **Broadcast**. Anyone holding that reply can broadcast it. The site checks the signed fields, sender, signature, chain, account and current minimum fee. Direct broadcast under advanced actions skips request matching.
- **Market orders.** A bid or offer needs the original signed proposal. The signer verifies its transaction ID and signature, then displays the terms, price in EH per stash and amount for a full fill. Buyer costs round up to a whole hash and seller proceeds round down. The fee is separate. Existing orders can reduce the additional collateral needed because the two markets share a lock. The light wallet checks that the proposal is open when you prepare the request and again before broadcasting the reply. The air-gapped signer cannot see the chain.

What travels between the two ([web/lib/offline.js](web/lib/offline.js)):

```
request   hashstash:tx:<base64url JSON containing chain, from and tx>
order     hashstash:order:<base64url JSON containing chain, from, tx and proposalHex>
answer    hashstash:signed:<the signed transaction as hex>
```

A request names addresses and whole-number amounts. The wallet builds the transaction from those fields and its own public key. For orders, the wallet requires `proposalHex`, the original signed proposal including its memo. This evidence travels with the request only. It adds no on-chain bytes or fees.

Run `node scripts/build-cold.js` to rebuild [web/cold.html](web/cold.html) from [cold](cold) and the shared JavaScript libraries. This also updates the SHA-256 above. The tests compare the file byte for byte with a fresh build and verify that the wallet and node produce identical signatures.

## Putting it on a server

[deploy](deploy) holds what a public node needs. [deploy/deploy.mjs](deploy/deploy.mjs) creates a server at Vultr and puts the project on it:

```
node deploy/deploy.mjs plans     # what servers cost
node deploy/deploy.mjs create    # create the server (this one costs money)
node deploy/deploy.mjs push      # install the release and verify the running chain ID
node deploy/deploy.mjs site      # after a change to the site only: copies web/ and leaves the node running, so miners stay connected
node deploy/deploy.mjs https     # once: a certificate for the server's address, and the site is served over https
node deploy/deploy.mjs open      # verify the chain ID and allow miners and peers on this server
node deploy/deploy.mjs status
node deploy/deploy.mjs check     # check chain progress, mining, peers and certificate expiry
node deploy/deploy.mjs logs
```

Before switching an existing server, preserve the previous installation and its data and run `node deploy/deploy.mjs close` if its mining and peer ports are open. The new service keeps its own chain ID and blocks in `/var/lib/hashstash-launch` and leaves `/var/lib/hashstash` alone. Deployment refuses a mismatched or unmarked nonempty launch directory. Use `node deploy/monitor.mjs id` to check the release ID offline. Miners connect on 3333 and other nodes on 8443 after `open`. This only controls access to this server. Anyone running the same release can produce blocks independently. nginx serves the site and passes `/api/` on to the node; the two calls that list miners and peers with their addresses are not published: nginx refuses them, and the node itself answers them only to a request addressed to its own machine. What goes up is `src`, `web`, the service and monitoring files in `deploy`, `package.json` and this file: no wallet, no chain data and no keys.

The site is on plain http, port 80, until `https` has been run. That gets it a certificate from Let's Encrypt for the server's address itself, so the server needs no domain name. From then on nginx serves the site over https on port 443, and port 80 only sends browsers there. Running it installs Certbot on the server, accepts Let's Encrypt's subscriber agreement and opens an account with them that has no email address. A certificate for an address lasts six days. Certbot gets the next one when half of that is left and has nginx read it; if that failed until the six days were over, browsers would warn about the site until it worked again. `status` shows how long the present one lasts.

Set persistent peer options in `/etc/default/hashstash`, for example `HASHSTASH_PEERS="--peer HOST:8443 --seed seed.example.org"` with the actual addresses, and restart the service with `sudo systemctl restart hashstash`. Run `sudo journalctl -u hashstash-monitor -p err` to read the local alerts. The timer runs once per minute. It checks the chain ID, the latest block time (15 minutes), locally observed mining activity, peers (at least one if configured), and the certificate served by nginx (24 hours to expiry). Before mining starts, set `HASHSTASH_WAIT_FOR_FIRST_BLOCK=1` to defer only the age and hashrate checks at height zero. Those checks run from block one. Remove the setting at launch to detect a return to genesis. Use `HASHSTASH_MIN_HPS=0` on a peer without a local miner. Adjust `HASHSTASH_MAX_TIP_AGE`, `HASHSTASH_MIN_HPS`, `HASHSTASH_MIN_PEERS` and `HASHSTASH_TLS_HOURS` in that file. Set a threshold to zero to disable that check. You can also forward these journal entries to your monitoring service.

### External monitoring and recovery

On each public server, the minute timer also runs [the public checks](scripts/watch-site.mjs) when configured in `/etc/default/hashstash` with these settings.

```sh
HASHSTASH_PEER_URL=https://45.76.33.157/
HASHSTASH_CHECK_STRATUM=1
HASHSTASH_MIN_HPS=0
```

The check visits [hashstash.org](https://hashstash.org/) in New Jersey and the Amsterdam peer over HTTPS, compares chain IDs, checks peers and certificate expiry, and compares tip hashes and state roots at equal heights. It reports a gap of six blocks or more. It checks both Stratum listeners by subscribing without authorizing a worker or submitting shares. Either server can be idle during failover, so the configuration above disables the local minimum and the public check requires at least 1 H/s **across the pair** after block one. After seeing a mined block it records a marker in `/var/lib/hashstash-monitor` so a return to height zero raises an alert even after a restart.

For independent Windows notifications, run `.\scripts\watch-desktop.ps1 -Install` from PowerShell in this checkout. The scheduled task checks both public sites and Stratum every minute while the computer is awake and you are signed in. It notifies you after three consecutive failures and once on recovery. Check the latest result in `%LOCALAPPDATA%\Hashstash\PublicWatch\desktop.json`. Use `-Check` for an immediate check or `-Uninstall` to remove the task. Keep this checkout in place while the task is installed.

The [GitHub Actions check](.github/workflows/live-check.yml) is a backup. It's scheduled every 15 minutes and can also run manually. Use the same peer URL in the repository variable `HASHSTASH_PEER_URL`. Set `HASHSTASH_REQUIRE_BLOCKS=1` after block one because GitHub runners have no persistent marker. Enable workflow failure notifications for the operator's GitHub account.

Keep a consistent off-host backup of `chain-id`, `blocks.dat` and, when present, `pending.dat`. Capture the corresponding `/status` JSON as `status.json`. Take the copy from a quiescent node or a filesystem snapshot and confirm the tip and queue did not change during capture. Run the following against the backup before relying on it.

```
node scripts/verify-recovery.js BACKUP_DIR BACKUP_DIR/status.json
```

The check replays a temporary copy without ledger caches. It compares the chain ID, height, tip, state root and queue length, and fails if recovery trims records. Save its JSON report alongside the backup and use the report as the second argument on later checks to verify pending transaction IDs and order too.

On any other Ubuntu server (x64), copy the folders `src`, `web` and `deploy` and the files `scripts/watch-site.mjs` and `package.json` to `/opt/hashstash`, keeping the same paths. Run `bash /opt/hashstash/deploy/install.sh` as root. `bash /opt/hashstash/deploy/https.sh <the server's address>` then gets the site its certificate, as `https` does above. Leave wallets, credentials and local deployment settings off the server. Every user of the server can read that folder.

## Pointing an ASIC at it

Use a Bitcoin ASIC with Stratum v1. Get a [public payout address](#the-wallet), open your miner’s pool settings and choose **failover**. The [Mine page](https://hashstash.org/#/mine) has copy buttons for these settings.

| Setting | Value |
|---|---|
| Pool 1 · New Jersey | `stratum+tcp://hashstash.org:3333` |
| Pool 2 · Amsterdam | `stratum+tcp://ams.hashstash.org:3333` |
| Username on both | Your public `hash1…` address, optionally followed by `.rigname` |
| Password on both | `x` |

Save both entries. The ASIC or rental provider switches to Amsterdam if New Jersey becomes unreachable. A miner configured with only one URL cannot switch. For hardware without DNS, use `144.202.10.107` and `45.76.33.157` respectively on the same port. Both nodes serve the same chain. Never enter your wallet passphrase in a miner.

**Check your connection.** On Mine, **Your miners** checks the address watched by the site. You can also enter a public address just for this page. It checks the mining servers selected in your wallet node settings. Anyone with the address can see the active worker count, estimated hashrate, accepted shares and latest accepted share time. Share counters reset on reconnect. **Blocks found** and **Total earned** cover all blocks paying that address on the active chain, including the miner’s share of fees. A reorganization updates both totals. Worker names and IPs stay private.

**Solo payouts.** Ordinary shares help the node estimate hashrate and adjust share difficulty. Only a block accepted on the active chain pays a reward. Verify that your first block credits your address with the full work reward in hashes plus the miner’s share of fees. Compare the block hash and state root on both nodes. Miners can bid for stash on the same terms as any other buyer.

**Your own node.** The [full node app](https://hashstash.org/node.html) starts with Stratum limited to this computer. Running a node alone does not mine. After sync, open **Mine**, select **Local network**, choose the address on the ASIC’s network and save. Copy the displayed pool URL into the ASIC. New Jersey is an optional backup. For remote rigs choose **Public internet**, enter your public IPv4 and forward only TCP 3333 to the node. Anyone who can reach that port can use its mining server. The optional connection test asks New Jersey to subscribe back to the same public IPv4 on 3333. Leave the dashboard on loopback.

**From the command line**, run `node src/cli.js node --data data/launch-981360 --peer HOST:8443 --stratum-host LAN_IP`. Replace HOST with a running peer and LAN_IP with your node's address on the miner's network. Use `stratum+tcp://LAN_IP:3333` as the pool URL. A rented rig needs a publicly reachable endpoint.

The server supports version rolling (ASICBoost), variable share difficulty, `mining.suggest_difficulty`, and `d=<difficulty>` in the password. The share difficulty it sends is always a whole number of at least 1, and never harder than a block. A rented rig arrives through the rental market's proxy, which may pass on the rig's rolled version bits without asking for version rolling itself; those shares are accepted too.

### What the hardware insists on

A miner looks at the "previous block hash" of a job before it works on it. Whatsminer firmware (btminer 4.9.2, measured on a rented rig) works on a job only if the top 64 bits of that hash are zero. Given any other job it says nothing, keeps hashing the last job it accepted, and reconnects after 90 seconds. A difficulty of 2^32 times the easiest difficulty guarantees those bits are zero, about 300 PH/s for a one-minute block. This chain starts at about 1/530 of that difficulty, and its genesis block was never mined at all.

So a header does not carry the whole hash of the block before it. It carries that hash with the top 64 bits set to zero: the lower 192 bits, which still pin the block down. The rule is the same for every block, the genesis block included. A block's own hash, the one shown in the explorer and the one that must meet the target, is still the whole 256 bits. If two blocks ever had the same lower 192 bits, a node would keep the first it saw and refuse the second.

The header's version field carries one more thing. Its low 13 bits state the block time the block was mined for, in seconds: 60 to begin with. Governance sets the block time, and only the ledger knows what governance has decided; stating it in the header is what lets the difficulty of a run of headers be checked from the headers alone. Miners roll other bits of the version (the mask is `1fffe000`) and leave these alone.

Everything else about the job passed the same test on that rig unchanged: the height written the short way, coinbase outputs of zero, this chain's difficulty bits, no merkle branches, one-character job ids.

### Planning a rental

Run `node deploy/rigs.mjs plan` offline to see the initial coverage, expected block interval and settlement timing. Add `--hours N --th RATE` to try a different plan. This command needs no account or keys. It never books or renews a rental.

For MiningRigRentals, [deploy/rigs.mjs](deploy/rigs.mjs) uses the following account commands. The examples use the server IP so that `profile` can find the saved destination by its exact address. Check the payout address against your offline wallet before saving it.

```
node deploy/rigs.mjs list    # defaults to 550–620 TH/s for 72 hours
node deploy/rigs.mjs profile --host 144.202.10.107 --backup-host 45.76.33.157 --port 3333 --address <hash1...>
node deploy/rigs.mjs profile  # review the saved destination and payout
node deploy/rigs.mjs rent --hours 72 --host 144.202.10.107 --backup-host 45.76.33.157 --port 3333 --address <hash1...> --max-btc <budget>
node deploy/rigs.mjs watch   # check delivery on active rentals
```

Use the same `--backup-host` in both commands. The backup shares the primary’s port and payout address. Adding the backup leaves the existing primary’s share difficulty intact. Saving a new payout address updates both entries. For a single-pool profile, omit `--backup-host` from both commands.

`rent` spends bitcoin only after you type `RENT` in an interactive terminal. It requires explicit hours, destination, payout and a BTC budget for that rental. It checks the order, destination and payout of every pool in the saved profile, calculates a ceiling including rate rounding, and rechecks the terms before submitting. The [provider API](https://www.miningrigrentals.com/apidocv2) accepts a unit-rate limit. The tool enforces the total budget locally against the quote and checks the receipt. A rig number after `rent` selects that rig. Arrange a handoff before expiry if other miners have yet to join.

The market judges a rig by its shares and wants one every 10 to 60 seconds. The server aims for one every 20 seconds by itself; `--difficulty` is where a rig starts, and about 4,650 times its TH/s is right (524288 for a rig of around 100 TH/s).

What has been verified: header hashing against Bitcoin's genesis block and block 1; job and share encoding against the example in the original Stratum documentation; the full connect-mine-submit path over TCP with the included CPU miner; and, on the live server, MiningRigRentals' own pool test from its servers in Europe and the United States (connect, subscribe, authorise, difficulty, work). On 2026-11-29 a rented Whatsminer (btminer 4.9.2, about 98 TH/s, arriving through MiningRigRentals' proxy) mined block 1 on the live server and went on to the job built on it. Before that the same rig was sent the job shape at heights 1, 2, 127, 128, 300, 40,000 and 70,000 from a test endpoint and worked on every one. On 2026-12-02 the chain was started again from its first block with the block time stated in the header, and the same rig found the new block 1 two minutes after the node came up: it works on jobs whose version states the block time in its low bits. The December 13, 2026 restart used the earlier miner-stash rules. The current chain uses scheduled stash issuance. On 2026-12-10 a rented Whatsminer of about 130 TH/s mined more than 450 blocks in seven hours, about one a minute, and in the three days after that, on the chain before the last restart, the same rig mined more than 3,500 blocks. On December 18, 2026 UTC, the launch node accepted shares from miners identifying themselves as Antminer S21 units.

## Money

| | Hashes | Stash |
|---|---|---|
| In proposal markets | buyers bid hashes | sellers offer stash |
| Created by | mining, one per expected hash | scheduled sales on either outcome, plus extra issuance for a passing proposal |
| Changes hands by | transfers, and the two markets of a proposal | the two markets of a proposal only: holders offer, buyers bid |
| Destroyed by | scheduled sale proceeds, instructions that burn, unused buyback hashes and settlement rounding | the buyback burns what it buys |

Rent and fees destroy nothing by themselves. Rent and the buyback's part of every fee collect in the buyback, where they wait for the next proposal that is taken up.

One exahash (EH) is 10^18 hashes. A rig working at 100 TH/s for a day performs 8.64 EH of work. Mining income depends on which blocks the miner finds. One stash also has 10^18 atomic units. The site, the wallet and the command line accept decimal amounts such as `1.5`. The ledger, API and proofs count whole atomic units.

## Ledger and state commitment

The ledger is account-based, not UTXO: each account id maps to its level (which gives its hashes), its stash, a nonce and the block it was created in.

- **Transactions** are committed the way Bitcoin does it: the header's merkle root covers the coinbase and every transaction. That is what miners hash.
- **State** is committed by a sparse Merkle tree over everything in the ledger that a rule reads: every account, the competing proposals and who backs them, the open proposal with its scheduled sale and every order in both markets, and the ledger totals (supply, pending stash, the rent charged so far, the buyback, the governed parameters). Two things are in the ledger only to be shown, and no leaf holds them: a proposal's memo, and the list of who backed the proposal under consideration.
- **Where the root lives:** in a second output of each block's coinbase, the way Bitcoin carries its witness commitment. The 80-byte header keeps Bitcoin's layout.
- **Which state:** each block carries the root of the state it produces, the miner's own reward included. A block whose root does not match is rejected.

How the tree works:

- **Every leaf has a fixed place**, given by the bits of SHA-256 of its key: 0 goes left, 1 goes right. An empty branch has a fixed hash, and a branch holding one leaf is just that leaf, so the tree is only as deep as the number of leaves demands. Its shape depends only on what is in it, never on the order things happened.
- **A block rehashes only what it touches.** Changing a leaf changes the hashes between it and the root; every other branch is reused. Ordinary rent advances the meter in the totals leaf. Expiring a memo or deleting an account also updates that account’s leaf.
- **Old versions stay valid.** Nodes are never modified; a new root points at the untouched branches of the old one.
- **Every miner gets its own root cheaply.** The node works out the state all miners share once per job, and each miner's reward moves a single leaf (and the totals with it, when the miner owed rent and the reward pays it).

To check a balance against the latest block:

```
node src/cli.js proof            # your balances as of the latest block
node src/cli.js proof <address>  # anyone's, including proof that an address has no account
```

The command line fetches the account, its Merkle proof, the ledger totals with their own Merkle proof, and the tip block's header and coinbase. It verifies all of it itself, including the block's proof of work, and it refuses a header that asks for less work than the easiest block the chain allows, and a proof for another address than the one it asked about.

What that shows is that a block with that much work behind it commits to those balances. It does not show that the block is on the chain with the most work, because the node picks the block. So the command prints the block's hash and the work its header carries, which is what making the answer up would cost, for you to compare with a second source. The proof commits to the account memo and its balance checkpoint. The totals provide the current rent meter used to verify the spendable balance and any debt. At 100,000 accounts each of the two proofs is about 17 hashes long, a few more or fewer by where its leaf sits.

The tests rebuild the tree from scratch after every block and require it to equal the incrementally updated one.

### What the light wallet verifies

The browser checks headers from the built-in genesis, including parent links, timestamps, difficulty adjustment and proof of work. It rechecks cached headers on startup. Like a full node, it follows extensions immediately and switches to a competing branch only when the lead exceeds half the work of the lighter last block. If no connected node serves the selected tip, the wallet waits for a matching node or a stronger branch. At height zero the wallet knows the starting parameters and empty balances. There is no block proof until the first block arrives.

The wallet asks the selected nodes for their tips in parallel. Once one responds and serves any required tip header, the wallet gives the others 200 ms to catch up. A late answer with a different tip gets another chance on the next sync. If a read stalls, another selected node at the same tip can receive the query, including the watched address.

At the selected tip the wallet checks the coinbase against the header and the ledger proofs against the root in that coinbase. This covers balances, rent, transaction numbers, fee parameters, live proposal terms, market totals and individual orders and backing. It checks recent confirmed transfers against their own blocks. An invalid proof is retried with another node at the same tip. There is no fallback to the balance reported by `/account`.

If a block arrives during a read, the wallet can refresh the headers and repeat the whole page or transaction check once. It never combines proofs from different blocks or automatically resubmits a transaction because of a refresh.

Available amounts allow for the next rent charge and signed outgoing transactions seen in a node's queue. Incoming payments count once confirmed. A node may omit pending transactions, addresses or entries from a list. Proofs authenticate the entries shown, without establishing that an index is complete. Past decisions, mining statistics and explorer summaries come from nodes. Full nodes replay the ledger and check every rule, including whether governance authorized each change to the target block time. A light wallet relies on the strongest visible chain following those rules.

## Taking part in governance

```
node src/cli.js propose --raise 100 --price 2 --pay <address>:80 --burn 20 --backing 5
node src/cli.js back 1 --hashes 2               # put 2 EH more behind proposal 1
node src/cli.js proposals                       # what is under consideration, and the competition
```

To change a parameter, add steps to a proposal. They take effect only if it passes:

```
node src/cli.js propose --raise 1 --price 1 --burn 1 --backing 5 --halve stash --up window --up candidates
```

Once a proposal is under consideration:

```
node src/cli.js bid 1 pass --hashes 50          # commit 50 EH to buy if it passes
node src/cli.js offer 1 fail --stash 10         # sell 10 stash at this price if it fails
node src/cli.js proposal 1
```

`--price` is EH per stash. Raising 100 EH for 50 stash gives a price of 2 EH per stash. An ≈ marks a rounded display price. The exact ratio determines settlement. The proposal adds `raise / price` stash to Pass only. The scheduled sale is separate and uses that same price. `--pay` and `--burn` together must account for the whole raise. Repeat `--pay` for each recipient, subject to block space. A memo goes on a proposal as on any transaction: `--memo-text`, `--memo` or `--memo-file`.

Rules this version adds where the description above is silent. Most of them live in [src/consensus.js](src/consensus.js):

- Bids are stated in stash wanted and lock the hashes needed to pay for it. `--hashes` converts for you.
- Even with no offers from holders the markets must cover the scheduled amount. Only a market with zero total supply fills with zero bids.
- When the competition is full, the proposal that gives way to a better-backed newcomer is the least backed one, and of several equally backed the newest. It leaves the way every loser of the competition does, with its backing returned in full.
- A single buyer can fund a passing proposal if Fail remains short of bids for its scheduled supply. Each change in the lead restarts the stability window. Proposals have no fixed expiry.
- Backing and orders cannot be withdrawn or cancelled. Orders stay locked until the proposal is decided, then everything unused is returned.
- The same hashes or stash back your orders in both auctions, because only one auction can settle.
- A round with neither market filled closes after the same stability window. The buyback's hashes burn, all scheduled stash rolls forward and all orders are refunded.
- The lead period and the stability window are lengths of time, and they are measured on a clock the ledger keeps. The clock counts time only while blocks are coming. Each block adds the time that passed before it, and never more than ten block times. Counted in blocks, a period could be rushed: after mining has stood still, the blocks that are owed come within seconds. Counted in plain time, it would run out while the chain stands still and nobody can place an order. On this clock a stop counts as ten block times at most, however long it was, and blocks that come fast count as the seconds they take.
- The time before a block is read off the dates of the blocks before it: it is how far the median date of the last eleven blocks moved with the block before. A block's own date does not count for it, so the ledger a block commits to does not depend on a date its miner is still choosing. A miner who finds a few of the blocks cannot move the clock, because the median of eleven dates is not theirs to set. Dates set ahead by a miner who finds most of them move it by no more than a block may be dated ahead, two hours, and that time is taken back: the clock stands still until the dates of honest blocks have caught up. Such a miner can hold the clock back by dating blocks early, and pays for it in difficulty, which goes by the same dates and doubles for every six hours held back. On a chain younger than eleven blocks the median is over the blocks there are, and moves on with every other block.
- When several proposals tie for the most backing, the current leader stays ahead if it is among them. Otherwise the oldest tied proposal wins by its smaller ID. Snapshot entry order has no effect.
- Outcomes are judged once per block. Rounding always goes against the trader by less than one hash per order and the difference is burned.
- Backing, bids and offers are signed for one specific proposal, so they can never land on a different one. The command line takes care of this.
- Keys are Ed448 (RFC 8032, with no context): a key's seed and its public key are 57 bytes each, a signature is 114. An address stands for the first 20 bytes of SHA-256 of the public key.
- Whether a signature counts is settled by the chain's own rules where Ed448 libraries could differ: the public key and the signature's point must be written in canonical form, neither may be one of the curve's four points of small order, and the signature's number must be below the order of the group. What is left is the one equation of RFC 8032, checked with both sides multiplied by four, as OpenSSL does: a key or a signature's point that has a point of small order added to it counts, in the node and in the site's own code alike. Nodes on different builds of Node.js therefore agree on every transaction.
- A new proposal needs backing of at least one block reward at launch. Minimum backing scales with the block reward. Every transaction also pays a [fee based on its length](#fees-and-memos), initially 0.000005 EH per byte. Unless you pass `--fee`, the command line calculates the minimum from its own starting rate and the steps recorded in the latest block's ledger totals. If the rate exceeds ten times the starting rate, it shows what the fee would be and requires an explicit `--fee`.
- The command line signs for its configured chain. For an automatic fee it checks the proof against the reported tip and confirmed account, retries once on disagreement and stops if they still disagree. For a bid or offer it checks the signed proposal against the quoted terms before converting any EH budget. Use a node you run or trust for the current chain tip, which proposal is open and which transactions are waiting.
- An amount is typed in exahashes, as digits with a point for decimals: `2`, `0.5`, `0.000001`. A comma is refused and not guessed at: read as setting thousands apart, the one in `0,006` would turn six thousandths into six. A letter after the number is refused as well. So is a word or an option a command does not know.
- A node queues transactions that fit its next block template. It drops entries that no longer fit after a block size decrease. The miner considers them in arrival order, skipping entries that do not fit the remaining space. The queue allows at least 5,000 transactions and 16 MiB. Both budgets grow as needed to hold one full template, even when it consists of the smallest transactions. These are local queue policies.
- A node shows a proposal's memo with the proposal. For the 500 proposals that closed last it keeps the memo at hand; an older one is in the block that carried the proposal.
- The whole fee of a transaction is split between the miner and the buyback, not only the minimum. If it does not divide evenly, the odd hash goes to the buyback.
- Only time on the governance clock accrues scheduled stash. Block rewards and transaction fees pay miners in hashes.
- Every governed number moves the same way: a proposal halves it or raises it by half, and cannot name a value. The block a step locks in at still runs on the old number; the next block uses the new one.
- A header that states another block time than the ledger has set is refused when its block is checked, like one that commits to the wrong ledger state.

## Parameters

All in [src/params.js](src/params.js). There is one network, and these are its numbers.

| | |
|---|---|
| First block | `0x1a021344` (difficulty about 8.08 million), targeting a minute at 578.7 TH/s |
| ASERT half-life | 6 hours of drift from the target schedule |
| Easiest block | Bitcoin difficulty 1 |
| Stratum port / API port / port for other nodes | 3333 / 8442 / 8443 |

Starting values of the ten parameters that proposals can halve or raise by half

| | |
|---|---|
| Block time | 60 seconds |
| Block size | 16 KiB (16,384 bytes), room for 66 plain transfers |
| Proposals competing at once | 10 |
| Scheduled stash issuance | 1,000 stash per 86,400 seconds of governance time |
| Rent per account byte per block | 1 / 2^36 of a block reward, rounded down to a minimum of 1 hash |
| Minimum fee for each byte of a transaction | 5 TH (0.000005 EH), or 0.001205 EH for a plain transfer |
| Minimum backing for a new proposal | 1 block reward, initially about 0.03472 EH |
| Lead period (how long the best-backed proposal must lead) | 360 block times (6 hours) |
| Stability window (shortest the two markets can run) | 1,440 block times (24 hours) |
| Fee split, miners : buyback | 1 : 1 |

**Issuance can reach zero.** From the launch rate, 70 consecutive halvings bring daily issuance below one atomic unit, which rounds down to zero. Previously accrued stash stays available. Further halvings have no effect at zero. A passing raise still uses the exact fraction and may need a second raise before issuance resumes. A custom network configured to start at zero has no base rate to raise.

**There is no automatic restart.** When the schedule, pending issuance and circulating stash are all zero, nobody can offer stash in Fail. Its empty sell side fills automatically, and Fail wins even if Pass fills. No further proposal can pass under those rules.

Difficulty adjusts every block (ASERT, anchored at block 1 and its difficulty), and never goes below the easiest block. The reward equals the expected number of hashes needed to find that block.

## HTTP API

The API listens on `127.0.0.1` by default. Amounts are JSON strings. Every call also answers under `/api`, and `/api` or `/api/` gives the status. Each route requires its canonical spelling. Numeric query parameters accept digits only.

The miner and peer lists require a loopback listener, a loopback caller and a local Host header. A wildcard listener disables both lists, including for local callers. Forwarded requests are refused when marked as such. Keep the proxy rules denying both lists. A proxy that strips forwarding headers and rewrites the host to localhost can appear local.

```
GET  /status              GET  /proposals?status=competing|open|closed|all&limit=50&before=<number>
GET  /account/<address>   GET  /proposal/<number>
GET  /activity/<address>?limit=20   recent signed transactions and direct incoming transfers
GET  /tx/<id>             transaction status by 64-character hexadecimal ID
GET  /proposal/<number>/transaction   original signed proposal for an open market, as proposalHex
GET  /block/<n|latest>    GET  /mempool
GET  /blocks?limit=20&before=<height>   summaries of recent blocks, newest first
GET  /miners              POST /tx   {"hex": "<signed transaction>"}
GET  /mining/<address>    local workers, estimated H/s, accepted shares and lastShareTime, plus active-chain blocksFound and totalEarned (hashes)
GET  /peers               connected nodes
GET  /proof/<address>     balances as of the tip (or proof that the address has no account), with the proof
GET  /headers?from=1&limit=2000    consecutive 80-byte headers as one hex string
GET  /stateproof?keys=g,p         named ledger leaves and a shared commitment for the current tip
GET  /pending/<address>           signed outgoing transactions waiting at this node, in order
GET  /inclusion/<id>              recent transaction bytes and Merkle branch to its block header
GET  /inclusions?ids=<id>,<id>    up to 20 recent receipts, keyed by transaction ID
```

For `/stateproof` request up to 50 distinct [leaf names](src/statetree.js) per page. Use `g` for totals, `p` for the active proposal, `c<number>` for a candidate, `a<id>` for an account, `o<id>` for its orders and `b<number>:<id>` for its backing. Here an account ID is 40 lowercase hex characters. The response proves inclusion or absence. When requesting an account include `g` for its rent meter. Live proposals include the signed transaction. Public reads and signed transaction submission allow cross-origin requests without credentials. Peer and worker details stay local.

`/status` reports the competition limit in `governance.maxCandidates` and the occupied places in `governance.competing`. Read the competition in backing order with `/proposals?status=competing&limit=50&offset=0`. Increase `offset` by the number of entries returned for the next page. The order can change when a new block arrives.

`/status` reports the exact daily rate in `stashPerDay` and the amount awaiting the next proposal in `pendingStash`. Both are decimal strings in atomic units. For compatibility, `stashPerSecond` gives the daily rate divided by 86,400 and rounded down. To reproduce the ledger, compute `floor(stashPerDay × clock / 86400)` at both ends of each block's governance interval using that block's rate and subtract the earlier value from the later one. This preserves the full daily amount even when the rate per second has a fractional part.

`stash.supply` counts issued stash still in circulation. `nextBlock.stash` is always `0`. The response also includes the next mining reward in hashes, the rent per byte per block (`rent.perBlock` when `rent.perByte` is true), the fee split, the buyback, the block time and block size in force, how many times each parameter has been raised by half and halved, how many nodes are connected, and whether this node is still catching up. Its `minimums` are the fee for each byte of a transaction (`feePerByte`) and the backing of a new proposal. `/account` includes the block the account was created in, which a transaction must name, and how many blocks of rent its hashes cover. `/block` takes a height, a block's hash or `latest`, and lists the block's transactions with their fields. Each has its `size` in bytes, its `fee`, and its `memo` as hex (or `null`) with `memoBytes`, the memo's length. `/block` gives a memo whole, and so does `/proposal` for a proposal that is not yet decided and for the 500 that closed last. `/mempool` and `/proposals`, which list many at once, give the first 256 bytes of a longer one, and `memoBytes` still says how long it is. The node checks transaction uploads against the current block size. Very large JSON requests and wallet files must also fit the runtime’s string and memory limits.

`/account` gives the full `memo` as hex or `null`, `memoBytes`, total account `size` in bytes and the account’s `rentPerBlock`. The `pending` projection includes the latest queued account memo, the next rent charge and this node's queue, before mining rewards and market settlement. The maximum signed transaction size is `/status` → `nextBlock.maxTxBytes`.

`/tx/<id>` and `/activity/<address>` cover the queue and the most recent 1,440 blocks or 4 MiB of blocks, whichever limit comes first. The latest block is always included in full. Responses give the inclusive range in `fromHeight` and `tipHeight` and identify the tip by hash. On an empty chain `fromHeight` is null. Transaction status is `pending`, `confirmed` or `unknown`. An unknown ID can be older than the index. Activity lists pending entries first, then confirmed entries, newest first, with a maximum of 100 results. The `more` flag indicates additional entries within the index. Both endpoints preview at most 256 memo bytes.

For older proposals marked `detailTrimmed`, a summary can report `instruction.paymentCount` in place of the individual payments. Request `/proposal/<id>` to recover the full payment list from its original block.

The proposal response gives `price` as a decimal string in EH per stash and `priceApproximate` as a boolean. Use `raise` and `mint` for exact arithmetic. A proposal's status is `competing`, `dropped` (lost the competition, backing returned), `open` (under consideration), or `minted` (it passed) / `rejected` (it failed) / `unfilled` (neither market filled) once decided. The API calls Pass `mint` and Fail `nonmint`. These names refer to the proposal's extra issuance.

Once trading opens, `baseMint` is the scheduled amount on both sides. Each auction reports `freshStash` and `forSale`, which includes holder offers. Settlement reports `result.baseMinted` (the scheduled portion of `result.stashMinted`) and `result.baseBurned` (hashes burned from that sale). The instruction can spend only the proposal's `raise`.

The node stores each checked block in `data/launch-981360/blocks.dat` with its own checksum. At startup it evaluates branches in their original storage order. A checksum error, inconsistent lengths or a later intact record after damage stops startup and leaves the file unchanged. Restore a backup or investigate a separate copy. The node can trim a consistent partial final write or limited zero padding after it has successfully loaded the preceding chain.

With a data folder, the node saves signed transactions waiting for a block in `pending.dat`. On restart it checks them in order against the recovered chain, skips entries that are already confirmed or invalid, and discards an incomplete final record. An in-memory node loses its queue on exit. A backup of `blocks.dat` alone restores confirmed history.

Peers exchange waiting transactions in batches once they reach the same tip. A switch of branches puts still-valid transactions from displaced blocks back in front of the queue and announces them again. Older peers that do not report their active tip can miss this replay. Check `/tx/<id>` for confirmation.

A node must obtain an exclusive lock before opening a data folder. Folder aliases resolve to the same path. Linux can recover a stale socket after a crash. On other Unix systems, verify that no writer remains and that `in-use.sock` is a stale socket before removing it. Snapshot cleanup errors are logged and retried without delaying confirmation or notifications.

Beside the blocks the node writes down the ledger, so that it does not have to run the chain from its first block to know it. Every 64 blocks the ledger after that block goes to `data/launch-981360/ledger-<height>-<hash>.json`. Of these files the two newest are kept, and the two newest at every doubling of that distance (every 128 blocks, 256, 512 and so on): they are close together near the tip and few further back, 14 of them after a year. On start the node reads the newest one and runs only the blocks after it. A switch to another branch starts from the ledger at the fork if that is still at hand, and otherwise from the file nearest before the fork. A ledger from disk is used only if it has the state root its block commits to, so a file that is damaged, or that somebody else wrote, is found out, and the blocks are run instead. No leaf of the state tree holds a proposal's memo, so the memo of each open proposal in the file is held against the transaction that entered it. The list of who backed the proposal under consideration is in no leaf either, and nothing checks it: no rule reads it, and a node only shows it. `data/launch-981360/outcomes.log` has a line for every block that says what it did: what it credited its miner, the rent it charged, the proposals it decided. That is what the explorer shows for a block, and a ledger does not hold it. A running node keeps little of it in memory: what a block credited and charged is read from its line when the block is asked about. Of a stored block it keeps the header if the block is on the chain, and reads it from `blocks.dat` if it is on another branch. `blocks.dat` alone is a whole data folder: a node that finds nothing else runs every block once and writes the rest down again. Measured on a chain of 10,000 blocks: a start takes 0.4 seconds with the ledger on disk and 2.6 seconds running every block, and a ledger of 100,000 accounts is 9 MB and is read back in 2 seconds.

## Code

| File | What it holds |
|---|---|
| [src/params.js](src/params.js) | the network's numbers |
| [src/pow.js](src/pow.js) | Bitcoin header, compact targets, work, difficulty adjustment |
| [src/block.js](src/block.js) | a block's layout, and the limits on its size |
| [src/consensus.js](src/consensus.js) | balances, hash rewards and scheduled stash issuance, rent and deletion, the fee split and the buyback, the competition, the two auctions, the governed parameters |
| [src/statetree.js](src/statetree.js), [src/proof.js](src/proof.js) | the sparse Merkle state tree, balance proofs and their verification |
| [src/chain.js](src/chain.js) | the tree of blocks, which branch is the chain, switching branches, block validation, storage, mempool |
| [src/ledgerfile.js](src/ledgerfile.js) | the ledger written to disk every 64 blocks, and the line that says what each block did |
| [src/p2p.js](src/p2p.js), [src/discovery.js](src/discovery.js) | peer discovery, handshakes, syncing and relaying blocks and transactions |
| [src/desktop.js](src/desktop.js) | full node app, local controls and mining access |
| [src/stratum.js](src/stratum.js) | Stratum v1 mining server |
| [src/places.js](src/places.js) | who gets a place when nodes and miners call, and who gives one up |
| [src/coinbase.js](src/coinbase.js), [src/merkle.js](src/merkle.js) | Bitcoin-format coinbase and merkle tree |
| [src/tx.js](src/tx.js), [src/keys.js](src/keys.js) | transactions, Ed448 keys, `hash1...` addresses |
| [src/api.js](src/api.js), [src/activity.js](src/activity.js) | HTTP API, static files and recent transaction history |
| [src/node.js](src/node.js) | a node put together: the chain, the network, the mining server and the API, on one data folder |
| [src/cli.js](src/cli.js), [src/commands.js](src/commands.js) | the command line: where it starts, and its commands |
| [src/miner.js](src/miner.js) | CPU miner that speaks Stratum |
| [src/mining.js](src/mining.js) | solving a block inside the program, for the tests and the demo |
| [src/util.js](src/util.js), [src/bech32.js](src/bech32.js) | hashing, bytes and amounts; the Bech32 writing of addresses |
| [web/app.js](web/app.js), [web/lib/metrics.js](web/lib/metrics.js) | the site, live block stream and charts |
| [web/lib/light.js](web/lib/light.js), [headers.js](web/lib/headers.js), [stateproof.js](web/lib/stateproof.js) | node selection, header sync, proof verification and transaction relay |
| [web/lib/transactions.js](web/lib/transactions.js), [wallet-state.js](web/lib/wallet-state.js), [scripts/build-light.js](scripts/build-light.js) | receipts, balance estimates, market views and the downloadable light wallet |
| [web/lib/review.js](web/lib/review.js), [web/lib/offline.js](web/lib/offline.js) | transaction review, signing requests and signed replies |
| [web/lib/hashstash.js](web/lib/hashstash.js) | shared address, amount, transaction and signature code |
| [cold](cold), [scripts/build-cold.js](scripts/build-cold.js) | source and build script for the standalone [wallet](web/cold.html) |
| [deploy](deploy) | the server: creating it, the install script, the script that gets the site its certificate, the service and the nginx site; and [deploy/rigs.mjs](deploy/rigs.mjs), renting hashrate |
| [scripts/demo.js](scripts/demo.js) | the demo: the rules on small numbers, from a first block to two governance rounds |
| [test](test), [test-support](test-support) | the tests, and what they share: the small numbers, the preview node |

## Not in this version

- Network testing covers local nodes and a two-node connection over the internet.
  - Discovery requires DNS names supplied by the operator. Nodes do not exchange peer lists.
  - A peer that misbehaves is disconnected but not banned, so it can connect again.
  - Nothing limits how often a peer may send or ask, and a miner has no deadline for its first share. What a peer can make a node do for nothing is kept small instead: a transaction costs a signature check only when everything else about it is in order, headers are answered from memory, and a connection that does nothing is the first to go when the places are all taken. Blocks are still read from disk for whoever asks, up to eight megabytes an answer.
  - Places are counted by address. Someone with as many addresses as there are places can keep pushing out every caller that has not been of use yet.
  - Switching branches does work twice. Every block of the branch that wins is run again at the switch, all but its newest, however short the branch. And the ledgers at hand are those of the 16 blocks checked last on any branch, so a branch's own blocks push the chain's out: once the blocks on the two sides of the fork come to more than 15 (a branch of nine against eight of the chain's), the ledger at the fork is gone, and the blocks between the nearest ledger file and the fork are run again as well. For a fork 16 blocks back or more they are run twice.
  - The limit on headers of other branches is a number, not a proof. It holds memory down, and it relies on a cheap header having little work behind it; a flood of them costs a node time to look at and throw away.
  - Two connections with the same address at the other end (two nodes behind one router) are told apart by the number each node sends in its hello. Someone at that same address can repeat the number and end the other connection.
- The index of blocks is kept in memory, about 400 bytes per block, and beside it the chain's headers end to end, 80 bytes each, in one piece of memory that is doubled whenever it is full: about 300 MB together for a year of one-minute blocks. What a block credited and charged is not in it, nor is the header of a stored block on another branch, and each is one short read from disk when it is asked for (measured: about 0.01 milliseconds). A start reads every stored block to build the index, without running them: that is most of the 0.4 seconds above, and it grows with the chain.
- The work one block can ask of a node has no ceiling. Every account that runs out of rent in a block, every backer refunded when a proposal is taken up and every order settled when one closes is handled in that block. Measured: about 3 seconds for 100,000 accounts running out at once.
- See [What the hardware insists on](#what-the-hardware-insists-on) for tested miners, firmware and Stratum support.
- The command line's wallet file holds its key in plain text. The light wallet saves the watched address, node preferences and a cache of public headers. The cold wallet does not save your key or passphrase.
- Activity is limited to recent transactions the address signed and direct transfers it received. It excludes mining rewards, rent and settlement credits. Use the original block to inspect older transactions.
- The domain and the node IPs have separate certificates. The IP certificates last six days. Certbot renews them all automatically. The [monitors](#external-monitoring-and-recovery) warn when less than a day remains.
