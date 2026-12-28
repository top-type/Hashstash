// All networking is simulated. No listener, checker, or rig is contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { Chain } from '../src/chain.js';
import { getPublicParams } from '../src/params.js';
import { StratumServer } from '../src/stratum.js';
import { checkPublicPort, createPortChecker } from '../src/port-check.js';

const verifier = '144.202.10.107';
const caller = '8.8.8.8';
const response = [[['mining.notify', '12345678']], '12345678', 8];
const listener = () => Object.assign(new EventEmitter(), { host: '0.0.0.0', port: 3333, server: { listening: true } });

test('the checker accepts only the exact public IPv4 of the request socket and bounds callbacks', async () => {
  const hold = Promise.withResolvers();
  let time = 0;
  const sent = [];
  const check = createPortChecker(async (...args) => {
    sent.push(args);
    await hold.promise;
    return response;
  }, () => time);
  for (const ip of ['127.0.0.1', '0.0.0.0', '192.168.1.1', '100.64.0.1', '169.254.1.1', '::1', '::ffff:8.8.8.8', 'example.org']) {
    assert.equal(await check(ip, [ip]), 'mismatch');
  }
  for (const params of [[], [verifier], [caller, 3334]]) assert.equal(await check(caller, params), 'mismatch');
  assert.equal(sent.length, 0);
  const waiting = [1, 2, 3, 4].map((n) => check('8.8.8.' + n, ['8.8.8.' + n]));
  assert.equal(await check(caller, [caller]), 'busy');
  assert.equal(sent.length, 4);
  hold.resolve();
  const agents = await Promise.all(waiting);
  assert.equal(new Set(agents).size, 4);
  for (const [index, agent] of agents.entries()) {
    assert.match(agent, /^HashstashCheck\/[0-9a-f]{32}$/);
    assert.deepEqual(sent[index], ['8.8.8.' + (index + 1), 'mining.subscribe', [agent], 5000]);
  }
  assert.equal(await check('8.8.8.1', ['8.8.8.1']), 'busy');
  for (let n = 5; n <= 60; n++) await check('8.8.8.' + n, ['8.8.8.' + n]);
  assert.equal(await check('8.8.8.61', ['8.8.8.61']), 'busy');
  time = 30_000;
  assert.match(await check(caller, [caller]), /^HashstashCheck\//);
  assert.equal(await createPortChecker(async () => 'unrelated')(caller, [caller]), false);
});

test('a subscription on a different instance or a challenge from another source never confirms the endpoint', async () => {
  const desktop = listener();
  const agent = 'HashstashCheck/' + 'e'.repeat(32);
  const check = (result, from, seen) => checkPublicPort(desktop, caller, async (...args) => {
    assert.deepEqual(args, [verifier, 'hashstash.check', [caller], 8000]);
    if (from) desktop.emit('port-check', from, seen);
    return result;
  });
  assert.equal(await check(agent), false);
  assert.equal(await check(agent, verifier, agent + 'b'), false);
  assert.equal(await check(agent, caller, agent), false);
  assert.equal(await check(false, verifier, agent), false);
  assert.equal(await check(agent, verifier, agent), true);
  await assert.rejects(check('busy'), /30 seconds/);
  await assert.rejects(check('mismatch'), /IPv4 address/);
  assert.equal(desktop.listenerCount('port-check'), 0);
  desktop.port = 1234;
  await assert.rejects(check(agent), /port 3333/);
});

test('opt-in Stratum check uses the fixed verifier and port, with only a subscription for the return connection', async (t) => {
  const chain = new Chain({ params: getPublicParams() });
  t.after(() => chain.close());
  const options = { chain, host: '0.0.0.0', port: 3333 };
  const saved = process.env.HASHSTASH_CHECK_STRATUM;
  let service, desktop;
  try {
    delete process.env.HASHSTASH_CHECK_STRATUM;
    assert.equal(new StratumServer(options).portChecker, undefined);
    process.env.HASHSTASH_CHECK_STRATUM = '1';
    service = new StratumServer(options);
    desktop = new StratumServer({ chain, port: 3333 });
    assert.equal(desktop.portChecker, undefined);
  } finally {
    if (saved === undefined) delete process.env.HASHSTASH_CHECK_STRATUM;
    else process.env.HASHSTASH_CHECK_STRATUM = saved;
  }
  desktop.host = '0.0.0.0';
  desktop.server = { listening: true };
  const calls = [];
  t.mock.method(net, 'createConnection', ({ host, port, family }) => {
    const socket = new EventEmitter();
    socket.destroy = socket.setEncoding = () => {};
    socket.write = (line) => {
      const msg = JSON.parse(line);
      calls.push({ host, port, family, method: msg.method });
      const server = host === verifier ? service : desktop;
      const client = { socket: { remoteAddress: host === verifier ? caller : verifier }, extranonce1: Buffer.alloc(4) };
      server.reply = (_, id, result, error) => socket.emit('data', JSON.stringify({ id, result, error }) + '\n');
      server.onMessage(client, msg);
      assert.ok(!client.authorized && !client.ready);
    };
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  });
  assert.equal(await checkPublicPort(desktop, caller), true);
  assert.deepEqual(calls, [
    { host: verifier, port: 3333, family: 4, method: 'hashstash.check' },
    { host: caller, port: 3333, family: 4, method: 'mining.subscribe' },
  ]);
});
