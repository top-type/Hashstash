// Turn authenticated leaf values into the same views for the hosted and saved
// wallet. The network's starting values are pinned here, never read from /status.
// test/light.test.js checks them and the derived rates against node consensus.
import { MAINNET } from './headers.js';
import { encodeAddress } from './hashstash.js';
import { abovePremium } from './curve.js';
import { PARAMETERS } from './transactions.js';

export const NETWORK = Object.freeze({
  ...MAINNET, maxBlockBytes: 16384, byteRentHeight: 1, rentDivisor: 2 ** 36, minFee: 5_000_000_000_000n,
  minBackingDivisor: 1, stashPerDay: 1000n * 10n ** 18n, feeSplit: Object.freeze({ miners: 1, buyback: 1 }),
  leadPeriod: 360, stabilityWindow: 1440, maxCandidates: 10,
});

export function emptyTotals(curve = false) {
  return { height: 0, clock: 0, nextProposalId: 1, lead: null, minted: 0n, burned: 0n, stashSupply: 0n, buyback: 0n,
    ...(curve ? { candidateIds: [] } : { pendingStash: 0n, rentTotal: 0n,
      steps: Object.fromEntries(PARAMETERS.map((n) => [n, { up: 0, halve: 0 }])) }) };
}

// Same integer arithmetic as src/consensus.js. The exponent counts were bounded
// by the verified chain height when the totals were decoded.
function fixedRules(params, tip, { steps, stashSupply, pendingStash }) {
  const power = (n) => 3n ** BigInt(steps[n].up);
  const divisor = (n) => 1n << BigInt(steps[n].up + steps[n].halve);
  const scaled = (n, base, den = 1) => BigInt(base) * power(n) / (BigInt(den) * divisor(n));
  const max = (1n << 128n) - 1n;
  const amount = (n, base, den = 1) => {
    if (!base || !den) return 0n;
    const a = scaled(n, base, den);
    return a > max ? max : a || 1n;
  };
  const blockTime = Number(scaled('blocktime', params.targetSpacing));
  const leadPeriod = Number(scaled('lead', params.leadPeriod));
  const stabilityWindow = Number(scaled('window', params.stabilityWindow));
  const maxBytes = Number(scaled('blocksize', params.maxBlockBytes));
  const maxCandidates = Number(scaled('candidates', params.maxCandidates));
  const perByte = params.byteRentHeight != null && tip.height + 1 >= params.byteRentHeight;
  const stashPerDay = scaled('stash', params.stashPerDay);
  const policy = {
    steps, stash: { supply: stashSupply }, stashPerDay, stashPerSecond: stashPerDay / 86400n, pendingStash,
    rent: { perBlock: amount('rent', tip.reward, params.rentDivisor), perByte, activationHeight: params.byteRentHeight },
    minimums: { feePerByte: amount('fee', params.minFee), backing: amount('backing', tip.reward, params.minBackingDivisor) || 1n },
    feeSplit: { miners: BigInt(params.feeSplit.miners) * power('miners'), buyback: BigInt(params.feeSplit.buyback) * divisor('miners') },
  };
  return { blockTime, maxBytes, maxCandidates, policy,
    timing: { leadPeriod, stabilityWindow, leadSeconds: leadPeriod * blockTime, windowSeconds: stabilityWindow * blockTime } };
}

// Only the empty genesis needs pinned defaults. After the first block all
// settings, including explicit zeroes, come directly from the proven curve.
function curveRules(params, tip, { curve }) {
  const settings = curve ?? {
    blocktime: params.targetSpacing, lead: params.curveLead, window: params.curveWindow,
    blocksize: params.maxBlockBytes, candidates: params.maxCandidates, fee: params.minFee,
    miners: params.curveMiners, backing: params.curveBacking,
  };
  const miners = BigInt(settings.miners);
  const backing = tip.reward * BigInt(settings.backing) / 1000000n;
  return {
    blockTime: settings.blocktime, timing: { leadSeconds: settings.lead, windowSeconds: settings.window },
    maxBytes: settings.blocksize, maxCandidates: settings.candidates,
    policy: { curve: curve ?? null, minimums: { feePerByte: settings.fee, backing: backing || 1n },
      feeSplit: { miners, buyback: 1000000n - miners } },
  };
}

export function walletStatus(params, tip, totals, active, leader, count) {
  const { clock, lead, minted, burned, buyback } = totals;
  if (params.curve && tip.height && (!totals.curve || !!totals.curve.round !== !!active)) {
    throw new Error('Missing curve state or inconsistent market');
  }
  const rules = params.curve ? curveRules : fixedRules;
  const { blockTime, timing, maxBytes, maxCandidates, policy } = rules(params, tip, totals);
  const space = maxBytes - 400;
  const maxTxBytes = space - 5 > 65535 ? space - 5 : space - 3 >= 253 ? Math.min(space - 3, 65535) : Math.min(space - 1, 252);
  if (count > maxCandidates || !!lead !== !!leader || (lead && (lead.id !== leader.id || active))) {
    throw new Error('The proposal list disagrees with the ledger');
  }
  return {
    ...policy,
    height: tip.height, tip: tip.hash, tipTime: tip.time, chainId: params.chainId,
    hashes: { minted, burned, circulating: minted - burned }, buyback,
    nextBlock: { bits: tip.nextBits.toString(16).padStart(8, '0'), difficulty: tip.difficulty, reward: tip.reward,
      ...(!params.curve && { stash: 0n }), blockTime, maxBytes, maxTxBytes },
    governance: {
      clock, ...timing,
      longestGap: 10 * blockTime, maxCandidates, competing: count, underConsideration: active?.id ?? null, total: totals.nextProposalId - 1,
      leader: leader ? { proposal: leader.id, backing: leader.backed, since: lead.since, ledFor: clock - lead.at } : null,
    },
  };
}

function quote({ raise, mint }) {
  const places = 12 + Math.max(0, String(mint).length - String(raise).length);
  const scale = 10n ** BigInt(places);
  const scaled = raise * scale / mint;
  const fraction = (scaled % scale).toString().padStart(places, '0').replace(/0+$/, '');
  return { price: String(scaled / scale) + (fraction ? '.' + fraction : ''), priceApproximate: (raise * scale) % mint !== 0n };
}

export function proposalView(p, governance, curve) {
  const pay = p.payments.map(({ to, amount }) => ({ to: encodeAddress(to), amount }));
  const view = {
    id: p.id, key: p.key, proposer: encodeAddress(p.proposer), created: p.created, raise: p.raise,
    ...(p.policy ? { policy: p.policy } : { mint: p.mint, ...quote(p) }),
    memo: p.memo, memoBytes: (p.memo?.length ?? 0) / 2, instruction: { pay, burn: p.burn, ...(!p.policy && { steps: p.steps }) },
  };
  if (p.takenUp === undefined) {
    const leader = governance.leader;
    const leading = leader?.proposal === p.id;
    return { ...view, status: 'competing', backing: p.backed, leading,
      ...(leading ? { leadingSince: leader.since, ledFor: leader.ledFor } : {}) };
  }
  if (p.policy) {
    const { round, ratio } = curve;
    const elapsed = Math.min(round.duration, governance.clock - round.opened);
    return { ...view, status: 'open', takenUp: p.takenUp, backing: p.backed, leader: abovePremium(round, ratio) ? 'pass' : 'fail',
      curve: round, elapsed, remaining: round.duration - elapsed };
  }
  const { baseMint, buyback, collected, buybackStash, leader, leaderSince, takenUp, totals } = p;
  const auction = (freshStash, offeredByHolders, holderBids) => {
    const forSale = freshStash + offeredByHolders;
    const bids = holderBids + buybackStash;
    return { freshStash, offeredByHolders, forSale, bids, filled: bids >= forSale };
  };
  const heldFor = governance.clock - p.leaderAt;
  return { ...view, status: 'open', takenUp, baseMint, buyback, collected, buybackBidsFor: buybackStash,
    mintAuction: auction(baseMint + p.mint, totals.offerMint, totals.bidMint),
    nonmintAuction: auction(baseMint, totals.offerNonmint, totals.bidNonmint),
    leader, leaderSince, heldFor, locksInAfter: Math.max(0, governance.windowSeconds - heldFor) };
}
