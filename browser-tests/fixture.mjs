// Start a private chain with three funded test addresses. The browser verifies
// the resulting headers, account proofs and proposal backing through the API.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { encodeAddress, keyFromSeed } from '../src/keys.js';
import { mineBlock } from '../src/mining.js';
import { displayHash } from '../src/pow.js';
import { leafName } from '../src/statetree.js';
import { signTx } from '../src/tx.js';
import { toHex } from '../src/util.js';
import { scaled } from '../test-support/scaled.js';
import { CURVE_NETWORK } from '../web/curve/network.js';

export function fixture() {
  const params = scaled({ initialBits: 0x2000ffff, minFee: 0n, curveLead: 250, curveWindow: 300 });
  const chain = new Chain({ params });
  const api = new ApiServer({ chain, webDir: null });
  const block = () => chain.addBlock(mineBlock(chain, {
    minerId: Buffer.alloc(20, 99), time: chain.tip.time + params.targetSpacing,
  }));
  // Exercise long Wallet decimals, the widest header format, and ordinary balances.
  const accounts = [
    [1_234_567_891_011n, 1_982_314_567n],
    [126_202_233_553_471n, 2_715_898_231_076n],
    [12_500_000_000_000_000_000n, 2_500_000_000_000_000_000n],
  ].map(([balance, order], i) => {
    const key = keyFromSeed(Buffer.alloc(57, i + 1));
    chain.state.credit(toHex(key.id), 'hashes', balance);
    chain.state.minted += balance;
    return { key, order, address: encodeAddress(params.hrp, key.id) };
  });
  chain.state.changed.add(leafName.globals);
  chain.stateRoot = chain.state.root();
  block();
  const submit = (key, tx) => {
    const { nonce, born } = chain.state.account(toHex(key.id));
    chain.addTx(signTx({ fee: 0n, nonce, born, ...tx }, key, chain.chainId));
  };
  for (const { key, order } of accounts) {
    submit(key, { type: 'swap', market: 'spot', side: 'buy', amount: order, minOut: 1n, expiry: 10 });
  }
  block();
  // A third balance for locked backing narrows the two available-balance columns.
  submit(accounts[0].key, { type: 'propose', backing: 12n, raise: 0n, burn: 0n, payments: [], policy: { candidates: 11 } });
  block();

  function pin(html) {
    // Keep the public layout, including desktop/standalone behavior, on this test chain.
    const id = displayHash(chain.chainId);
    const settings = { chainId: id, launch: false, publicCurve: true };
    for (const field of Object.keys(CURVE_NETWORK)) if (field !== 'chainId') settings[field] = params[field];
    const source = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const script = source.replace(/const CURVE_ID = [^;]+;\s*const CURVE_NETWORK = [^;]+;/,
      "const CURVE_ID = '" + id + "';\nconst CURVE_NETWORK = Object.freeze(" + inspect(settings) + ');');
    assert.ok(script !== source, 'Missing test network pins');
    const digest = text => createHash('sha256').update(text).digest('base64');
    return html.replace(source, () => script).replace(digest(source), digest(script));
  }

  async function get(url, desktop) {
    let status, body;
    await api.handle({ method: 'GET', url: url.pathname + url.search, headers: {} }, {
      setHeader() {}, writeHead(code) { status = code; }, end(data) { body = data; },
    });
    if (desktop && url.pathname === '/api/status') body = JSON.stringify({ ...JSON.parse(body), desktop: true });
    return { status, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body };
  }
  const balances = accounts.map(({ address, key }) => {
    const { hashes, stash } = chain.state.account(toHex(key.id));
    return { address, hashes, stash };
  });
  function advanceToDecision() {
    // Provide enough history to zoom between spot and both conditional books.
    while (chain.tip.height < 72) {
      const h = chain.tip.height;
      if (h % 4 === 0) {
        const p = chain.state.active;
        const order = p ? { market: h % 12 ? 'pass' : 'fail', proposal: p.id, key: p.key } : { market: 'spot' };
        submit(accounts[2].key, { type: 'swap', side: 'buy', amount: 200_000_000_000_000_000n, minOut: 1n, expiry: h + 5, ...order });
      }
      block();
    }
    assert.ok(chain.state.curve.round);
  }
  return { balances, get, pin, advanceToDecision, close: () => chain.close() };
}
