// A walkthrough of the rules on a throwaway in-memory chain. The numbers are scaled down
// (blocks this computer finds in a second or two, periods of a few seconds) so that it
// finishes in about a minute; the rules are the network's own.
//   1. a miner connects over Stratum and mines hashes, one coin per expected hash
//   2. every block credits its miner stash too, as much as hashes; sending hashes on gives nobody stash
//   3. every account pays rent each block; one that runs out is deleted
//   4. proposals compete on hash backing; the best-backed one is taken under consideration,
//      and its backing joins the buyback (all the rent, half of every transaction fee)
//   5. its two conditional auctions run, pass and fail; it passes, the buyback buys and
//      burns its share, and the instruction halves the rent
//   6. next round: the proposal fails, and the buyback buys and burns from holders
//
// Run with: npm run demo
import { getParams } from '../src/params.js';
import { startNode } from '../src/node.js';
import { StratumMiner } from '../src/miner.js';
import { keyFromSeed, generateSeed, encodeAddress } from '../src/keys.js';
import { signTx, txSize } from '../src/tx.js';
import { exa, human, toHex } from '../src/util.js';
import { targetToBits, bitsToTarget, work, hashHeader } from '../src/pow.js';
import { audit, rentPerBlock } from '../src/consensus.js';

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
const params = getParams({
  initialBits: firstBits,
  easiestBits: firstBits,
  targetSpacing: 2,
  asertHalflife: 20,
  leadPeriod: 3,
  stabilityWindow: 4,
  rentDivisor: 2000, // every account pays 1/2000 of the block reward per block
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
  if (!quiet) say(`   block ${String(b.height).padStart(2)}  +${eh(b.reward)} and +${asStash(b.stash)} to ${nameOf(b.minerId)}  (the work its target is expected to take: ${eh(work(bitsToTarget(b.bits)))})`);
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
  say('2. Stash. Each block credited Alice as much stash as hashes.');
  quiet = true;
  say(`   Stash supply: ${asStash(chain.state.stashSupply)}, all of it hers. Hashes mined: ${eh(chain.state.minted)}.`);
  const memo = Buffer.from('for Carol, with thanks').toString('hex');
  const noted = await transact('Alice', { type: 'transfer', to: people.Carol.id, amount: (balance('Alice').hashes * 4n) / 10n, memo });
  say('   Alice also sends hashes to Carol. Being sent hashes gives nobody stash: it comes from mining and from the two auctions.');
  say(`   She attaches a memo, "for Carol, with thanks". Any transaction can carry one, of any length, and its bytes pay like the rest: ${eh(noted.fee)} for ${noted.size} bytes.`);
  if (noted.size !== plain.size + memo.length / 2 || noted.fee <= plain.fee) throw new Error('demo check failed: a memo should cost what its bytes cost');
  table(['Alice', 'Bob', 'Carol', 'Dave']);
  if (balance('Bob').stash !== 0n || balance('Carol').stash !== 0n || balance('Alice').stash !== chain.state.stashSupply) {
    throw new Error('demo check failed: only the miner should hold stash');
  }
  if (chain.state.stashSupply !== chain.state.minted) throw new Error('demo check failed: as much stash as hashes should have been credited');

  // ------------------------------------------------------------------ rent
  say();
  const rentNow = () => chain.rent();
  say(`3. Rent. Every account pays 1/${params.rentDivisor} of the block reward each block: ${eh(rentNow())} right now.`);
  say(`   It collects in the buyback together with half of every transaction fee; the other half goes to the miner. The buyback holds ${eh(chain.state.buyback)}.`);
  const forErin = rentNow() * 3n + rentNow() / 2n;
  await transact('Alice', { type: 'transfer', to: people.Erin.id, amount: forErin });
  const erinBorn = balance('Erin').born;
  say(`   Alice sends Erin ${eh(forErin)}: about three blocks of rent. Erin's account is created in block ${erinBorn}.`);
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
  say(`   Block ${p1.takenUp}: proposal ${first} held the lead for ${params.leadPeriod * params.targetSpacing} seconds and is taken under consideration.`);
  say(`   Its backing of ${eh(p1.buyback - p1.collected)} joins the ${eh(p1.collected)} the buyback held: a buyback of ${eh(p1.buyback)} in all.`);
  say(`   Proposal ${rival} is out, and Carol has her backing back.`);
  if (balance('Carol').hashes <= carolBefore || p1.buyback === 0n) throw new Error('demo check failed: the rival should be refunded and what the buyback held should be part of it');

  say();
  say('5. Under consideration: two conditional auctions at 2 EH per stash.');
  say(`   The buyback bids for ${asStash(p1.buybackStash)} in both. With nothing offered, the fail auction is filled and leads: a proposal fails unless holders offer more there than is bid for.`);
  const before1 = { carol: balance('Carol'), dave: balance('Dave').hashes, burned: chain.state.burned, supply: chain.state.stashSupply, height: chain.tip.height };
  /** Stash the blocks after `height` credited their miners. */
  const creditedSince = (height) => {
    let total = 0n;
    for (let h = height + 1; h <= chain.tip.height; h++) total += chain.blockSummary(h).stash;
    return total;
  };
  const rentShare = () => params.rentDivisor * 2 ** chain.state.steps.rent.halve; // the rent is the block reward divided by this
  const offered = p1.buybackStash * 2n;
  await transact('Alice', { type: 'offer', proposal: first, key: p1.key, auction: 'nonmint', stash: offered });
  say(`   Alice offers ${asStash(offered)} in the fail auction: more than is bid for there, so it is no longer filled.`);
  await transact('Carol', { type: 'bid', proposal: first, key: p1.key, auction: 'mint', stash: mint });
  say(`   Carol bids for ${asStash(mint)} in the pass auction. With the buyback's bid it is filled, and pass leads.`);
  const shareBefore = rentShare();
  const done1 = await decided(first);
  say(`   Block ${done1.resolved}: proposal ${first} ${ended(done1)}.`);
  say(`   ${asStash(done1.result.stashMinted)} minted. Carol got ${asStash(balance('Carol').stash - before1.carol.stash)} of it.`);
  say(`   The buyback bought the other ${asStash(done1.result.stashBurned)} for ${eh(done1.result.buybackSpent)}, and that stash was burned.`);
  say(`   The ${eh(done1.result.buybackBurned)} of the buyback that bought nothing was burned too.`);
  say(`   Dave was paid ${eh(done1.result.paidByInstruction)}. Stash supply: ${asStash(before1.supply)} -> ${asStash(chain.state.stashSupply)}, of which ${asStash(creditedSince(before1.height))} is what the blocks since credited their miner.`);
  if (chain.state.stashSupply !== before1.supply + creditedSince(before1.height) + done1.result.stashMinted - done1.result.stashBurned) {
    throw new Error('demo check failed: the stash supply should be what was credited and minted, less what was burned');
  }
  say(`   And the rent is halved: 1/${rentShare()} of the block reward instead of 1/${shareBefore}.`);
  say(`   At the current reward that is ${eh(rentNow())} per block instead of ${eh(chain.next.reward / BigInt(shareBefore))}.`);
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
  say(`   Block ${p2.takenUp}: it is taken under consideration. Its buyback of ${eh(p2.buyback)}, ${eh(p2.collected)} of it collected before, bids for ${asStash(p2.buybackStash)} in both auctions.`);
  const before2 = { supply: chain.state.stashSupply, burned: chain.state.burned, height: chain.tip.height };
  const selling = p2.buybackStash / 2n;
  await transact('Alice', { type: 'offer', proposal: second, key: p2.key, auction: 'nonmint', stash: selling });
  say(`   Alice offers ${asStash(selling)} in the fail auction. That is within what is bid there, so it stays filled.`);
  const done2 = await decided(second);
  say(`   Block ${done2.resolved}: proposal ${second} ${ended(done2)}. Nothing is minted and no instruction runs.`);
  say(`   The buyback bought Alice's ${asStash(done2.result.stashBurned)} for ${eh(done2.result.buybackSpent)} and burned it.`);
  say(`   Stash supply: ${asStash(before2.supply)} -> ${asStash(chain.state.stashSupply)}: ${asStash(creditedSince(before2.height))} credited by the blocks since, ${asStash(selling)} burned. The rest of the buyback, ${eh(done2.result.buybackBurned)}, was burned.`);
  if (done2.status !== 'rejected' || chain.state.stashSupply !== before2.supply + creditedSince(before2.height) - selling) {
    throw new Error('demo check failed: the second proposal should have failed');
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
