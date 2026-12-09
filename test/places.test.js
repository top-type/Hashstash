// Who gets a place among a node's callers, and who gives one up: the rule nodes and miners share.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Places, addressOf } from '../src/places.js';

/** Takes a place for a caller from `address` and names it, so a test can say who left. */
function enter(places, address, name) {
  const got = places.enter(address);
  if (got === null) return null;
  got.place.who = name;
  return { place: got.place, leaves: got.leaves === null ? null : got.leaves.who };
}

test('one address gets a quarter of the places, and at least one', () => {
  const places = new Places(8);
  assert.equal(places.share, 2);
  assert.notEqual(enter(places, 'a', 'a1'), null);
  const second = enter(places, 'a', 'a2');
  assert.equal(enter(places, 'a', 'a3'), null); // turned away, with six places free
  assert.notEqual(enter(places, 'b', 'b1'), null);
  assert.equal(places.holders.size, 3);
  // A place given up is a place its address can have again. Giving it up twice is giving it up once.
  places.leave(second.place);
  places.leave(second.place);
  assert.equal(places.holders.size, 2);
  assert.deepEqual([...places.held], [['a', 1], ['b', 1]]);
  assert.notEqual(enter(places, 'a', 'a3'), null);
  assert.equal(enter(places, 'a', 'a4'), null);
  // An address that holds nothing any more is not kept count of.
  for (const place of [...places.holders]) places.leave(place);
  assert.equal(places.held.size, 0);

  assert.equal(new Places(32).share, 8);
  assert.equal(new Places(2000).share, 500);
  assert.equal(new Places(3).share, 1); // fewer than four places: one each
  const none = new Places(0);
  assert.equal(enter(none, 'a', 'a1'), null);
  assert.equal(none.holders.size, 0);
});

test('with every place taken a new caller is let in, and a holder that has never been of use makes way', () => {
  const places = new Places(8);
  const held = {};
  for (const name of ['a1', 'a2', 'b1', 'c1', 'c2', 'd1', 'e1', 'f1']) held[name] = enter(places, name[0], name).place;
  assert.equal(places.holders.size, 8);
  // Two addresses hold two places each, the rest one. The address that holds the most
  // gives one up, and of two such addresses the one whose holder has been there longest.
  assert.deepEqual(enter(places, 'g', 'g1').leaves, 'a1');
  assert.deepEqual(enter(places, 'h', 'h1').leaves, 'c1');
  // Now every address holds one: the holder that has been there longest goes.
  assert.deepEqual(enter(places, 'i', 'i1').leaves, 'a2');
  assert.deepEqual(enter(places, 'j', 'j1').leaves, 'b1');
  assert.equal(places.holders.size, 8);
  // One that has been of use does not go while any is left that has not, however long it has been there.
  places.used(held.c2);
  assert.deepEqual(enter(places, 'k', 'k1').leaves, 'd1');
  assert.deepEqual(enter(places, 'l', 'l1').leaves, 'e1');
  assert.deepEqual(enter(places, 'm', 'm1').leaves, 'f1');
  for (let i = 0; i < 40; i++) assert.notEqual(enter(places, `n${i}`, `n${i}`).leaves, 'c2');
  assert.ok(places.holders.has(held.c2));
  assert.equal(places.holders.size, 8);
  assert.equal([...places.held.values()].reduce((sum, n) => sum + n, 0), 8);
});

test('when every holder has been of use, the one that was so longest ago makes way', () => {
  const places = new Places(4);
  const held = {};
  for (const name of ['a', 'b', 'c', 'd']) held[name] = enter(places, name, name).place;
  for (const name of ['c', 'a', 'd', 'b']) places.used(held[name]);
  const e = enter(places, 'e', 'e');
  assert.equal(e.leaves, 'c');
  // The newcomer has not been of use yet, so it is the one to go next: it has to be, to stay.
  assert.equal(enter(places, 'f', 'f').leaves, 'e');
  // Being of use again puts a holder at the end of the line.
  places.used(held.a);
  const f = [...places.holders].find((place) => place.who === 'f');
  places.used(f);
  assert.equal(enter(places, 'g', 'g').leaves, 'd');
  const g = [...places.holders].find((place) => place.who === 'g');
  places.used(g);
  assert.equal(enter(places, 'h', 'h').leaves, 'b');
  assert.deepEqual([...places.holders].map((place) => place.who), ['a', 'f', 'g', 'h']);
});

test('four addresses that hold every place cannot keep a newcomer out, nor push it out by calling again', () => {
  // The 32 places a node has for callers, a quarter to each of four addresses, all idle.
  const places = new Places(32);
  const crowd = ['w', 'x', 'y', 'z'];
  for (let i = 0; i < 8; i++) for (const address of crowd) assert.notEqual(enter(places, address, `${address}${i}`), null);
  assert.equal(places.holders.size, 32);
  for (const address of crowd) assert.equal(enter(places, address, 'one more'), null); // each has its share

  // A node calls: it gets in, and one of theirs makes way.
  const node = enter(places, 'node', 'node');
  assert.equal(node.leaves, 'w0');
  // A second one calls and is of use.
  const worker = enter(places, 'worker', 'worker');
  assert.equal(worker.leaves, 'x0');
  places.used(worker.place);

  // The four call again as fast as they can. Each call that gets in pushes out one of their
  // own: their addresses hold more places than the node's one.
  let entered = 0;
  for (let round = 0; round < 2000; round++) {
    const got = enter(places, crowd[round % 4], `again${round}`);
    if (got === null) continue;
    entered += 1;
    assert.match(got.leaves, /^[wxyz]\d$|^again\d+$/, `round ${round}`);
  }
  assert.ok(entered > 400);
  assert.ok(places.holders.has(node.place));
  assert.ok(places.holders.has(worker.place));
  assert.equal(places.holders.size, 32);
  for (const address of crowd) assert.ok(places.held.get(address) <= 8);
});

test('the address of a connection is written one way', () => {
  assert.equal(addressOf({ remoteAddress: '::ffff:203.0.113.7' }), '203.0.113.7');
  assert.equal(addressOf({ remoteAddress: '203.0.113.7' }), '203.0.113.7');
  assert.equal(addressOf({ remoteAddress: '2001:db8::1' }), '2001:db8::1');
  assert.equal(addressOf({}), ''); // a connection that is gone already
});
