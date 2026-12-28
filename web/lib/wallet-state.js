// Turn authenticated leaf values into the same views for the hosted and saved
// wallet. The network's starting values are pinned here, never read from /status.
// test/light.test.js checks them and the derived rates against node consensus.
import { MAINNET } from './headers.js';
import { encodeAddress } from './hashstash.js';
import { abovePremium } from './curve.js';

export const NETWORK = MAINNET;

export function emptyTotals() {
  return { height: 0, clock: 0, nextProposalId: 1, lead: null, minted: 0n, burned: 0n, stashSupply: 0n, buyback: 0n,
    candidateIds: [] };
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
  if (tip.height && (!totals.curve || !!totals.curve.round !== !!active)) {
    throw new Error('Missing curve state or inconsistent market');
  }
  const { blockTime, timing, maxBytes, maxCandidates, policy } = curveRules(params, tip, totals);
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
      blockTime, maxBytes, maxTxBytes },
    governance: {
      clock, ...timing,
      longestGap: 10 * blockTime, maxCandidates, competing: count, underConsideration: active?.id ?? null, total: totals.nextProposalId - 1,
      leader: leader ? { proposal: leader.id, backing: leader.backed, since: lead.since, ledFor: clock - lead.at } : null,
    },
  };
}

export function proposalView(p, governance, curve) {
  const pay = p.payments.map(({ to, amount }) => ({ to: encodeAddress(to), amount }));
  const view = {
    id: p.id, key: p.key, proposer: encodeAddress(p.proposer), created: p.created, raise: p.raise,
    policy: p.policy,
    memo: p.memo, memoBytes: (p.memo?.length ?? 0) / 2, instruction: { pay, burn: p.burn },
  };
  if (p.takenUp === undefined) {
    const leader = governance.leader;
    const leading = leader?.proposal === p.id;
    return { ...view, status: 'competing', backing: p.backed, leading,
      ...(leading ? { leadingSince: leader.since, ledFor: leader.ledFor } : {}) };
  }
  const { round, ratio } = curve;
  const elapsed = Math.min(round.duration, governance.clock - round.opened);
  return { ...view, status: 'open', takenUp: p.takenUp, backing: p.backed, leader: abovePremium(round, ratio) ? 'pass' : 'fail',
    curve: round, elapsed, remaining: round.duration - elapsed };
}
