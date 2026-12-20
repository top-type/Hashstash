// A walkthrough of the rules on a throwaway in-memory chain. The numbers are scaled down
// (blocks this computer finds in a second or two, periods of a few seconds) so that it
// finishes in about a minute; the rules are the network's own.
//   1. a miner connects over Stratum and mines hashes, one coin per expected hash
//   2. stash accrues on the ledger clock for sale when a market settles
//   3. an account memo adds to the bytes paying rent, and a small account expires
//   4. proposals compete on hash backing; the best-backed one is taken under consideration,
//      and its backing joins the buyback (all the rent, half of every transaction fee)
//   5. its two conditional auctions run, pass and fail; it passes, the buyback buys and
//      burns its share, and the instruction halves the rent
//   6. next round: the proposal fails, the scheduled sale settles, and a holder sells alongside it
//
// Run with: npm run demo
import { getParams, SECONDS_PER_DAY } from '../src/params.js';
import { startNode } from '../src/node.js';
import { StratumMiner } from '../src/miner.js';
import { keyFromSeed, generateSeed, encodeAddress } from '../src/keys.js';
import { signTx, txSize } from '../src/tx.js';
import { exa, human, toHex } from '../src/util.js';
import { targetToBits, bitsToTarget, work, hashHeader } from '../src/pow.js';
import { audit, rentPerBlock } from '../src/consensus.js';
import { accountSize } from '../src/statetree.js';

const say = (line = '') => console.log(line);
// Hashes are written in exahashes and stash in stash, as everywhere. This chain is mined by one
// CPU, so they are small ones.
const eh = (n) => `${exa(n)} EH`;
const asStash = (n) => `${exa(n)} stash`;
/** How a proposal ended, in the words people read: the node's own are minted, rejected and unfilled. */
const ended = (p) => ({ minted: 'has passed', rejected: 'has failed' })[p.status] ?? `is ${p.status}`;

// Measure this machine so the demo chain produces a block every second or two.
function measureHashrate() {
  const header = Buffer.alloc(80);
  const started = process.hrtime.bigint();
  let count = 0;
  while (process.hrtime.bigint() - started < 300_000_000n) {
    for (let i = 0; i < 2000; i++) {
      header.writeUInt32LE(count++, 76);
      hashHeader(header);
    }
  }
  return (count * 1e9) / Number(process.hrtime.bigint() - started);
}

const hashrate = measureHashrate();
// The first block, which here is also the easiest allowed, takes this CPU about 0.4 seconds; difficulty adjusts from there.
const firstBits = targetToBits((1n << 256n) / BigInt(Math.max(Math.round(hashrate * 0.4), 2)));
const firstReward = work(bitsToTarget(firstBits));
const demoStashPerSecond = firstReward / 20n;
const params = getParams({
  initialBits: firstBits,
  easiestBits: firstBits,
  targetSpacing: 2,
  asertHalflife: 20,
  leadPeriod: 3,
  stabilityWindow: 4,
  // Scale the demo rate to this CPU so the first bidders can afford the
  // stash scheduled while they mine, transfer hashes and compete.
  stashPerDay: demoStashPerSecond * SECONDS_PER_DAY,
  minBackingDivisor: 100, // scale backing to the balances available in this short demo
  // Leave at least four hashes per byte so halving the rate is visible on a slow CPU.
  rentDivisor: Math.min(100_000, Number(firstReward / 4n)),
  minFee: BigInt(Math.max(Math.round((hashrate * 0.4) / 2_410_000), 1)), // and a transaction pays at least this for each of its bytes: a plain transfer, 241 bytes, about 1/10,000 of the first block's reward
  startDifficulty: 0.0001,
});

const people = {};
for (const name of ['Alice', 'Bob', 'Carol', 'Dave', 'Erin']) {
  const key = keyFromSeed(generateSeed());
  people[name] = { name, key, id: toHex(key.id), address: encodeAddress(params.hrp, key.id) };
}
const nameOf = (id) => Object.values(people).find((p) => p.id === id)?.name ?? id.slice(0, 8);

const node = await startNode({ params, apiPort: 0, stratumPort: 0, p2pPort: 0 });
const { chain } = node;
const api = `http://127.0.0.1:${node.api.port}`;
const balance = (name) => chain.state.account(people[name].id);

async function until(condition, what) {
  const deadline = Date.now() + 240_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Signs a transaction, posts it to the node's HTTP API and waits for it to be mined. Returns its length in bytes and the fee it paid. */
async function transact(name, fields) {
  const person = people[name];
  const account = chain.pendingState().account(person.id);
  // A transaction names the block its account was created in, and pays for its length: here the least the chain takes for each byte.
  const named = { nonce: account.nonce, born: account.born, ...fields };
  const size = txSize(named);
  const fee = chain.minimums().feePerByte * BigInt(size);
  const raw = signTx({ ...named, fee }, person.key, chain.chainId);
  const response = await fetch(`${api}/tx`, { method: 'POST', body: JSON.stringify({ hex: toHex(raw) }) });
  const body = await response.json();
  if (!response.ok) throw new Error(`${name}'s transaction was refused: ${body.error}`);
  await until(() => !chain.mempool.some((entry) => entry.idHex === body.id), 'the transaction to be mined');
  return { size, fee };
}

function table(names) {
  say(`     ${'name'.padEnd(7)} ${'hashes'.padEnd(25)} stash`);
  for (const name of names) {
    const a = balance(name);
    say(`     ${name.padEnd(7)} ${eh(a.hashes).padEnd(25)} ${asStash(a.stash)}`);
  }
}

let quiet = false;
chain.on('block', (b) => {
  if (!quiet) say(`   block ${String(b.height).padStart(2)}  +${eh(b.reward)} to ${nameOf(b.minerId)}  (the work its target is expected to take: ${eh(work(bitsToTarget(b.bits)))})`);
});

/** Enters a proposal into the competition and returns its number. */
async function enter(name, fields) {
  const number = chain.pendingState().nextProposalId;
  await transact(name, { type: 'propose', ...fields });
  return number;
}

/** Waits until the proposal is taken under consideration, and returns it. */
async function consider(number) {
  await until(() => chain.state.active?.id === number, `proposal ${number} to be taken under consideration`);
  return chain.state.active;
}

async function decided(number) {
  await until(() => chain.proposal(number).status !== 'open', `proposal ${number} to be decided`);
  return chain.proposal(number);
}

const miner = new StratumMiner({ port: node.stratum.port, address: people.Alice.address, worker: 'cpu' });
try {
  say('hashstash demo: a throwaway chain in memory');
  say(`This CPU does about ${human(BigInt(Math.round(hashrate)))}H/s.`);
  say();
  say(`1. Mining. Alice's miner connects to stratum+tcp://127.0.0.1:${node.stratum.port} with her address as username.`);
  await miner.connect();
  await until(() => chain.tip.height >= 4, 'the first blocks');
  say('   Alice sends 30% of her hashes to Bob.');
  const plain = await transact('Alice', { type: 'transfer', to: people.Bob.id, amount: (balance('Alice').hashes * 3n) / 10n });
  say(`   The fee is paid on the length of a transaction: ${eh(plain.fee)} for the ${plain.size} bytes of this one.`);
  await until(() => chain.tip.height >= 8, 'eight blocks');

  say();
  say(`2. Stash. This demo schedules ${asStash(demoStashPerSecond)} per second of chain time.`);
  quiet = true;
  say(`   ${asStash(chain.state.pendingStash)} is waiting for the next proposal. Supply is still ${asStash(chain.state.stashSupply)}. Alice has mined ${eh(chain.state.minted)}.`);
  const memo = Buffer.from('for Carol, with thanks').toString('hex');
  const noted = await transact('Alice', { type: 'transfer', to: people.Carol.id, amount: (balance('Alice').hashes * 4n) / 10n, memo });
  say('   Alice also sends hashes to Carol. Both can use their hashes to buy stash at auction.');
  say(`   Her transfer memo, "for Carol, with thanks", stays with the payment. The fee is ${eh(noted.fee)} for ${noted.size} bytes.`);
  if (noted.size !== plain.size + memo.length / 2 || noted.fee <= plain.fee) throw new Error('demo check failed: a memo should cost what its bytes cost');
  table(['Alice', 'Bob', 'Carol', 'Dave']);
  if (balance('Alice').stash !== 0n || chain.state.stashSupply !== 0n) {
    throw new Error('demo check failed: no stash should exist before the first auction settles');
  }

  // ------------------------------------------------------------------ rent
  say();
  const rentNow = () => chain.rent();
  say('3. Rent. Each block charges for every byte of the account, including its address and public memo.');
  const note = 'Carol’s workshop';
  const hex = Buffer.from(note).toString('hex');
  if (balance('Carol').memo !== null) throw new Error('demo check failed: a transfer should never edit the recipient’s account memo');
  await transact('Carol', { type: 'setmemo', memo: hex });
  const carol = chain.state.accounts.get(people.Carol.id);
  const bytes = accountSize(carol);
  const extra = bytes - accountSize({ ...carol, memo: null });
  if (carol.memo !== hex || extra !== Buffer.byteLength(note)) throw new Error('demo check failed: account memo bytes must count toward rent');
  say(`   Carol sets her own public account memo to "${note}". It adds ${extra} bytes to her account.`);
  say(`   Next block, her ${bytes} bytes cost ${eh(rentNow() * BigInt(bytes))} at ${eh(rentNow())} per byte.`);
  say(`   Rent joins the buyback along with half of each fee. The buyback holds ${eh(chain.state.buyback)}.`);
  const forErin = rentNow() * BigInt(accountSize(chain.state.accounts.get(people.Bob.id))) * 7n / 2n;
  await transact('Alice', { type: 'transfer', to: people.Erin.id, amount: forErin });
  const erinBorn = balance('Erin').born;
  const erinBytes = accountSize(chain.state.accounts.get(people.Erin.id));
  say(`   Alice sends Erin ${eh(forErin)} in block ${erinBorn}. Her ${erinBytes}-byte account has enough for ${forErin / (rentNow() * BigInt(erinBytes))} blocks at the current rate.`);
  await until(() => !chain.state.accounts.has(people.Erin.id), "Erin's account to run out");
  const last = chain.tip.height;
  say(`   Block ${last}: Erin's hashes no longer cover the rent, so her account is deleted. It lasted ${last - erinBorn - 1} blocks after the one that created it.`);
  say('   What she had left went to the buyback. If her address is funded again it is a new account.');
  if (chain.blockSummary(last).accountsDeleted !== 1) throw new Error('demo check failed: exactly one account should have been deleted');

  // ------------------------------------------------------------------ round 1
  say();
  say('4. The competition. Proposals are backed with hashes; the best backed gets under consideration.');
  const raise = (balance('Carol').hashes / 8n) * 2n; // even, so the price of 2 divides exactly
  const mint = raise / 2n;
  const toDave = (raise * 4n) / 5n;
  const first = await enter('Bob', {
    raise,
    mint,
    burn: raise - toDave,
    payments: [{ to: people.Dave.id, amount: toDave }],
    steps: [{ param: 'rent', direction: 'halve' }],
    backing: raise / 10n,
  });
  say(`   Proposal ${first} (Bob): raise ${eh(raise)} at 2 EH per stash, pay ${eh(toDave)} to Dave, burn the rest, and halve the rent.`);
  say(`   Backed with ${eh(raise / 10n)}.`);
  const rival = await enter('Carol', { raise: 1000n, mint: 1000n, burn: 1000n, payments: [], steps: [], backing: raise / 8n });
  say(`   Proposal ${rival} (Carol): raise ${eh(1000n)} and burn it. Backed with ${eh(raise / 8n)}: it takes the lead.`);
  await transact('Alice', { type: 'back', proposal: first, key: chain.proposal(first).key, amount: raise / 10n });
  say(`   Alice backs proposal ${first} with ${eh(raise / 10n)} more: it now leads with ${eh(chain.proposal(first).backed)}.`);
  const carolBefore = balance('Carol').hashes;
  const p1 = await consider(first);
  const openedAt = p1.leaderAt;
  if (p1.baseMint !== BigInt(openedAt) * demoStashPerSecond) throw new Error('demo check failed: the schedule should cover every second before trading opened');
  say(`   Block ${p1.takenUp}: proposal ${first} held the lead for ${params.leadPeriod * params.targetSpacing} seconds and is taken under consideration.`);
  say(`   Its backing of ${eh(p1.buyback - p1.collected)} joins the ${eh(p1.collected)} the buyback held: a buyback of ${eh(p1.buyback)} in all.`);
  say(`   Proposal ${rival} is out, and Carol has her backing back.`);
  if (balance('Carol').hashes <= carolBefore || p1.buyback === 0n) throw new Error('demo check failed: the rival should be refunded and what the buyback held should be part of it');

  say();
  say('5. Under consideration: two conditional auctions at 2 EH per stash.');
  say(`   Both auctions offer ${asStash(p1.baseMint)} from the schedule. Pass also offers ${asStash(mint)} to fund Bob's proposal.`);
  say(`   The buyback bids for ${asStash(p1.buybackStash)} in each auction. Neither fills yet.`);
  if (p1.leader !== 'none') throw new Error('demo check failed: the first buyback should fall short of the scheduled sale');
  const rentShare = () => params.rentDivisor * 2 ** chain.state.steps.rent.halve; // denominator of the per-byte rate
  await transact('Alice', { type: 'bid', proposal: first, key: p1.key, auction: 'mint', stash: p1.baseMint });
  say(`   Alice bids for ${asStash(p1.baseMint)} in the pass auction.`);
  await transact('Carol', { type: 'bid', proposal: first, key: p1.key, auction: 'mint', stash: mint });
  say(`   Carol bids for ${asStash(mint)} in the pass auction. With the buyback's bid it is filled, and pass leads.`);
  const shareBefore = rentShare();
  const done1 = await decided(first);
  say(`   Block ${done1.resolved}: proposal ${first} ${ended(done1)}.`);
  say(`   ${asStash(done1.result.stashMinted)} minted. Alice got ${asStash(balance('Alice').stash)} and Carol got ${asStash(balance('Carol').stash)}.`);
  say(`   The scheduled sale raised ${eh(done1.result.baseBurned)}, all burned.`);
  say(`   The buyback bought the other ${asStash(done1.result.stashBurned)} for ${eh(done1.result.buybackSpent)}, and that stash was burned.`);
  say(`   The ${eh(done1.result.buybackBurned)} of the buyback that bought nothing was burned too.`);
  say(`   Dave was paid ${eh(done1.result.paidByInstruction)} out of the proposal's raise. Stash supply is now ${asStash(chain.state.stashSupply)}.`);
  if (done1.result.baseMinted !== p1.baseMint || done1.result.baseBurned !== 2n * p1.baseMint ||
      done1.result.stashMinted !== p1.baseMint + mint || chain.state.stashSupply !== done1.result.stashMinted - done1.result.stashBurned) {
    throw new Error('demo check failed: pass should mint the scheduled and additional stash and burn the scheduled proceeds');
  }
  say(`   Rent per byte falls from 1/${shareBefore} to 1/${rentShare()} of the block reward.`);
  say(`   At the current reward that is ${eh(rentNow())} per byte per block instead of ${eh(chain.next.reward / BigInt(shareBefore))}.`);
  if (done1.status !== 'minted') throw new Error('demo check failed: the first proposal should have passed');
  if (chain.state.steps.rent.halve !== 1 || chain.state.steps.rent.up !== 0 || rentPerBlock(chain.state, chain.next.reward, params) !== chain.next.reward / BigInt(params.rentDivisor * 2)) {
    throw new Error('demo check failed: the rent should have been halved');
  }

  // ------------------------------------------------------------------ round 2
  say();
  say('6. The next round.');
  const backing2 = balance('Carol').hashes / 5n;
  const second = await enter('Carol', { raise, mint, burn: raise, payments: [], steps: [], backing: backing2 });
  say(`   Proposal ${second} (Carol): raise ${eh(raise)} at 2 EH per stash and burn it. Backed with ${eh(backing2)}.`);
  const p2 = await consider(second);
  if (p2.baseMint !== BigInt(p2.leaderAt - openedAt) * demoStashPerSecond) throw new Error('demo check failed: the next schedule should include time spent trading');
  say(`   Block ${p2.takenUp}: it is taken under consideration. Its buyback of ${eh(p2.buyback)}, ${eh(p2.collected)} of it collected before, bids for ${asStash(p2.buybackStash)} in both auctions.`);
  const before2 = chain.state.stashSupply;
  const selling = balance('Carol').stash / 2n;
  await transact('Carol', { type: 'offer', proposal: second, key: p2.key, auction: 'nonmint', stash: selling });
  say(`   In fail, Carol offers ${asStash(selling)} alongside the ${asStash(p2.baseMint)} scheduled since the last proposal opened.`);
  await transact('Alice', { type: 'bid', proposal: second, key: p2.key, auction: 'nonmint', stash: p2.baseMint + selling });
  say(`   Alice bids for ${asStash(p2.baseMint + selling)} in fail. That covers everything on sale.`);
  const done2 = await decided(second);
  say(`   Block ${done2.resolved}: proposal ${second} ${ended(done2)}. Only the scheduled ${asStash(done2.result.baseMinted)} was minted and its ${eh(done2.result.baseBurned)} burned. No instruction ran.`);
  say(`   Carol received ${eh(done2.result.paidToSellers)}. The buyback bought and burned ${asStash(done2.result.stashBurned)}.`);
  say(`   Stash supply: ${asStash(before2)} -> ${asStash(chain.state.stashSupply)}.`);
  if (done2.status !== 'rejected' || done2.result.stashMinted !== p2.baseMint || done2.result.baseBurned !== 2n * p2.baseMint ||
      done2.result.paidToSellers !== 2n * selling || chain.state.stashSupply !== before2 + p2.baseMint - done2.result.stashBurned) {
    throw new Error('demo check failed: fail should settle the scheduled sale and pay Carol for her offer');
  }

  say();
  say(`Final state at block ${chain.tip.height}:`);
  table(['Alice', 'Bob', 'Carol', 'Dave']);
  let totalWork = 0n;
  for (let h = 1; h <= chain.tip.height; h++) totalWork += work(bitsToTarget(chain.index[h].bits));
  audit(chain.state);
  say(`   Hashes mined: ${eh(chain.state.minted)} = the work all ${chain.tip.height} blocks were expected to take: ${chain.state.minted === totalWork ? 'yes' : 'NO'}.`);
  say(`   All hashes and all stash are accounted for (mined ${eh(chain.state.minted)}, burned ${eh(chain.state.burned)}, ${eh(chain.state.buyback)} in the buyback).`);
  if (chain.state.minted !== totalWork) throw new Error('demo check failed: supply does not equal total work');
} finally {
  miner.stop();
  await node.close();
}
