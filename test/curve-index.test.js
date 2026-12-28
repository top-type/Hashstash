import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiServer } from '../src/api.js';
import { Chain } from '../src/chain.js';
import { encodeAddress, keyFromSeed } from '../src/keys.js';
import { mineBlock } from '../src/mining.js';
import { getCurveParams } from '../src/params.js';
import { signTx, txSize } from '../src/tx.js';
import { CURVE_NETWORK } from '../web/curve/network.js';
import { LightWallet } from '../web/lib/light.js';

test('the light wallet enumerates every proven candidate and backing despite an incomplete node listing', async t => {
  const chain = new Chain({ params: getCurveParams() });
  const api = new ApiServer({ chain });
  const port = await api.listen();
  t.after(async () => { await api.close(); chain.close(); });
  const key = keyFromSeed(Buffer.alloc(57, 54)), address = encodeAddress('hash', key.id);
  const step = () => chain.addBlock(mineBlock(chain, { minerId: key.id, time: chain.tip.time + 60 }));
  const send = fields => {
    const { nonce, born } = chain.pendingState().account(key.id.toString('hex'));
    chain.addTx(signTx({ ...fields, nonce, born, fee: BigInt(txSize(fields)) }, key, chain.chainId));
  };
  step();
  send({ type: 'swap', market: 'spot', side: 'buy', amount: 15000n, expiry: 30, minOut: 1n });
  step();
  for (const backing of [1500n, 3000n, 2000n]) {
    send({ type: 'propose', payments: [], burn: 0n, policy: { premium: 500 }, backing });
  }
  step();
  const origins = ['http://127.0.0.1:' + port];
  function wallet(mode) {
    const client = new LightWallet({ origins, params: CURVE_NETWORK, cache: false });
    const transport = client.transport;
    client.transport = async (...args) => {
      const data = await transport(...args);
      if (args[1].startsWith('proposals?')) return data.slice(0, 1);
      if (args[1] === 'status') data.governance.competing = 1;
      if (data.leaves?.g) {
        data.candidateIds = [2]; // a stale, uncommitted hint
        if (mode === 'truncated') data.leaves.g.value = data.leaves.g.value.slice(0, -8);
      }
      if (mode === 'missing' && data.leaves?.c1) delete data.leaves.c1;
      if (mode === 'backing' && data.leaves) {
        for (const name of Object.keys(data.leaves)) if (name.startsWith('b1:')) delete data.leaves[name];
      }
      return data;
    };
    return client;
  }

  const view = await wallet().sync();
  assert.deepEqual(view.ids, [1, 2, 3]);
  assert.equal(view.status.governance.competing, 3);
  const list = 'proposals?status=competing';
  assert.deepEqual((await view.api(list)).map(p => p.id), [2, 3, 1]);
  assert.deepEqual((await view.api(list + '&offset=1&limit=1')).map(p => p.id), [3]);
  assert.deepEqual((await view.account(address)).backing, [
    { proposal: 1, hashes: 1500n }, { proposal: 2, hashes: 3000n }, { proposal: 3, hashes: 2000n },
  ]);
  await assert.rejects(wallet('truncated').sync(), /proof|value has changed/i);
  const missing = await wallet('missing').sync();
  await assert.rejects(missing.api(list), /proof|leaf/i);
  const incomplete = await wallet('backing').sync();
  await assert.rejects(incomplete.account(address), /proof|leaf/i);
});
