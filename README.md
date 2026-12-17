# hashstash

A proof-of-work chain with two currencies, **hashes** to spend and **stash** to hold, built around the "simple (mint)futarchy" governance mechanism.

- **Mining is Bitcoin's.** Double SHA-256 over the same 80-byte block header, handed to miners over Stratum v1. A Bitcoin ASIC mines this chain once it is pointed at a node. Two fields are filled in differently. A header names the block before it by that block's hash with the top 64 bits set to zero, because mining hardware refuses anything else at this difficulty. And the low bits of its version state the block time it was mined for. See [What the hardware insists on](#what-the-hardware-insists-on).
- **Hashes are the currency.** They are minted according to effort: a block mints exactly the expected number of hashes needed to find it, so 10 expected hashes of work make 10 hashes. The hashes ever mined equal the total work in the chain, and the supply is that less what has been burned (see [Money](#money)). Hashes are the reference currency and medium of exchange.
- **Stash is the store of value.** A block credits its miner stash on top of the hashes: the same amount of each to begin with. Governance can scale the stash part down or up from there. Apart from mining, new stash exists only when a proposal passes. Stash cannot be transferred: it changes hands only in a proposal's two markets.
- **Governance decides one proposal at a time**, in the cycle below.
- **State pays rent.** Every account is charged a little every block, with no exceptions. One that cannot pay is deleted, unless it holds stash: then it stays and owes the rent.
- **Fees are paid by size, and split between miners and the buyback.** A transaction pays for each of its bytes, and can carry a memo of any length a block has room for. Half of every fee goes to the miner and half to the buyback, to start with. The buyback, which also gets all the rent, buys and burns stash through governance.
- **[Scaling with side systems](#scaling-with-side-systems).** Independent systems can handle many transactions off-chain and propose settling the net amounts on hashstash in one batch.
- **Every block commits to the ledger state** with a Merkle root, so a balance can be proven from a block without replaying the chain.
- **Nodes form a network.** They pass blocks and transactions to each other, a new node catches up from the others, and all of them follow the branch with the most work.
- **A node serves the site.** A wallet that watches an address and holds no key, the proposals and their two markets, an explorer, and what to put in a miner. A wallet is made, and what it sends is signed, in the cold wallet, a page that works offline. See [The site](#the-site).

This is a first version, written from scratch in Node.js with no dependencies.

## The governance cycle

**1. Competition.** While nothing is under consideration, anyone can enter a proposal and anyone can back any proposal with hashes. The proposal that has held the lead in backing for a set period is taken under consideration. Every other proposal is refunded and dropped, and no new one is taken until this one is decided: the block after the one that decides it takes proposals again. The competition has room for 10 proposals. When it is full, a new one gets in only with more backing than the least-backed one there, and that one is refunded and dropped.

**2. Consideration.** The proposal that was taken up gets two conditional markets, as in the mechanism:

> A proposal has a price, a raise amount, and an instruction. Two conditional pro-rata auctions open at that price:
>
> - Mint: sell side is raise/price fresh tokens plus any holders offering in; buyers cover both. If it fills, those tokens are minted, holders who offered get paid, and the instruction executes against the raised funds.
> - Non-mint: sell side is existing holders only; buyers buy from them. No issuance, no instruction.
>
> If non-mint fills, it wins (status quo bias). Otherwise if only mint fills, it wins. If neither fills, nothing happens. A winner only locks in after the leading outcome holds through a stability window; flips reset the clock.

The mechanism says tokens; on this chain they are stash. Its two markets go by what each means for the proposal: Mint is the **pass** market here, and Non-mint the **fail** market. A proposal passes when its pass market is the one that settles, and fails when the fail market is.

An instruction can pay the raised hashes to listed addresses (up to 32 of them), burn them, or both. Like any transaction, a proposal can carry a memo: bytes of its proposer's choosing, such as a few words, a whole text, or the hash of one kept somewhere else (see [Fees and memos](#fees-and-memos)). A node shows the memo with the proposal, and the chain does nothing with it. A proposal can also halve some of the chain's parameters or raise them by half: see [Parameters a proposal can change](#parameters-a-proposal-can-change).

**3. The buyback: buy and burn in both markets.** The winning proposal's backing joins the buyback (see [The buyback](#the-buyback)), and none of it is ever returned. The buyback bids in both the pass and the fail market. Whichever market settles, the stash the buyback gets there is burned. Its hashes that end up buying nothing are burned as hashes.

A market fills when buyers want at least all the stash that is for sale in it. So a proposal can pass only when holders offer more stash in the fail market than the buyback and the other bidders will take: stash they would sell at the proposal's price if there were no mint, and that nobody buys. Until they do, the proposal is failing, whether anyone bids in the fail market or not.

## Rent

State costs every node something for as long as it exists. So every account is charged for as long as it exists, and nobody is let off. One that cannot pay is deleted, unless it holds stash: then it stays and owes what it could not pay, and at the next proposal just enough of its stash is offered to cover it, to be sold if that proposal passes.

- **Every account pays the same rent every block**, in hashes. The rent is a set fraction of the block reward, so it keeps its meaning as difficulty grows.
- **An account without stash is deleted in the block its hashes no longer cover the rent.** It is never early and never late. What it had left goes to the buyback, and its record leaves the ledger, nonce included.
- **An account that holds stash is not deleted, and it still owes its rent.** Stash is used in governance and nowhere else, so rent never touches it. When the account's hashes run out it stays, and it goes on being charged like every other account. What it cannot pay, it owes. Hashes it receives, from anyone and for any reason, pay that first, and only what is left over is its balance.
- **Forced liquidation: at the next proposal, stash is offered to cover what it owes.** When a proposal is taken under consideration, every account that owes rent has stash offered for it in the pass market: just enough, at that proposal's price, to bring in what it owes at that moment, or all it has if that is not enough. From there they are offers like any others in that market. If the proposal passes they are sold, and what they sell for is paid to the account, where it pays the rent first. If it fails, or neither market is filled, the stash comes back unsold, the rent stays owed, and the next proposal tries again.
- **Forced stash is not offered in the fail market.** An account that owes rent does not choose the price. In the fail market any price low enough finds buyers, the buyback first. Offered there, a proposal priced at next to nothing would take all the stash of every account that owes rent, for the cost of its backing. A proposal passes only when holders have offered stash at that price in the fail market of their own will, and more than the buyback and the other bidders took. A price nobody would sell at does not get there.
- **An account that has sold all its stash and still cannot pay is deleted.** It holds nothing by then. Stash on offer counts as stash the account holds, so it is not deleted while a sale is still open.
- **Hashes backing a proposal or locked in an order pay no rent.** They are not in an account. When they are released they are credited to the address, which creates the account again if it is gone.
- **An address can be funded again later.** That is a new account. Every transaction carries the number of the block in which its sender's account was created, so nothing signed for the address's earlier life can be replayed. That number stays the same for as long as the account lives, so it sets no deadline for a signed transaction.

How it is done without touching every account every block:

- **One running total.** The chain keeps one number: all the rent charged to each account so far. Each block adds its rent to it, whatever the rate is at the time.
- **Each account stores a level:** the value of that total at which its hashes run out. Its balance is the level minus the total, so it drops by the rent every block by itself. Once the total has passed the level, the difference is what the account owes. Nothing more is stored for that, and a payment to the account simply raises its level.
- **The check each block.** After adding its rent, a block looks at every account whose level is now below the total, and deletes those that hold no stash. The node keeps accounts ordered by level, so it only looks at the ones that are due.

For example: the total stands at 1,000 and an account holds 50 hashes and no stash, so its level is 1,050. At a rent of 2 per block the total passes 1,050 on the 26th block, and the account is deleted in that block. If a proposal raises the rent along the way, the total climbs faster and the account goes sooner. Its level never changes, so a change of rate needs nothing recalculated.

A block charges rent first, before its transactions. Every account that exists when a block begins pays for that block; an account created in a block first pays in the next one.

Three things to know as a holder:

- **Keep some hashes in an account that holds stash.** `node src/cli.js balance` shows how many blocks of rent your hashes cover, or what the account owes once they have run out.
- **Unpaid rent is owed, not forgiven.** It adds up every block and comes out of the first hashes the account receives: a transfer, a mining reward, a refund, or what the forced sale of its stash brings in.
- **A forced sale happens when a proposal passes, at that proposal's price.** That is a price holders offered to sell at themselves, and could not all sell at. Until one passes, the rent adds up, and the more an account owes, the more of its stash is offered. Paying the rent yourself avoids it: an account that owes nothing when a proposal is taken up has nothing offered.

## The buyback

- Every transaction fee is split between the miner of its block and the buyback: half each to start with. A proposal can move that split (see [Parameters a proposal can change](#parameters-a-proposal-can-change)).
- All rent goes into the buyback. Miners also keep the block reward.
- Anyone can pay hashes straight into the buyback: `node src/cli.js buyback <amount>`. The whole amount goes there, where a fee would be split with the miner.
- When a proposal is taken under consideration, its backing is added to the buyback.
- The buyback is one buyer with one rule. What it buys is burned, and what it does not spend is burned as hashes. It makes no difference which hashes came from the backing and which were there before, and nothing goes back.
- The buyback then starts again from nothing, for the next proposal.

One effect to know: the bigger the buyback, the bigger its bid in the fail market, so the more stash holders have to offer there before a proposal can pass.

## Fees and memos

- **A fee is paid on the length of a transaction.** The chain names the least a transaction pays for each of its bytes: 0.000125 EH to begin with. A plain transfer is 241 bytes, so it pays at least 0.030125 EH, which was about one US cent of hashing at what rented hashrate cost when the chain began. The amount for a byte does not move with the hashrate, only when a proposal moves it.
- **Any transaction can carry a memo**: bytes of its sender's choosing. It is part of what is signed, and each of its bytes pays the fee like any other byte of the transaction.
- **A memo can be as long as a block has room for.** No transaction is too long as such. With blocks of 100,000 bytes a transfer can carry a memo of 99,350 bytes, and a node refuses a longer one with the number that fits.
- **The chain records a memo and does nothing with it.** It is in the block that carries its transaction, and no rule reads it: no balance and no decision depends on what it says. One kind is also kept in the ledger: a proposal's own memo stays beside the proposal for as long as it competes or is under consideration, for whoever reads it. The state root covers a proposal by the id of the transaction that entered it, and that id covers the memo; no other memo touches a state root.

On the command line, anything that sends a transaction takes `--memo-text <words>`, `--memo <hex>` or `--memo-file <file>`. On the site, the forms that send hashes, pay into the buyback and enter a proposal have a memo field: the words typed, without the blanks and line ends before and after them, or `0x` and hex for bytes. Wherever a memo is shown it stands as words in quotes if its bytes read as words, and as hex if they do not. They read as words when they are text and every character of it is one a reader sees: a memo holding anything else (a control character, one that changes the direction of writing, one a screen leaves out) is shown as hex, so that a memo shown as words shows all there is of it. A line end inside the words is the one exception: the site and the cold wallet show such a memo as words, with its lines, and the command line, which prints a memo on one line, shows it as hex.

How long a transaction is:

| | Bytes |
|---|---|
| Payment into the buyback | 221 |
| Transfer | 241 |
| Backing a proposal | 257 |
| Bid, offer | 258 |
| Proposal | 271, and 36 for each payment line, 2 for each parameter step |
| Memo | its own length, and 2 more once it is longer than 252 bytes, 4 more once it is longer than 65,535 |

171 of every transaction's bytes are its public key and its signature.

## Scaling with side systems

Anyone can start a side system without changing hashstash. A game could record trades on one server. Shops could net what they owe one another in a shared spreadsheet. An exchange could run its own blockchain. Each sets its own rules, including how to read the public memo on a buyback payment. Hashstash records the signed payment without having to run any of those systems.

Imagine a music service where listeners tip a little on every play.

1. **Pay in once.** Alice signs a payment of 10 EH into [the buyback](#the-buyback), including a memo such as `radio alice`. The fee is extra. The service sees the payment in a block, recognises its tag and credits Alice 10 EH in its books. Even a misspelt tag sends the full amount to the buyback.
2. **Tip a thousand times.** Alice tips 0.01 EH per play, 600 times to one musician and 400 to another. The service keeps the tally. None of those tips takes a byte in a block.
3. **Settle up together.** Two musicians want to withdraw their net earnings of 6 EH and 4 EH. The service sets those balances aside. Anyone can [propose](#taking-part-in-governance) raising 10 EH to pay both addresses and identify the tally in the proposal's memo. A proposal can make up to 32 payments. Only one goes to market at a time.

**What gets “resurrected”?** If the proposal passes, the musicians receive the value Alice put in. Selling new **stash** raises **existing hashes** to pay them. Only mining makes hashes. The buyback pools Alice's payment and holds nothing in escrow. It burns the stash it buys and any hashes left unspent.

**Why support a payout?** Stash holders may want to keep payments flowing into the buyback because it burns the stash it buys. Honouring valid requests could encourage people to use the side system again. Refusing them could drive those users away.

**Who checks the books?** Each side system chooses what its users can verify. The service needs to count each payment once and undo entries if the chain changes branches. People reviewing a proposal need to check the tally and watch for repeat withdrawals. Hashstash checks the on-chain payments only. If the service folds or the proposal never passes, the buyback gives no refund.

## Parameters a proposal can change

Nine numbers are only starting values. An instruction can carry steps that move them. A step does one of two things to a number: **halve** it, or raise it by half (**up**).

| Name | What it is | Stays between |
|---|---|---|
| `stash` | stash a block credits its miner, on top of the block reward in hashes | the smallest amount of stash (10^-18) and up |
| `rent` | hashes every account pays per block | 1 hash and up |
| `fee` | minimum fee for each byte of a transaction | 1 hash and up |
| `backing` | minimum backing of a new proposal | 1 hash and up |
| `lead` | the lead period: how long a proposal must lead the competition to be taken up, in block times | 1 block time and 2^32 - 1 block times |
| `window` | the stability window: how long a leading outcome must hold to lock in, in block times | 1 block time and 2^32 - 1 block times |
| `miners` | the miners' part of every transaction fee, against the buyback's part | from 2^128 : 1 to 1 : 2^128 |
| `blocktime` | seconds between blocks that the difficulty aims for | 1 second and 8,191 seconds |
| `blocksize` | the most bytes a block may have | 4,499 bytes and 32 MB |

The two kinds of step do not undo each other: half of one and a half is three quarters. So between them they can take a number as close as anyone likes to any value in its range. From 1, the reachable values are 1/2, 3/4, 3/8, 9/16, 27/32 and so on. The chain stores how many times each number has been raised and how many times halved, and works the number out from its starting value each time, so no rounding is carried from one step to the next.

- Steps apply when the proposal passes. One that fails changes nothing.
- One step per parameter per proposal.
- A step that would take a number out of its range changes nothing, and the rest of the proposal stands. The same goes for a parameter that is switched off.
- The stash credit starts at the whole block reward: as much stash as hashes. From there it goes either way. Raised once, a block credits one and a half stash for every hash it mints; halved once, half a stash. The hashes a block pays are not touched by any of this.
- The four amounts have no ceiling of their own. "And up" ends only where the chain can no longer state the number, at 2^128 - 1. The limits that are left on the other numbers each have a reason: a period is at least one block time and stays a whole number of them (its ceiling of 2^32 - 1 is one no chain will reach), the block time has to fit in the header, and the block size has to leave room for a proposal and stay within what nodes pass around. The chain counts a number's raises and its halvings up to 2^32 - 1 each; a step past that changes nothing.
- The fee split is a ratio, miners : buyback. It starts at 1 : 1, half each. Raising `miners` by half makes it 3 : 2, three fifths to miners. Halving it makes it 1 : 2, one third. No step sets a side to nothing, but the miner's part is rounded down, so far enough to one side it comes to nothing all the same: halved 55 times, the miners' part of a 0.03 EH fee is less than one hash.
- The block time is the gap between blocks that the difficulty steers toward. Each block's header states the block time it was mined for (see [What the hardware insists on](#what-the-hardware-insists-on)), so a chain of headers can be checked without the ledger; the ledger then confirms every header stated the right one. The lead period and the stability window are each so many block times, so they get shorter or longer in minutes with it.
- The block size never falls below 4,499 bytes. The fullest proposal there can be without a memo, with 32 payment lines and a step on each of the nine numbers, is 1,441 bytes, so a proposal can always get into a block and raise it again. Above 32 MB a node refuses a block before looking at it, whatever governance says.

The starting rent is a guess: there is no way to derive it. This is what corrects it. If dust accounts pile up, the rent is too low; if real holders keep getting deleted, it is too high.

## Run it

Needs Node.js 22 or newer. Nothing to install. There is one network. Its first node, with the site, is at `https://144.202.10.107/`. This starts a node of your own and connects it:

```
node src/cli.js wallet new
node src/cli.js node --peer 144.202.10.107:8443
```

Then, in a second terminal:

```
node src/cli.js status
node src/cli.js balance
```

`node src/cli.js help` lists every command. The node also serves the site: open `http://127.0.0.1:8442/`.

Two numbers decide how soon anything happens:

- **A block a minute to begin with, and the first one takes 6 × 10^15 hashes.** The chain starts on rented hashrate, so it starts as hard as a 100 TH/s miner needs for one block every minute (difficulty about 1.4 million). From there the difficulty follows the hashrate block by block, and it can fall as far as Bitcoin's difficulty 1, the easiest a block can be. Mining takes an ASIC: see [Pointing an ASIC at it](#pointing-an-asic-at-it). `node src/cli.js mine` uses one CPU core, which is enough only on small numbers: the tests and the preview mine with it.
- **Stash starts with the first block**, credited to whoever mines it, and proposals can be entered as soon as someone holds hashes to back one.

To check the code without waiting for blocks:

```
npm test        # the test suite, including real Bitcoin block and Stratum data
npm run demo    # the same rules on scaled-down numbers: a throwaway chain, an account deleted for unpaid rent, two governance rounds, about a minute
```

Back up the data folder before upgrading. Blocks made under incompatible consensus rules require a separate data folder. If the node reports corruption, preserve the original and investigate a copy.

## Running several nodes

Every node listens for other nodes on port 8443. Tell a node about another one with `--peer`, and it connects and stays connected:

```
node src/cli.js node --peer <host>:8443
```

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
- **A block is asked of everyone who may have it.** First of whoever showed its header, then of each peer whose chain has that much work, each in turn before anyone is asked twice. A peer that keeps sending what it was asked for is waited on; one that announced a block and sends nothing is let go.
- **Nothing a peer sends is trusted.** Proof of work is checked before anything else: a block's header is looked at before its body is read, and a body cannot list more transactions than it has bytes for. Message sizes are capped, a new block may be no bigger than the block size in force, and nothing is waited for from a peer that has not said hello. A peer that sends an invalid block or header, or headers nobody asked for, or does not send what it announced, is disconnected.
- **A transaction's signature is checked last.** It is what costs the most to check, so everything else about a transaction is looked at first: whether it can be read, its nonce, its fee, what it asks for. One that fails there has cost next to nothing, and it may have been in order where it came from, so the peer that sent it stays. A peer that sends one that cannot be read, or one in order in everything but its signature, is disconnected.
- **A node's memory is not a peer's to fill.** A message has a minute and a half to arrive in full. Answers a peer does not read are queued up to a little over eight megabytes (one answer and two blocks of the size in force), and then the peer is let go. Of the headers that have no block and are not on the way to the header with the most work, a node keeps 50,000 or so: the ones with the most work behind them. The chain's own headers are kept in memory, so a question for headers is answered without a read from disk, and one at a time: a peer that asks again before its last answer has gone out is disconnected.
- **A place goes to whoever is of use.** A node has 32 places for nodes that call it, and its mining server has 2,000 for miners. One address holds a quarter of them at most. When every place is taken, a new caller is let in and the one that has been of least use makes way. Of use is a node that sent a block or a transaction this node did not have, and a miner that sent a share. One that never was goes before any that was; among those, the address that holds the most places gives one up, so an address that fills its quarter and does nothing pushes out its own; and when all have been of use, the one whose last time is longest ago goes.

A block's body is checked by running it on the ledger its parent produced. The node keeps the ledgers of the 16 blocks it checked last at hand for that, on whatever branch they are. A block whose parent's ledger is not among them needs it rebuilt by replaying blocks, which the node only does once that block's branch has shown more work than its own chain.

The same test decides whether a block that a peer sends unasked is looked at. One that builds on the tip, or on a branch close behind (more work than the chain had 16 blocks ago, and the ledger before the block still at hand), is run and stored at once. Any other is kept as a header until its branch has the most work. The reason is that a branch sets its own dates, and the difficulty schedule counts from each branch's own first block: a branch that claims to have stood still since the chain began can make its later blocks for almost nothing. Such blocks are valid, and they never add up to more work than the real chain, so a node does not run them or write them to disk.

A block's body is matched to its header by the merkle root of its transactions. Two bodies can have the same root: one that repeats a transaction, or one that passes off two transaction ids side by side (64 bytes) as a transaction. Neither is the block's body. A node refuses both without holding it against the block, so a tampered copy cannot turn a node against the real one.

## The site

The files in [web](web) are the whole site: they are served as they are, and nothing is loaded from anywhere else. Only the cold wallet among them is made by a script (see below), and it is kept there ready made. A node serves them itself, next to its API, so `http://127.0.0.1:8442/` is the site of the node you run.

- **Wallet.** Choose **Create a wallet offline** or **Watch an existing address**. The browser remembers only the public address. **Stop watching** clears it. The dashboard shows available balances after the next rent charge and pending transactions, confirmed locks and backing, rent coverage and recent activity. **Receive** shows the address to share. **Send** prepares a transfer for review. **Buy stash** opens Governance. **Activity** lists up to 100 recent transactions involving the address. Confirmed balances, buyback payments and direct broadcast of an already signed transaction are under **Account details & advanced actions**.
- **Governance.** See the leading outcome and how long it must hold, demand in each market, and what each outcome means for confirmed orders. Preview a bid or offer to see how it would change market coverage and the leading outcome. The simulation adds the order to confirmed totals. Watching an address also shows the additional funds it would lock, taking pending orders into account. Expand past decisions to see the result and settlement. Orders cannot be cancelled. Only one market can settle, so both markets can use the same collateral.
- **Explorer.** Search by block height, block hash, transaction ID or address. A receipt shows whether the transaction is pending, confirmed with a block and confirmation count, or unknown to this node within its recent history. A submission can leave the queue and a chain reorganisation can change its status.
- **Mine.** The server's address and the username to put in a miner, the difficulty and what a block pays.

**Explorer and Mine** show the latest blocks and linked charts of network hashrate and difficulty. Choose the last 20, 50 or 90 blocks. Drag on a chart or use its arrow keys to inspect the same block on both charts. Each hashrate estimate uses expected work over up to ten preceding block intervals. A gap means no positive elapsed time was available. Expand a block row for exact values.

The site honors reduced motion settings. It serves two Latin variable fonts from [web/fonts](web/fonts), [Inter](web/fonts/inter-LICENSE.txt) from Fontsource 5.3.2 and [Space Grotesk](web/fonts/space-grotesk-LICENSE.txt) from Fontsource 5.3.1. Both ship under the SIL Open Font License. The standalone cold wallet uses system fonts.

The signing code is [web/lib/hashstash.js](web/lib/hashstash.js): SHA-256, SHAKE256, Ed448, addresses and the transaction encoding in plain JavaScript. It asks nothing of the browser's own cryptography, which a page has no access to when it is served over plain http, as a node serves its own site. The cold wallet signs with it, and the site uses it for addresses, amounts and the length of what it asks to have signed. The tests require it to produce the same bytes as the node's code for every kind of transaction, and to agree with the node on which signatures count.

### The cold wallet

The site signs nothing, so a key is never on a computer that is online unless its owner puts it there:

- **The cold wallet** is [web/cold.html](web/cold.html). The site saves it with the button "Download cold wallet", which is on the Wallet page before an address is given and on every request for a signature, and "cold wallet" at the foot of every page opens it. It is where a wallet is made and where what it sends is signed. It is one file with everything inside it, it works with no network, and its own policy forbids it any connection. Save it and open the saved file on a computer that is offline.
- **Its SHA-256** is `d192d41f7638caf7ffafdefc236ff850399a16917e9865b9906c1cf639967ab3`. The same file is in this repository, and a saved copy is that file if it has this hash, wherever it was saved from: compare the two before a passphrase is typed into it. `sha256sum hashstash-cold-wallet.html` prints a file's hash on Linux, `shasum -a 256 hashstash-cold-wallet.html` on a Mac and `certutil -hashfile hashstash-cold-wallet.html SHA256` on Windows. The script that builds the file writes its hash here, and a test fails if the two differ.
- **The wallet is a passphrase.** Its key is SHAKE256 of the passphrase's UTF-8 text, exactly as typed: capitals, spaces and every character count. The first 57 bytes of it are the seed of an Ed448 key. Typing the passphrase shows the address, so a new passphrase is a new wallet. Nothing is stored; the same passphrase gives the same key every time. Anyone who guesses the passphrase has the key, so it has to be long and unguessable.
- **The site watches.** Give the Wallet page your public address. Before requesting a signature, review the transaction, fee, any new locks and the estimated balance after rent and queued transactions. This estimate can change before inclusion.
- **Signing.** Keep the signing dialog open. Copy the request or choose **Save request** and take `hashstash-request.txt` to the offline device. Paste the request or use **Open request** in the saved cold wallet. Check all details and fees there before signing. The wallet displays the memo separately and signs only for its own address. Copy the reply or use **Save signed reply** to bring `hashstash-signed.txt` back. Anyone holding that reply can broadcast it. Paste it or use **Open signed reply**, then select **Broadcast**. The site checks the signed fields, sender, signature, chain, account and current minimum fee. Direct broadcast under advanced actions skips request matching.
- **Market orders.** Update the node, site and saved cold wallet together. A bid or offer needs the original signed proposal. The wallet verifies its transaction ID and signature, then displays the terms, price in EH per stash and amount for a full fill. Buyer costs round up to a whole hash and seller proceeds round down. The fee is separate. Existing orders can reduce the additional collateral needed because the two markets share a lock. The offline wallet cannot know whether a proposal is still open. If the proposal changes, review the new terms and generate a fresh request.
- **The ideal way** is written on the cold wallet itself. It is a computer that never goes online: a spare one kept offline, or one started without a network from a USB stick, with a system that forgets everything when switched off. A USB stick carries the file and each request to it, and the address and each signed transaction back. Disconnecting an everyday computer while the passphrase is typed is less than that, because whatever already runs on it can keep the passphrase and send it later. What a transaction does is read on the cold wallet, not on the site. The passphrase is one nobody can guess and is kept off anything that is online, and a new address is checked by typing the passphrase a second time before anything is sent to it.

What travels between the two ([web/lib/offline.js](web/lib/offline.js)):

```
request   hashstash:tx:<base64url JSON containing chain, from and tx>
order     hashstash:order:<base64url JSON containing chain, from, tx and proposalHex>
answer    hashstash:signed:<the signed transaction as hex>
```

A request names addresses and whole-number amounts. The cold wallet builds the transaction to sign from those fields and its own public key. For orders, `proposalHex` contains the signed proposal, including its memo. This evidence travels with the signing request only. It adds no on-chain bytes or fees. Older cold wallets reject the order prefix. The updated wallet rejects old order requests without the signed proposal. Other transaction types retain the existing request format.

The cold wallet is built from [cold](cold) and the site's own key and transaction code by `node scripts/build-cold.js`. A test fails if `web/cold.html` is not what the sources build; the same test runs the page's script and requires its signatures to equal the node's.

To look at the site without waiting for real blocks:

```
node test-support/preview.js    # a throwaway chain on small numbers, a block every few seconds
```

## Putting it on a server

[deploy](deploy) holds what a public node needs. [deploy/deploy.mjs](deploy/deploy.mjs) creates a server at Vultr and puts the project on it:

```
node deploy/deploy.mjs plans     # what servers cost
node deploy/deploy.mjs create    # create the server (this one costs money)
node deploy/deploy.mjs push      # copy the project there and start it; run again after any change
node deploy/deploy.mjs site      # after a change to the site only: copies web/ and leaves the node running, so miners stay connected
node deploy/deploy.mjs https     # once: a certificate for the server's address, and the site is served over https
node deploy/deploy.mjs open      # let miners and other nodes in: from here the chain can start
node deploy/deploy.mjs status
node deploy/deploy.mjs logs
```

On the server the node runs as a service under its own user, with its blocks in `/var/lib/hashstash`. Miners reach it on port 3333 and other nodes on 8443, once `open` has let them in: until then the firewall lets in only the site and ssh, so nobody mines a block before the operator means the chain to start. nginx serves the site and passes `/api/` on to the node; the two calls that list miners and peers with their addresses are not published: nginx refuses them, and the node itself answers them only to a request addressed to its own machine. What goes up is `src`, `web`, the six files in `deploy` that the server uses, `package.json` and this file: no wallet, no chain data and no keys.

The site is on plain http, port 80, until `https` has been run. That gets it a certificate from Let's Encrypt for the server's address itself, so the server needs no domain name. From then on nginx serves the site over https on port 443, and port 80 only sends browsers there. Running it installs Certbot on the server, accepts Let's Encrypt's subscriber agreement and opens an account with them that has no email address. A certificate for an address lasts six days. Certbot gets the next one when half of that is left and has nginx read it; if that failed until the six days were over, browsers would warn about the site until it worked again. `status` shows how long the present one lasts.

On any other Ubuntu server (x64), copy the folders `src`, `web` and `deploy` and the file `package.json` to `/opt/hashstash` and run `bash /opt/hashstash/deploy/install.sh` as root. `bash /opt/hashstash/deploy/https.sh <the server's address>` then gets the site its certificate, as `https` does above. Leave your wallet and any file of keys at home: everything in that folder can be read by every user of the server. The script stops if it finds `wallet.json` or a key file of this project's own tools there; any other it cannot know.

## Pointing an ASIC at it

1. Start the node so it listens on your network: `node src/cli.js node --stratum-host 0.0.0.0`.
2. In the miner's settings, where it asks for a pool, use:
   - URL: `stratum+tcp://<node address>:3333`
   - Worker / username: your address, optionally followed by `.rigname`
   - Password: anything
3. Each share that is also a block pays that block's whole reward to the address: its expected hashes, the stash that comes with them and the miner's part of the fees. This is solo mining: there is no pool that splits rewards.

The server supports version rolling (ASICBoost), variable share difficulty, `mining.suggest_difficulty`, and `d=<difficulty>` in the password. The share difficulty it sends is always a whole number of at least 1, and never harder than a block. A rented rig arrives through the rental market's proxy, which may pass on the rig's rolled version bits without asking for version rolling itself; those shares are accepted too.

### What the hardware insists on

A miner looks at the "previous block hash" of a job before it works on it. Whatsminer firmware (btminer 4.9.2, measured on a rented rig) works on a job only if the top 64 bits of that hash are zero. Given any other job it says nothing, keeps hashing the last job it accepted, and reconnects after 90 seconds. A block's hash has 64 zero bits at the top only when the block was mined at 2^32 times the easiest difficulty or more, about 300 PH/s for a one-minute block. This chain starts some 3,000 times below that, and its genesis block was never mined at all.

So a header does not carry the whole hash of the block before it. It carries that hash with the top 64 bits set to zero: the lower 192 bits, which still pin the block down. The rule is the same for every block, the genesis block included. A block's own hash, the one shown in the explorer and the one that must meet the target, is still the whole 256 bits. If two blocks ever had the same lower 192 bits, a node would keep the first it saw and refuse the second.

The header's version field carries one more thing. Its low 13 bits state the block time the block was mined for, in seconds: 60 to begin with. Governance sets the block time, and only the ledger knows what governance has decided; stating it in the header is what lets the difficulty of a run of headers be checked from the headers alone. Miners roll other bits of the version (the mask is `1fffe000`) and leave these alone.

Everything else about the job passed the same test on that rig unchanged: the height written the short way, coinbase outputs of zero, this chain's difficulty bits, no merkle branches, one-character job ids.

For hashrate rented at MiningRigRentals, [deploy/rigs.mjs](deploy/rigs.mjs) finds rigs, saves the server in the rental account and rents.

```
node deploy/rigs.mjs list --min 50 --max 300 --hours 24            # rigs free right now, cheapest per hash first
node deploy/rigs.mjs profile --host <server> --address <hash1...> --difficulty 524288   # save this chain's server, and the address it pays, in the rental account
node deploy/rigs.mjs profile                                       # what is saved for the server: where a rental mines, and the address it pays
node deploy/rigs.mjs rent --hours 96                               # rent the cheapest good rig of about 100 TH/s that is free right now
node deploy/rigs.mjs watch                                         # rentals that are running, and what they deliver
```

There is one set of saved settings for a server, and `rent` uses it. `profile` run again with another address changes the address that set pays; it does not add a second set.

`rent` spends bitcoin from the rental account's balance. It shows the rig, the length, the price and what will be left, and it pays only when it runs in a terminal and the word RENT is typed there; run any other way it shows the same and stops. A rig number after `rent` takes that rig instead of the cheapest.

The market judges a rig by its shares and wants one every 10 to 60 seconds. The server aims for one every 20 seconds by itself; `--difficulty` is where a rig starts, and about 4,650 times its TH/s is right (524288 for a rig of around 100 TH/s).

What has been verified: header hashing against Bitcoin's genesis block and block 1; job and share encoding against the example in the original Stratum documentation; the full connect-mine-submit path over TCP with the included CPU miner; and, on the live server, MiningRigRentals' own pool test from its servers in Europe and the United States (connect, subscribe, authorise, difficulty, work). On 2026-11-29 a rented Whatsminer (btminer 4.9.2, about 98 TH/s, arriving through MiningRigRentals' proxy) mined block 1 on the live server and went on to the job built on it. Before that the same rig was sent the job shape at heights 1, 2, 127, 128, 300, 40,000 and 70,000 from a test endpoint and worked on every one. On 2026-12-02 the chain was started again from its first block with the block time stated in the header, and the same rig found the new block 1 two minutes after the node came up: it works on jobs whose version states the block time in its low bits. The chain has been started again since, the last time on 2026-12-13 with the rules described here. Those restarts changed nothing in the job a miner is sent. On 2026-12-10 a rented Whatsminer of about 130 TH/s mined more than 450 blocks in seven hours, about one a minute, and in the three days after that, on the chain before the last restart, the same rig mined more than 3,500 blocks. Other makes of miner have not been tried.

## Money

| | Hashes | Stash |
|---|---|---|
| Role | reference currency, medium of exchange | store of value |
| Created by | mining: one per expected hash | mining: credited with the block reward, the same amount unless proposals have changed it; and proposals that pass |
| Changes hands by | transfers, and the two markets of a proposal | the two markets of a proposal only: holders offer, buyers bid |
| Destroyed by | instructions that burn, whatever the buyback does not spend buying stash, and the rounding when a market settles (less than one hash for each order) | the buyback: what it buys is burned |

Rent and fees destroy nothing by themselves. Rent and the buyback's part of every fee collect in the buyback, where they wait for the next proposal that is taken up.

Amounts are written in exahashes (EH). One exahash is 10^18 hashes, the unit hashrate is counted in: a rig doing 100 TH/s for a day has done 8.64 EH, and earns as much. Stash is written at the same scale and has no prefix: one stash is 10^18 of the units the chain counts, so a block that mints 1 EH credits 1 stash to begin with. The site, the cold wallet and the command line all show amounts this way, and the site and the command line take them this way: `1.5` is 1.5 EH, or 1.5 stash, and eighteen decimal places reach a single hash. The chain itself counts in single hashes, and so does everything a program reads: a transaction, the API, a proof.

## Ledger and state commitment

The ledger is account-based, not UTXO: each account id maps to its level (which gives its hashes), its stash, a nonce and the block it was created in.

- **Transactions** are committed the way Bitcoin does it: the header's merkle root covers the coinbase and every transaction. That is what miners hash.
- **State** is committed by a sparse Merkle tree over everything in the ledger that a rule reads: every account, the competing proposals and who backs them, the proposal under consideration with every order in its two markets, and the ledger totals (supply, the rent charged so far, the buyback, the governed parameters). Two things are in the ledger only to be shown, and no leaf holds them: a proposal's memo, and the list of who backed the proposal under consideration.
- **Where the root lives:** in a second output of each block's coinbase, the way Bitcoin carries its witness commitment. The 80-byte header keeps Bitcoin's layout.
- **Which state:** each block carries the root of the state it produces, the miner's own reward included. A block whose root does not match is rejected.

How the tree works:

- **Every leaf has a fixed place**, given by the bits of SHA-256 of its key: 0 goes left, 1 goes right. An empty branch has a fixed hash, and a branch holding one leaf is just that leaf, so the tree is only as deep as the number of leaves demands. Its shape depends only on what is in it, never on the order things happened.
- **A block rehashes only what it touches.** Changing a leaf changes the hashes between it and the root; every other branch is reused. Rent touches no account leaf at all: it moves the one total. Measured with 100,000 accounts: charging rent to all of them takes under a tenth of a millisecond, a block touching 50 accounts rehashes in about 1.5 ms, and a block in which 1,000 accounts run out and are deleted takes about 20 ms. Rebuilding the tree from every leaf takes about 750 ms.
- **Old versions stay valid.** Nodes are never modified; a new root points at the untouched branches of the old one.
- **Every miner gets its own root cheaply.** The node works out the state all miners share once per job, and each miner's reward moves a single leaf (and the totals with it, when the miner owed rent and the reward pays it).

To check a balance against the latest block:

```
node src/cli.js proof            # your balances as of the latest block
node src/cli.js proof <address>  # anyone's, including proof that an address has no account
```

The command line fetches the account, its Merkle proof, the ledger totals with their own Merkle proof, and the tip block's header and coinbase. It verifies all of it itself, including the block's proof of work, and it refuses a header that asks for less work than the easiest block the chain allows, and a proof for another address than the one it asked about.

What that shows is that a block with that much work behind it commits to those balances. It does not show that the block is on the chain with the most work, because the node picks the block. So the command prints the block's hash and the work its header carries, which is what making the answer up would cost, for you to compare with a second source. The totals are needed because an account stores a level: its hashes are that level minus the rent charged so far. Once the rent charged has passed the level it has none, and the difference is the rent it owes. At 100,000 accounts each of the two proofs is about 17 hashes long, a few more or fewer by where its leaf sits.

The tests rebuild the tree from scratch after every block and require it to equal the incrementally updated one. There is no separate light-client program yet, only the proof and its verification.

## Taking part in governance

```
node src/cli.js propose --raise 100 --price 2 --pay <address>:80 --burn 20 --backing 5
node src/cli.js back 1 --hashes 2               # put 2 EH more behind proposal 1
node src/cli.js proposals                       # what is under consideration, and the competition
```

To change a parameter, add steps to a proposal. They take effect only if it passes:

```
node src/cli.js propose --raise 1 --price 1 --burn 1 --backing 5 --halve rent --up window
```

Once a proposal is under consideration:

```
node src/cli.js bid 1 pass --hashes 50          # commit 50 EH to buy if it passes
node src/cli.js offer 1 fail --stash 10         # sell 10 stash at this price if it fails
node src/cli.js proposal 1
```

`--price` is EH per stash. Raising 100 EH for 50 stash gives a price of 2 EH per stash. An ≈ marks a rounded display price. The exact ratio determines settlement. The proposal mints `raise / price` stash if it passes. `--pay` and `--burn` together must account for the whole raise. `--pay` can be given up to 32 times. A memo goes on a proposal as on any transaction: `--memo-text`, `--memo` or `--memo-file`.

Rules this version adds where the description above is silent. Most of them live in [src/consensus.js](src/consensus.js):

- Bids are stated in stash wanted and lock the hashes needed to pay for it. `--hashes` converts for you.
- An auction fills when its bids cover its whole sell side. The buyback counts as a bid. A sell side with nothing on it is covered by no bids at all, so a fail market that holders have offered nothing into is filled.
- When the competition is full, the proposal that gives way to a better-backed newcomer is the least backed one, and of several equally backed the newest. It leaves the way every loser of the competition does, with its backing returned in full.
- The two markets say only what the people trading in them say. A proposer who holds stash can offer some into the fail market, cover the pass market alone, and so pass their own proposal if nobody else places an order during the stability window. One order from any holder stops that, if it is bigger than the margin the proposer left: an offer into the pass market, or a bid in the fail market. And since a flip restarts the window and a proposal has no expiry, one small order per window keeps a proposal open for as long as nobody trades against it. Somebody who holds stash has to be watching.
- Backing and orders cannot be withdrawn or cancelled. Orders stay locked until the proposal is decided, then everything unused is returned.
- The same hashes or stash back your orders in both auctions, because only one auction can settle.
- "Neither market is filled" is treated like the other two outcomes: once it has held through the stability window, the proposal closes and nothing happens. Orders are refunded, and the buyback is burned.
- The lead period and the stability window are lengths of time, and they are measured on a clock the ledger keeps. The clock counts time only while blocks are coming. Each block adds the time that passed before it, and never more than ten block times. Counted in blocks, a period could be rushed: after mining has stood still, the blocks that are owed come within seconds. Counted in plain time, it would run out while the chain stands still and nobody can place an order. On this clock a stop counts as ten block times at most, however long it was, and blocks that come fast count as the seconds they take.
- The time before a block is read off the dates of the blocks before it: it is how far the median date of the last eleven blocks moved with the block before. A block's own date does not count for it, so the ledger a block commits to does not depend on a date its miner is still choosing. A miner who finds a few of the blocks cannot move the clock, because the median of eleven dates is not theirs to set. Dates set ahead by a miner who finds most of them move it by no more than a block may be dated ahead, two hours, and that time is taken back: the clock stands still until the dates of honest blocks have caught up. Such a miner can hold the clock back by dating blocks early, and pays for it in difficulty, which goes by the same dates and doubles for every six hours held back. On a chain younger than eleven blocks the median is over the blocks there are, and moves on with every other block.
- When several proposals tie for the most backing, the current leader stays ahead if it is among them. Otherwise the oldest tied proposal wins by its smaller ID. Snapshot entry order has no effect.
- Outcomes are judged once per block. Rounding always goes against the trader by less than one hash per order and the difference is burned.
- Backing, bids and offers are signed for one specific proposal, so they can never land on a different one. The command line takes care of this.
- Keys are Ed448 (RFC 8032, with no context): a key's seed and its public key are 57 bytes each, a signature is 114. An address stands for the first 20 bytes of SHA-256 of the public key.
- Whether a signature counts is settled by the chain's own rules where Ed448 libraries could differ: the public key and the signature's point must be written in canonical form, neither may be one of the curve's four points of small order, and the signature's number must be below the order of the group. What is left is the one equation of RFC 8032, checked with both sides multiplied by four, as OpenSSL does: a key or a signature's point that has a point of small order added to it counts, in the node and in the site's own code alike. Nodes on different builds of Node.js therefore agree on every transaction.
- A transaction must pay at least the minimum fee for its length, or it is not accepted, and a new proposal needs a minimum backing. The minimum backing is a fraction of the block reward, like the rent. The minimum fee is not: it is an amount of hashes for each byte, 0.000125 EH to begin with (see [Fees and memos](#fees-and-memos)). It does not move with the hashrate, only when a proposal moves it. Unless you pass `--fee`, the command line pays exactly the minimum for the transaction's length, and it works that out itself: from its own starting amount and the steps the latest block's ledger totals record, not from what the node says the minimum is. An amount for a byte of more than ten times what the chain started with it does not pay unasked: it says what the fee would be and leaves it to `--fee`.
- The command line signs for its configured chain. For an automatic fee it checks the proof against the reported tip and confirmed account, retries once on disagreement and stops if they still disagree. For a bid or offer it checks the signed proposal against the quoted terms before converting any EH budget. Use a node you run or trust for the current chain tip, which proposal is open and which transactions are waiting.
- An amount is typed in exahashes, as digits with a point for decimals: `2`, `0.5`, `0.000001`. A comma is refused and not guessed at: read as setting thousands apart, the one in `0,006` would turn six thousandths into six. A letter after the number is refused as well. So is a word or an option a command does not know.
- No transaction is too long as such: one that fits in a block can be sent. A node refuses one that no block has room for, and stops keeping one that no block has room for any more after governance has made blocks smaller. A block takes waiting transactions in the order they arrived, passing over one it has no room left for. A node keeps at most 5,000 transactions waiting, and at most 16 MB of them, or one block's worth where a block has room for more.
- A node shows a proposal's memo with the proposal. For the 500 proposals that closed last it keeps the memo at hand; an older one is in the block that carried the proposal.
- The whole fee of a transaction is split between the miner and the buyback, not only the minimum. If it does not divide evenly, the odd hash goes to the buyback.
- The stash a block credits is counted on its reward only. The miner's part of the fees is hashes that already existed, and brings no stash.
- Every governed number moves the same way: a proposal halves it or raises it by half, and cannot name a value. The block a step locks in at still runs on the old number; the next block uses the new one.
- A header that states another block time than the ledger has set is refused when its block is checked, like one that commits to the wrong ledger state.

## Parameters

All in [src/params.js](src/params.js). There is one network, and these are its numbers.

| | |
|---|---|
| First block | as hard as 100 TH/s needs for one block a minute: difficulty about 1.4 million |
| Easiest block | Bitcoin difficulty 1 |
| Proposals competing at once | 10. When it is full, more backing than the least-backed one has gets a new one in |
| Stratum port / API port / port for other nodes | 3333 / 8442 / 8443 |

Starting values of the nine numbers proposals can halve or raise by half:

| | |
|---|---|
| Block time | 60 seconds |
| Block size | at most 100,000 bytes: about 400 transfers a block. That is the room Bitcoin began with, a megabyte per ten minutes, at a block a minute |
| Stash credited to a block's miner | the whole block reward: as much stash as hashes |
| Rent per account per block | 1 / 2^30 of a block reward (a year costs about 1/2,000 of one) |
| Minimum fee for each byte of a transaction | 0.000125 EH, whatever the block reward: 0.030125 EH for a plain transfer |
| Minimum backing for a new proposal | 1% of a block reward |
| Lead period (how long the best-backed proposal must lead) | 360 block times: 6 hours |
| Stability window (shortest the two markets can run) | 360 block times: 6 hours |
| Fee split, miners : buyback | 1 : 1 |

An amount is never less than 1 hash, and the stash credit never less than the smallest amount of stash.

Difficulty adjusts every block (ASERT, anchored at block 1 and its difficulty), and never goes below the easiest block. Because the reward equals the difficulty, a miner earns the same per hash whatever the difficulty is.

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
GET  /peers               connected nodes
GET  /proof/<address>     balances as of the tip (or proof that the address has no account), with the proof
```

`/status` includes what the next block credits its miner in hashes and in stash, the rent per block, the fee split, the buyback, the block time and block size in force, how many times each parameter has been raised by half and halved, how many nodes are connected, and whether this node is still catching up. Its `minimums` are the fee for each byte of a transaction (`feePerByte`) and the backing of a new proposal. `/account` includes the block the account was created in, which a transaction must name, and how many blocks of rent its hashes cover. `/block` takes a height, a block's hash or `latest`, and lists the block's transactions with their fields. Each has its `size` in bytes, its `fee`, and its `memo` as hex (or `null`) with `memoBytes`, the memo's length. `/block` gives a memo whole, and so does `/proposal` for a proposal that is not yet decided and for the 500 that closed last. `/mempool` and `/proposals`, which list many at once, give the first 256 bytes of a longer one, and `memoBytes` still says how long it is. A posted transaction can be as long as a block has room for.

The account's `pending` projection includes the next rent charge and this node's queue, before mining rewards and market settlement. The maximum signed transaction size is `/status` → `nextBlock.maxTxBytes`.

`/tx/<id>` and `/activity/<address>` cover the queue and the most recent 1,440 blocks or 4 MiB of blocks, whichever limit comes first. The latest block is always included in full. Responses give the inclusive range in `fromHeight` and `tipHeight` and identify the tip by hash. On an empty chain `fromHeight` is null. Transaction status is `pending`, `confirmed` or `unknown`. An unknown ID can be older than the index. Activity lists pending entries first, then confirmed entries, newest first, with a maximum of 100 results. The `more` flag indicates additional entries within the index. Both endpoints preview at most 256 memo bytes.

The proposal response gives `price` as a decimal string in EH per stash and `priceApproximate` as a boolean. Use `raise` and `mint` for exact arithmetic. A proposal's status is `competing`, `dropped` (lost the competition, backing returned), `open` (under consideration), or `minted` (it passed) / `rejected` (it failed) / `unfilled` (neither market filled) once decided. The API keeps the mechanism's own names throughout: `mint` is the pass market and `nonmint` the fail market.

The node stores each checked block in `data/blocks.dat` with its own checksum. At startup it evaluates branches in their original storage order. A checksum error, inconsistent lengths or a later intact record after damage stops startup and leaves the file unchanged. Restore a backup or investigate a separate copy. The node can trim a consistent partial final write or limited zero padding after it has successfully loaded the preceding chain.

A node must obtain an exclusive lock before opening a data folder. Folder aliases resolve to the same path. Linux can recover a stale socket after a crash. On other Unix systems, verify that no writer remains and that `in-use.sock` is a stale socket before removing it. Snapshot cleanup errors are logged and retried without delaying confirmation or notifications.

Beside the blocks the node writes down the ledger, so that it does not have to run the chain from its first block to know it. Every 64 blocks the ledger after that block goes to `data/ledger-<height>-<hash>.json`. Of these files the two newest are kept, and the two newest at every doubling of that distance (every 128 blocks, 256, 512 and so on): they are close together near the tip and few further back, 14 of them after a year. On start the node reads the newest one and runs only the blocks after it. A switch to another branch starts from the ledger at the fork if that is still at hand, and otherwise from the file nearest before the fork. A ledger from disk is used only if it has the state root its block commits to, so a file that is damaged, or that somebody else wrote, is found out, and the blocks are run instead. No leaf of the state tree holds a proposal's memo, so the memo of each open proposal in the file is held against the transaction that entered it. The list of who backed the proposal under consideration is in no leaf either, and nothing checks it: no rule reads it, and a node only shows it. `data/outcomes.log` has a line for every block that says what it did: what it credited its miner, the rent it charged, the proposals it decided. That is what the explorer shows for a block, and a ledger does not hold it. A running node keeps little of it in memory: what a block credited and charged is read from its line when the block is asked about. Of a stored block it keeps the header if the block is on the chain, and reads it from `blocks.dat` if it is on another branch. `blocks.dat` alone is a whole data folder: a node that finds nothing else runs every block once and writes the rest down again. Measured on a chain of 10,000 blocks: a start takes 0.4 seconds with the ledger on disk and 2.6 seconds running every block, and a ledger of 100,000 accounts is 9 MB and is read back in 2 seconds.

## Code

| File | What it holds |
|---|---|
| [src/params.js](src/params.js) | the network's numbers |
| [src/pow.js](src/pow.js) | Bitcoin header, compact targets, work, difficulty adjustment |
| [src/block.js](src/block.js) | a block's layout, and the limits on its size |
| [src/consensus.js](src/consensus.js) | balances, block reward and the miner's stash credit, rent and deletion, the fee split and the buyback, the competition, the two auctions, the governed parameters |
| [src/statetree.js](src/statetree.js), [src/proof.js](src/proof.js) | the sparse Merkle state tree, balance proofs and their verification |
| [src/chain.js](src/chain.js) | the tree of blocks, which branch is the chain, switching branches, block validation, storage, mempool |
| [src/ledgerfile.js](src/ledgerfile.js) | the ledger written to disk every 64 blocks, and the line that says what each block did |
| [src/p2p.js](src/p2p.js) | talking to other nodes: handshake, catching up, passing on blocks and transactions |
| [src/stratum.js](src/stratum.js) | Stratum v1 mining server |
| [src/places.js](src/places.js) | who gets a place when nodes and miners call, and who gives one up |
| [src/coinbase.js](src/coinbase.js), [src/merkle.js](src/merkle.js) | Bitcoin-format coinbase and merkle tree |
| [src/tx.js](src/tx.js), [src/keys.js](src/keys.js) | transactions, Ed448 keys, `hash1...` addresses |
| [src/api.js](src/api.js) | HTTP API, and the site's files |
| [src/node.js](src/node.js) | a node put together: the chain, the network, the mining server and the API, on one data folder |
| [src/cli.js](src/cli.js), [src/commands.js](src/commands.js) | the command line: where it starts, and its commands |
| [src/miner.js](src/miner.js) | CPU miner that speaks Stratum |
| [src/mining.js](src/mining.js) | solving a block inside the program, for the tests and the demo |
| [src/util.js](src/util.js), [src/bech32.js](src/bech32.js) | hashing, bytes and amounts; the Bech32 writing of addresses |
| [web](web) | the site: [web/app.js](web/app.js) the pages, [web/lib/hashstash.js](web/lib/hashstash.js) keys and signing in the browser, [web/lib/offline.js](web/lib/offline.js) requests for a signer elsewhere, [web/cold.html](web/cold.html) the cold wallet, [web/art](web/art) the pictures |
| [cold](cold), [scripts/build-cold.js](scripts/build-cold.js) | the cold wallet's page, and the script that puts it and its code into one file |
| [deploy](deploy) | the server: creating it, the install script, the script that gets the site its certificate, the service and the nginx site; and [deploy/rigs.mjs](deploy/rigs.mjs), renting hashrate |
| [scripts/demo.js](scripts/demo.js) | the demo: the rules on small numbers, from a first block to two governance rounds |
| [test](test), [test-support](test-support) | the tests, and what they share: the small numbers, the preview node |

## Not in this version

- The network layer is a first version. It has been tested between nodes on one machine, and tried once across the internet with two nodes: a new one caught up with the first node's chain and followed its next block. What it lacks:
  - A node knows only the peers it is told about. There is no peer discovery.
  - A peer that misbehaves is disconnected but not banned, so it can connect again.
  - Nothing limits how often a peer may send or ask, and a miner has no deadline for its first share. What a peer can make a node do for nothing is kept small instead: a transaction costs a signature check only when everything else about it is in order, headers are answered from memory, and a connection that does nothing is the first to go when the places are all taken. Blocks are still read from disk for whoever asks, up to eight megabytes an answer.
  - Places are counted by address. Someone with as many addresses as there are places can keep pushing out every caller that has not been of use yet.
  - A node that joins does not get the transactions already waiting on other nodes, only the ones sent after it connected. Transactions that return to waiting after a switch of branches are not announced again either.
  - Switching branches does work twice. Every block of the branch that wins is run again at the switch, all but its newest, however short the branch. And the ledgers at hand are those of the 16 blocks checked last on any branch, so a branch's own blocks push the chain's out: once the blocks on the two sides of the fork come to more than 15 (a branch of nine against eight of the chain's), the ledger at the fork is gone, and the blocks between the nearest ledger file and the fork are run again as well. For a fork 16 blocks back or more they are run twice.
  - A node asks for blocks only along the header chain with the most work. If the node that showed it those headers goes away and no connected node has that branch, it stays where the branches part until a chain it can get outweighs those headers, or until it is restarted.
  - When a connection is replaced (the other node restarted, or one of two connections between the same pair was closed), blocks can be asked of a node that does not have them, and catching up then waits twenty seconds for every sixteen blocks. After the node it was catching up from restarts, a node asks again only at its next five-second check.
  - The limit on headers of other branches is a number, not a proof. It holds memory down, and it relies on a cheap header having little work behind it; a flood of them costs a node time to look at and throw away.
  - Two connections with the same address at the other end (two nodes behind one router) are told apart by the number each node sends in its hello. Someone at that same address can repeat the number and end the other connection.
- The index of blocks is kept in memory, about 400 bytes per block, and beside it the chain's headers end to end, 80 bytes each, in one piece of memory that is doubled whenever it is full: about 300 MB together for a year of one-minute blocks. What a block credited and charged is not in it, nor is the header of a stored block on another branch, and each is one short read from disk when it is asked for (measured: about 0.01 milliseconds). A start reads every stored block to build the index, without running them: that is most of the 0.4 seconds above, and it grows with the chain.
- The work one block can ask of a node has no ceiling. Every account that runs out of rent in a block, every backer refunded when a proposal is taken up and every order settled when one closes is handled in that block. Measured: about 3 seconds for 100,000 accounts running out at once.
- Mined by one model of ASIC so far, a Whatsminer rented through a marketplace (see [What the hardware insists on](#what-the-hardware-insists-on)). Other firmware may insist on other things.
- The command line's wallet file holds its key in plain text. The site holds no key, and the cold wallet stores nothing.
- Activity is limited to recent transactions the address signed and direct transfers it received. It excludes mining rewards, rent and settlement credits. Use the original block to inspect older transactions.
- The site's certificate is for the server's address, not for a name, and such a certificate lasts six days. The server renews it by itself; nobody is told if that stops working, short of looking at `node deploy/deploy.mjs status`.
