// A throwaway in-memory chain with an easy target and a controlled clock. The first
// block comes from Stratum. Each later block is solved on demand, so time spent
// reading, signing or posting orders never advances the governance clock.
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
import { once } from 'node:events';
import { getParams, SECONDS_PER_DAY } from '../src/params.js';
import { Chain } from '../src/chain.js';
import { ApiServer } from '../src/api.js';
import { StratumServer } from '../src/stratum.js';
import { mineBlock } from '../src/mining.js';
import { StratumMiner } from '../src/miner.js';
import { keyFromSeed, generateSeed, encodeAddress } from '../src/keys.js';
import { signTx, txSize } from '../src/tx.js';
import { exa, sha256d, toHex } from '../src/util.js';
import { bitsToTarget, work } from '../src/pow.js';
import { audit, rentPerBlock } from '../src/consensus.js';
import { accountSize } from '../src/statetree.js';

const say = (line = '') => console.log(line);
// Hashes are written in exahashes and stash in stash, as everywhere. This chain is mined by one
// CPU, so they are small ones.
const eh = (n) => `${exa(n)} EH`;
const asStash = (n) => `${exa(n)} stash`;
/** How a proposal ended, in the words people read: the node's own are minted, rejected and unfilled. */
const ended = (p) => ({ minted: 'has passed', rejected: 'has failed' })[p.status] ?? `is ${p.status}`;

// About 16,384 expected hashes per block. At this reward, halving the
// per-byte rent takes it from two atomic hashes to one.
const firstBits = 0x1f03ffff;
const demoStashPerSecond = work(bitsToTarget(firstBits)) / 20n;
const params = getParams({
  initialBits: firstBits,
  easiestBits: firstBits,
  targetSpacing: 2,
  leadPeriod: 3,
  stabilityWindow: 4,
  stashPerDay: demoStashPerSecond * SECONDS_PER_DAY,
  minBackingDivisor: 100,
  rentDivisor: 8192,
  minFee: 1n,
});

const people = {};
for (const name of ['Alice', 'Bob', 'Carol', 'Dave', 'Erin']) {
  const key = keyFromSeed(generateSeed());
  people[name] = { name, key, id: toHex(key.id), address: encodeAddress(params.hrp, key.id) };
}
const nameOf = (id) => Object.values(people).find((p) => p.id === id)?.name ?? id.slice(0, 8);

let now = params.genesisTime + params.targetSpacing;
const chain = new Chain({ params, clock: () => now });
const api = new ApiServer({ chain });
const balance = (name) => chain.state.account(people[name].id);
let confirmed = 0;

async function firstBlock() {
  const server = new StratumServer({ chain });
  await server.listen();
  const miner = new StratumMiner({ port: server.port, address: people.Alice.address, worker: 'cpu' });
  try {
    say(`1. Mining. Alice's miner connects to stratum+tcp://127.0.0.1:${server.port} with her address as username.`);
    await Promise.all([once(chain, 'block', { signal: AbortSignal.timeout(30_000) }), miner.connect()]);
  } finally {
    miner.stop();
    await server.close();
  }
  if (chain.tip.height !== 1 || chain.blockSummary(1).miner !== people.Alice.id) {
    throw new Error('demo check failed: Alice should have mined the first block over Stratum');
  }
}

function mine(count = 1) {
  for (let i = 0; i < count; i++) {
    now += params.targetSpacing;
    chain.addBlock(mineBlock(chain, { minerId: people.Alice.key.id }));
  }
}

/** Submit through the wallet API and check the exact transaction on the active chain. */
async function transact(name, fields) {
  const person = people[name];
  const account = chain.pendingState().account(person.id);
  // A transaction names the block its account was created in, and pays for its length: here the least the chain takes for each byte.
  const named = { nonce: account.nonce, born: account.born, ...fields };
  const size = txSize(named);
  const fee = chain.minimums().feePerByte * BigInt(size);
  const raw = signTx({ ...named, fee }, person.key, chain.chainId);
  const url = `http://127.0.0.1:${api.port}/tx`;
  // Fixture block construction can outlast an idle loopback socket on a
  // busy machine. Use a fresh connection for each submission and receipt.
  const headers = { connection: 'close' };
  const response = await fetch(url, { headers, method: 'POST', body: JSON.stringify({ hex: toHex(raw) }) });
  const body = await response.json();
  if (!response.ok) throw new Error(`${name}'s transaction was refused: ${body.error}`);
  const id = toHex(sha256d(raw));
  if (body.id !== id) throw new Error('demo check failed: unexpected transaction ID');
  mine();
  const lookup = await fetch(`${url}/${id}`, { headers });
  const receipt = await lookup.json();
  if (!lookup.ok || receipt.id !== id || receipt.status !== 'confirmed' || receipt.height !== chain.tip.height ||
      receipt.blockHash !== chain.blockSummary(chain.tip.height).hash) {
    throw new Error(`demo check failed: ${name}'s ${fields.type} ${id} was not confirmed in block ${chain.tip.height}`);
  }
  confirmed++;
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
  if (chain.state.lead?.id !== number) throw new Error(`demo check failed: proposal ${number} should lead`);
  return number;
}

// By the competition the full median-time window is populated. Each block
// advances the ledger clock by exactly one target spacing.
function consider(number) {
  mine(params.leadPeriod);
  if (chain.state.active?.id !== number) throw new Error(`demo check failed: proposal ${number} should be open`);
  return chain.state.active;
}

function settle(number, leader) {
  const active = chain.state.active;
  if (active?.id !== number || active.leader !== leader) {
    throw new Error(`demo check failed: expected ${leader} to lead for proposal ${number}`);
  }
  mine(params.stabilityWindow);
  return chain.proposal(number);
}

try {
  await api.listen();
  say('hashstash demo: a throwaway chain in memory');
  say();
  await firstBlock();
  say(`   Now Alice's CPU solves blocks on demand, with timestamps ${params.targetSpacing} seconds apart.`);
  mine(3);
  say('   Alice sends 30% of her hashes to Bob.');
  const plain = await transact('Alice', { type: 'transfer', to: people.Bob.id, amount: (balance('Alice').hashes * 3n) / 10n });
  say(`   The fee is paid on the length of a transaction: ${eh(plain.fee)} for the ${plain.size} bytes of this one.`);
  mine(3);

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
  mine(Number(forErin / (rentNow() * BigInt(erinBytes))) + 1);
  const last = chain.tip.height;
  if (chain.state.accounts.has(people.Erin.id) || chain.blockSummary(last).accountsDeleted !== 1) throw new Error('demo check failed: exactly one account should have been deleted');
  say(`   Block ${last}: Erin's hashes no longer cover the rent, so her account is deleted. It lasted ${last - erinBorn - 1} blocks after the one that created it.`);
  say('   What she had left went to the buyback. If her address is funded again it is a new account.');

  // ------------------------------------------------------------------ round 1
  say();
  say('4. The competition. Proposals are backed with hashes; the best backed gets under consideration.');
  const raise = (balance('Carol').hashes / 8n) * 2n; // even, so the price of 2 divides exactly
  const mint = raise / 2n;
  const toDave = (raise * 4n) / 5n;
  // Carol backs twice the minimum. The rent during the wait exceeds her
  // refund, so comparing her balances alone would miss the returned hashes.
  const minimum = chain.minimums().backing;
  const first = await enter('Bob', {
    raise,
    mint,
    burn: raise - toDave,
    payments: [{ to: people.Dave.id, amount: toDave }],
    steps: [{ param: 'rent', direction: 'halve' }],
    backing: minimum,
  });
  say(`   Proposal ${first} (Bob): raise ${eh(raise)} at 2 EH per stash, pay ${eh(toDave)} to Dave, burn the rest, and halve the rent.`);
  say(`   Backed with ${eh(minimum)}.`);
  const rival = await enter('Carol', { raise: 1000n, mint: 1000n, burn: 1000n, payments: [], steps: [], backing: 2n * minimum });
  say(`   Proposal ${rival} (Carol): raise ${eh(1000n)} and burn it. Backed with ${eh(2n * minimum)}: it takes the lead.`);
  await transact('Alice', { type: 'back', proposal: first, key: chain.proposal(first).key, amount: 2n * minimum });
  const backing = chain.proposal(first).backed;
  if (chain.state.lead?.id !== first || backing !== 3n * minimum) throw new Error('demo check failed: Bob and Alice should lead together');
  say(`   Alice backs proposal ${first} with ${eh(2n * minimum)} more: it now leads with ${eh(backing)}.`);
  const refund = chain.proposal(rival).backing.get(people.Carol.id);
  const carolBefore = balance('Carol').hashes;
  const carolBytes = BigInt(accountSize(chain.state.accounts.get(people.Carol.id)));
  const rentBefore = chain.state.rentTotal;
  const p1 = consider(first);
  const carolRent = (chain.state.rentTotal - rentBefore) * carolBytes;
  if (chain.proposal(rival)?.status !== 'dropped' || refund !== 2n * minimum || balance('Carol').hashes !== carolBefore - carolRent + refund) {
    throw new Error('demo check failed: Carol should recover her backing less the rent over the wait');
  }
  if (p1.buyback !== p1.collected + backing) throw new Error('demo check failed: backing should join the buyback');
  const openedAt = p1.leaderAt;
  if (p1.baseMint !== BigInt(openedAt) * demoStashPerSecond) throw new Error('demo check failed: the schedule should cover every second before trading opened');
  say(`   Block ${p1.takenUp}: proposal ${first} held the lead for ${params.leadPeriod * params.targetSpacing} seconds and is taken under consideration.`);
  say(`   Its backing of ${eh(p1.buyback - p1.collected)} joins the ${eh(p1.collected)} the buyback held: a buyback of ${eh(p1.buyback)} in all.`);
  say(`   Proposal ${rival} is out. Carol got all ${eh(refund)} back and paid ${eh(carolRent)} in rent while waiting.`);

  say();
  say('5. Under consideration: two conditional auctions at 2 EH per stash.');
  say(`   Both auctions offer ${asStash(p1.baseMint)} from the schedule. Pass also offers ${asStash(mint)} to fund Bob's proposal.`);
  if (p1.leader !== 'none') throw new Error('demo check failed: the first buyback should fall short of the scheduled sale');
  say(`   The buyback bids for ${asStash(p1.buybackStash)} in each auction. Neither fills yet.`);
  const rentShare = () => params.rentDivisor * 2 ** chain.state.steps.rent.halve; // denominator of the per-byte rate
  await transact('Alice', { type: 'bid', proposal: first, key: p1.key, auction: 'mint', stash: p1.baseMint });
  if (chain.state.active?.leader !== 'none') throw new Error('demo check failed: Alice should still need a second bidder');
  say(`   Alice bids for ${asStash(p1.baseMint)} in the pass auction.`);
  await transact('Carol', { type: 'bid', proposal: first, key: p1.key, auction: 'mint', stash: mint });
  const shareBefore = rentShare();
  const done1 = settle(first, 'mint');
  if (done1.status !== 'minted' || done1.result.paidByInstruction !== toDave || balance('Dave').hashes !== toDave) {
    throw new Error('demo check failed: the first proposal should have passed and paid Dave');
  }
  say(`   Carol bids for ${asStash(mint)} in the pass auction. With the buyback's bid it is filled, and pass leads.`);
  say(`   Block ${done1.resolved}: proposal ${first} ${ended(done1)}.`);
  say(`   ${asStash(done1.result.stashMinted)} minted. Alice got ${asStash(balance('Alice').stash)} and Carol got ${asStash(balance('Carol').stash)}.`);
  say(`   The scheduled sale raised ${eh(done1.result.baseBurned)}, all burned.`);
  say(`   The buyback bought the other ${asStash(done1.result.stashBurned)} for ${eh(done1.result.buybackSpent)}, and that stash was burned.`);
  say(`   The buyback carries the remaining ${eh(done1.result.buybackCarried)} forward to the next proposal.`);
  say(`   Dave was paid ${eh(done1.result.paidByInstruction)} out of the proposal's raise. Stash supply is now ${asStash(chain.state.stashSupply)}.`);
  if (done1.result.baseMinted !== p1.baseMint || done1.result.baseBurned !== 2n * p1.baseMint ||
      done1.result.stashMinted !== p1.baseMint + mint || chain.state.stashSupply !== done1.result.stashMinted - done1.result.stashBurned) {
    throw new Error('demo check failed: pass should mint the scheduled and additional stash and burn the scheduled proceeds');
  }
  say(`   Rent per byte falls from 1/${shareBefore} to 1/${rentShare()} of the block reward.`);
  say(`   At the current reward that is ${eh(rentNow())} per byte per block instead of ${eh(chain.next.reward / BigInt(shareBefore))}.`);
  if (chain.state.steps.rent.halve !== 1 || chain.state.steps.rent.up !== 0 || rentPerBlock(chain.state, chain.next.reward, params) !== chain.next.reward / BigInt(params.rentDivisor * 2)) {
    throw new Error('demo check failed: the rent should have been halved');
  }

  // ------------------------------------------------------------------ round 2
  say();
  say('6. The next round.');
  const backing2 = balance('Carol').hashes / 5n;
  const second = await enter('Carol', { raise, mint, burn: raise, payments: [], steps: [], backing: backing2 });
  say(`   Proposal ${second} (Carol): raise ${eh(raise)} at 2 EH per stash and burn it. Backed with ${eh(backing2)}.`);
  const p2 = consider(second);
  if (p2.collected < done1.result.buybackCarried) throw new Error('demo check failed: the next buyback should include the unspent hashes');
  if (p2.baseMint !== BigInt(p2.leaderAt - openedAt) * demoStashPerSecond) throw new Error('demo check failed: the next schedule should include time spent trading');
  say(`   Block ${p2.takenUp}: it is taken under consideration. Its buyback of ${eh(p2.buyback)}, ${eh(p2.collected)} of it collected before, bids for ${asStash(p2.buybackStash)} in both auctions.`);
  const before2 = chain.state.stashSupply;
  const selling = balance('Carol').stash / 2n;
  await transact('Carol', { type: 'offer', proposal: second, key: p2.key, auction: 'nonmint', stash: selling });
  say(`   In fail, Carol offers ${asStash(selling)} alongside the ${asStash(p2.baseMint)} scheduled since the last proposal opened.`);
  await transact('Alice', { type: 'bid', proposal: second, key: p2.key, auction: 'nonmint', stash: p2.baseMint + selling });
  const done2 = settle(second, 'nonmint');
  if (done2.status !== 'rejected' || done2.result.stashMinted !== p2.baseMint || done2.result.baseBurned !== 2n * p2.baseMint ||
      done2.result.paidToSellers !== 2n * selling || done2.result.burnedByInstruction !== 0n ||
      chain.state.stashSupply !== before2 + p2.baseMint - done2.result.stashBurned) {
    throw new Error('demo check failed: fail should settle the scheduled sale and pay Carol for her offer');
  }
  say(`   Alice bids for ${asStash(p2.baseMint + selling)} in fail. That covers everything on sale, and fail leads.`);
  say(`   Block ${done2.resolved}: proposal ${second} ${ended(done2)}. Only the scheduled ${asStash(done2.result.baseMinted)} was minted and its ${eh(done2.result.baseBurned)} burned. No instruction ran.`);
  say(`   Carol received ${eh(done2.result.paidToSellers)}. The buyback bought and burned ${asStash(done2.result.stashBurned)}.`);
  say(`   Stash supply: ${asStash(before2)} -> ${asStash(chain.state.stashSupply)}.`);

  say();
  say(`Final state at block ${chain.tip.height}:`);
  table(['Alice', 'Bob', 'Carol', 'Dave']);
  let totalWork = 0n;
  for (let h = 1; h <= chain.tip.height; h++) totalWork += work(bitsToTarget(chain.index[h].bits));
  audit(chain.state);
  if (chain.state.minted !== totalWork) throw new Error('demo check failed: supply does not equal total work');
  say(`   ${confirmed} submitted transactions confirmed on the active chain.`);
  say(`   Hashes mined: ${eh(chain.state.minted)} = the work all ${chain.tip.height} blocks were expected to take: yes.`);
  say(`   All hashes and all stash are accounted for (mined ${eh(chain.state.minted)}, burned ${eh(chain.state.burned)}, ${eh(chain.state.buyback)} in the buyback).`);
} finally {
  await api.close();
  chain.close();
}
