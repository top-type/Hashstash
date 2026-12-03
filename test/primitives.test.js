// Checks the building blocks against real Bitcoin data, so "same mining as Bitcoin"
// is tested against Bitcoin itself rather than against this code's own assumptions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sha256, sha256d, fromHex, toHex, parseAmount, exa, exaShort, human, Writer, Reader } from '../src/util.js';
import {
  bitsToTarget,
  targetToBits,
  work,
  serializeHeader,
  parseHeader,
  hashHeader,
  meetsTarget,
  displayHash,
  fromDisplayHash,
  asertTarget,
  difficulty,
  shareTarget,
  parentLink,
  DIFF1_TARGET,
} from '../src/pow.js';
import { bech32Encode, bech32Decode, convertBits } from '../src/bech32.js';
import { merkleRoot, coinbaseBranch, rootFromBranch } from '../src/merkle.js';
import { buildCoinbase, coinbaseParts, parseCoinbase, encodeHeight } from '../src/coinbase.js';
import { keyFromSeed, signMessage, verifyMessage, soundPoint, encodeAddress, decodeAddress } from '../src/keys.js';

const GENESIS_HASH = '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f';
const GENESIS_MERKLE = '4a5e1e4baab89f3a32518a88c31bc87f618f76673e2cc77ab2127b7afdeda33b';

test('Bitcoin genesis block header hashes to the known block hash', () => {
  const header = serializeHeader({
    version: 1,
    prevHash: Buffer.alloc(32),
    merkleRoot: fromDisplayHash(GENESIS_MERKLE),
    time: 1231006505,
    bits: 0x1d00ffff,
    nonce: 2083236893,
  });
  const hash = hashHeader(header);
  assert.equal(displayHash(hash), GENESIS_HASH);
  assert.ok(meetsTarget(hash, bitsToTarget(0x1d00ffff)));
  assert.deepEqual(parseHeader(header).nonce, 2083236893);
});

test('Bitcoin block 1 header hashes to the known block hash', () => {
  const header = serializeHeader({
    version: 1,
    prevHash: fromDisplayHash(GENESIS_HASH),
    merkleRoot: fromDisplayHash('0e3e2357e806b6cdb1f70b54c3a3a17b6714ee1f0e68bebb44a74b1efd512098'),
    time: 1231469665,
    bits: 0x1d00ffff,
    nonce: 2573394689,
  });
  assert.equal(displayHash(hashHeader(header)), '00000000839a8e6886ab5951d76f411475428afc90947ee320161bbf18eb6048');
});

test('a header names the block before it by its hash with the top 64 bits at zero', () => {
  // Bitcoin block 1's hash has 32 zero bits at the top; a header building on it here carries 64.
  const hash = fromDisplayHash('00000000839a8e6886ab5951d76f411475428afc90947ee320161bbf18eb6048');
  const before = toHex(hash);
  const link = parentLink(hash);
  assert.equal(displayHash(link), '000000000000000086ab5951d76f411475428afc90947ee320161bbf18eb6048');
  assert.equal(toHex(hash), before); // the hash itself is left alone
  // As a miner is sent it (every four bytes swapped), the field ends in sixteen zeros.
  assert.ok(toHex(link).endsWith('0000000000000000'));
  // A hash that already has the zeros is its own name, and one with none loses exactly eight bytes.
  assert.equal(toHex(parentLink(link)), toHex(link));
  const none = Buffer.alloc(32, 0xab);
  assert.equal(toHex(parentLink(none)), `${'ab'.repeat(24)}${'00'.repeat(8)}`);
  // A whole hash has the zeros only below 2^192, which takes about 2^32 times the easiest difficulty.
  assert.equal(DIFF1_TARGET / (1n << 192n), 0xffff0000n);
});

test('Bitcoin genesis coinbase transaction hashes to the genesis merkle root', () => {
  const message = Buffer.from('The Times 03/Jan/2009 Chancellor on brink of second bailout for banks');
  const pubkey =
    '04678afdb0fe5548271967f1a67130b7105cd6a828e03909a67962e0ea1f61deb649f6bc3f4cef38c4f35504e51ec112de5c384df7ba0b8d578a4c702b6bf11d5f';
  const tx = Buffer.concat([
    fromHex('01000000' + '01' + '00'.repeat(32) + 'ffffffff'),
    fromHex('4d' + '04ffff001d' + '0104' + '45'),
    message,
    fromHex('ffffffff' + '01' + '00f2052a01000000' + '43' + '41' + pubkey + 'ac' + '00000000'),
  ]);
  const txid = sha256d(tx);
  assert.equal(displayHash(txid), GENESIS_MERKLE);
  assert.equal(displayHash(merkleRoot([txid])), GENESIS_MERKLE);
});

test('compact targets decode and encode like Bitcoin', () => {
  assert.equal(bitsToTarget(0x1d00ffff), 0xffffn << 208n);
  assert.equal(bitsToTarget(0x1b0404cb), 0x0404cbn << (8n * 24n));
  assert.equal(bitsToTarget(0x207fffff), 0x7fffffn << (8n * 29n));
  for (const bits of [0x1d00ffff, 0x1b0404cb, 0x207fffff, 0x1f00ffff, 0x2000ffff, 0x170b3ce9, 0x03123456]) {
    assert.equal(targetToBits(bitsToTarget(bits)), bits, bits.toString(16));
  }
  // A target whose top byte has the high bit set needs the extra size byte.
  assert.equal(targetToBits(0x80n << 8n), 0x03008000);
  assert.throws(() => bitsToTarget(0x1d800000));
  assert.throws(() => bitsToTarget(0x1d000000));
});

test('work is the expected number of hashes for a target', () => {
  assert.equal(work(DIFF1_TARGET), 4295032833n); // Bitcoin difficulty 1 = 0x100010001 hashes
  assert.equal(work(bitsToTarget(0x207fffff)), 2n);
  assert.equal(work(bitsToTarget(0x2000ffff)), 256n);
  assert.equal(work(bitsToTarget(0x1f00ffff)), 65537n);
  assert.equal(difficulty(DIFF1_TARGET), 1);
  assert.equal(shareTarget(1), DIFF1_TARGET);
  assert.equal(shareTarget(2), DIFF1_TARGET / 2n);
});

test('ASERT keeps the target on schedule, doubles it one halflife late, halves it one halflife early', () => {
  const base = { anchorTarget: 1n << 200n, anchorTime: 1000, anchorHeight: 1, spacing: 600, halflife: 3600, limit: 1n << 250n };
  // parent at height 11 exactly on schedule (10 blocks after the anchor)
  assert.equal(asertTarget({ ...base, parentHeight: 11, parentTime: 1000 + 6000 }), 1n << 200n);
  assert.equal(asertTarget({ ...base, parentHeight: 11, parentTime: 1000 + 6000 + 3600 }), 1n << 201n);
  assert.equal(asertTarget({ ...base, parentHeight: 11, parentTime: 1000 + 6000 - 3600 }), 1n << 199n);
  // half a halflife late: about sqrt(2) easier
  const half = asertTarget({ ...base, parentHeight: 11, parentTime: 1000 + 6000 + 1800 });
  const ratio = Number((half * 1000000n) / (1n << 200n)) / 1e6;
  assert.ok(Math.abs(ratio - Math.SQRT2) < 1e-3, `ratio ${ratio}`);
  // never easier than the limit, never zero
  assert.equal(asertTarget({ ...base, parentHeight: 11, parentTime: 1000 + 6000 + 3600 * 1000 }), 1n << 250n);
  assert.equal(asertTarget({ ...base, parentHeight: 100000, parentTime: 1000 }), 1n);
});

test('an address is plain letters and digits: a look-alike character is refused, not read as the letter it resembles', () => {
  const address = encodeAddress('hash', Buffer.alloc(20, 7));
  assert.deepEqual(decodeAddress('hash', address.toUpperCase()), Buffer.alloc(20, 7)); // all capitals is one way to write it
  // The Kelvin sign becomes a k when lower-cased. In an address written in capitals it used to pass for one.
  const withKelvin = `${address.toUpperCase().slice(0, 8)}K${address.toUpperCase().slice(9)}`;
  assert.throws(() => decodeAddress('hash', withKelvin), /not a plain letter or digit/);
  assert.throws(() => decodeAddress('hash', `${address} `), /not a plain letter or digit/);
});

test('bech32 matches the BIP 173 reference address', () => {
  const program = fromHex('751e76e8199196d454941c45d1b3a323f1433bd6');
  const encoded = bech32Encode('bc', [0, ...convertBits(program, 8, 5, true)]);
  assert.equal(encoded, 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4');
  const decoded = bech32Decode(encoded);
  assert.equal(decoded.hrp, 'bc');
  assert.equal(toHex(Buffer.from(convertBits(decoded.words.slice(1), 5, 8, false))), toHex(program));
  assert.throws(() => bech32Decode('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5'), /checksum/);
});

test('addresses round trip and reject typos and addresses of other chains', () => {
  const id = fromHex('00112233445566778899aabbccddeeff00112233');
  const address = encodeAddress('hash', id);
  assert.match(address, /^hash1[a-z0-9]+$/);
  assert.equal(toHex(decodeAddress('hash', address)), toHex(id));
  assert.throws(() => decodeAddress('bc', address), /not an address of this chain/);
  const typo = address.slice(0, -1) + (address.endsWith('q') ? 'p' : 'q');
  assert.throws(() => decodeAddress('hash', typo));
});

test('Ed25519 keys match the RFC 8032 test vector', () => {
  const key = keyFromSeed(fromHex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60'));
  assert.equal(toHex(key.publicKey), 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a');
  const signature = signMessage(key, Buffer.alloc(0));
  assert.equal(
    toHex(signature),
    'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
  );
  assert.ok(verifyMessage(key.publicKey, Buffer.alloc(0), signature));
  assert.ok(!verifyMessage(key.publicKey, Buffer.from('x'), signature));
});

test('the edges of a signature are settled here, not by whichever library checks it', () => {
  // The curve, worked out here from its definition, to check the list in keys.js against.
  const P = 2n ** 255n - 19n;
  const L = 2n ** 252n + 27742317777372353535851937790883648493n;
  const mod = (x) => ((x % P) + P) % P;
  const power = (base, exponent) => {
    let result = 1n;
    for (let b = mod(base), e = exponent; e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) result = (result * b) % P;
    return result;
  };
  const inverse = (x) => power(x, P - 2n);
  const D = mod(-121665n * inverse(121666n));
  const add = ([x1, y1], [x2, y2]) => {
    const k = mod(D * x1 * x2 * y1 * y2);
    return [mod((x1 * y2 + x2 * y1) * inverse(1n + k)), mod((y1 * y2 + x1 * x2) * inverse(1n - k))];
  };
  const times = (n, point) => {
    let result = [0n, 1n];
    for (let i = 0; i < n; i++) result = add(result, point);
    return result;
  };
  /** The point 32 bytes stand for, or null when they stand for none. */
  const decode = (bytes) => {
    const copy = Buffer.from(bytes);
    const sign = BigInt(copy[31] >> 7);
    copy[31] &= 0x7f;
    const y = mod(BigInt(`0x${Buffer.from(copy).reverse().toString('hex')}`));
    const x2 = mod((y * y - 1n) * inverse(D * y * y + 1n));
    let x = power(x2, (P + 3n) / 8n);
    if (mod(x * x - x2) !== 0n) x = mod(x * power(2n, (P - 1n) / 4n));
    if (mod(x * x - x2) !== 0n) return null;
    return [(x & 1n) === sign ? x : mod(-x), y];
  };
  const encode = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex').reverse();
  const signed = (bytes) => {
    const copy = Buffer.from(bytes);
    copy[31] |= 0x80;
    return copy;
  };

  // Every way of writing a point of small order is refused: there are eight such points,
  // each with both signs and, for the smallest numbers, a second spelling above the prime.
  const small = new Set();
  const spellings = [0n, 1n, P - 1n, P, P + 1n, 0x05fc536d880238b13933c6d305acdfd5f098eff289f4c345b027b2c28f95e826n, 0x7a03ac9277fdc74ec6cc392cfa53202a0f67100d760b3cba4fd84d3d706a17c7n];
  for (const y of spellings) {
    for (const bytes of [encode(y), signed(encode(y))]) {
      assert.equal(soundPoint(bytes), false, bytes.toString('hex'));
      const point = decode(bytes);
      assert.deepEqual(times(8, point), [0n, 1n], `${bytes.toString('hex')} is of small order`);
      small.add(point.join());
    }
  }
  assert.equal(small.size, 8);

  // A point written with a number at or above the prime is refused even when it is an ordinary point.
  let unusual = null;
  for (let y = 2n; y < 19n && !unusual; y++) if (decode(encode(y)) && times(8, decode(encode(y))).join() !== '0,1') unusual = y;
  assert.notEqual(unusual, null);
  assert.equal(soundPoint(encode(unusual)), true); // written properly it is fine
  assert.equal(soundPoint(encode(unusual + P)), false); // the same point, spelled the other way

  // Honest keys and signatures are untouched, and s plus the size of the group is not taken.
  for (let i = 0; i < 20; i++) {
    const key = keyFromSeed(sha256(Buffer.from(`edge ${i}`)));
    const message = Buffer.from(`message ${i}`);
    const signature = signMessage(key, message);
    assert.equal(soundPoint(key.publicKey), true);
    assert.equal(soundPoint(signature.subarray(0, 32)), true);
    assert.equal(verifyMessage(key.publicKey, message, signature), true);
    const s = BigInt(`0x${Buffer.from(signature.subarray(32)).reverse().toString('hex')}`);
    const stretched = Buffer.concat([signature.subarray(0, 32), encode(s + L)]);
    if (s + L < 2n ** 256n) assert.equal(verifyMessage(key.publicKey, message, stretched), false);
    assert.equal(verifyMessage(signed(encode(1n)), message, signature), false);
    assert.equal(verifyMessage(key.publicKey, message, Buffer.concat([encode(1n), signature.subarray(32)])), false);
  }
});

test('a merkle branch rebuilds the same root as the full tree', () => {
  for (let count = 1; count <= 12; count++) {
    const txids = Array.from({ length: count }, (_, i) => sha256d(Buffer.from(`tx-${count}-${i}`)));
    const branch = coinbaseBranch(txids.slice(1));
    assert.equal(toHex(rootFromBranch(txids[0], branch)), toHex(merkleRoot(txids)), `${count} transactions`);
  }
});

test('coinbase round trips and is split correctly around the extranonce', () => {
  const minerId = fromHex('aabbccddeeff00112233445566778899aabbccdd');
  for (const height of [1, 16, 17, 127, 128, 255, 256, 32767, 32768, 500000, 2 ** 32]) {
    const extranonce = fromHex('0102030405060708090a0b0c');
    const tag = Buffer.from('/test/');
    const stateRoot = sha256d(Buffer.from(`state at ${height}`));
    const raw = buildCoinbase({ height, minerId, extranonce, tag, stateRoot });
    const parsed = parseCoinbase(raw);
    assert.equal(toHex(parsed.stateRoot), toHex(stateRoot));
    assert.equal(parsed.height, height);
    assert.equal(toHex(parsed.minerId), toHex(minerId));
    assert.equal(toHex(parsed.extranonce), toHex(extranonce));
    assert.equal(parsed.tag.toString(), '/test/');
    const { coinb1, coinb2 } = coinbaseParts({ height, minerId, extranonceSize: 12, tag, stateRoot });
    assert.equal(toHex(Buffer.concat([coinb1, extranonce, coinb2])), toHex(raw));
  }
  assert.equal(toHex(encodeHeight(128)), '028000');
  const good = buildCoinbase({ height: 5, minerId, extranonce: Buffer.alloc(12), tag: Buffer.alloc(0), stateRoot: Buffer.alloc(32, 3) });
  // The commitment sits in a second output, the way Bitcoin carries its witness commitment.
  assert.ok(good.toString('hex').includes('266a2442485352' + '03'.repeat(32)));
  assert.throws(() => buildCoinbase({ height: 5, minerId, extranonce: Buffer.alloc(12), tag: Buffer.alloc(0) }), /state root/);
  assert.throws(() => parseCoinbase(Buffer.concat([good, Buffer.from([0])])));
  assert.throws(() => parseCoinbase(good.subarray(0, good.length - 1)));
  // Both outputs carry the value zero. A coinbase that writes anything else there is
  // refused, so the same block cannot be written in more than one way.
  for (const script of ['1976a914', '266a2442485352']) {
    const value = good.indexOf(Buffer.from(script, 'hex')) - 8;
    assert.equal(toHex(good.subarray(value, value + 8)), '00'.repeat(8));
    for (let i = 0; i < 8; i++) {
      const changed = Buffer.from(good);
      changed[value + i] = 1;
      assert.throws(() => parseCoinbase(changed), /output value/);
    }
  }
});

test('a real Stratum job from the original protocol documentation assembles into a valid share', () => {
  // mining.notify / mining.submit example published with the Stratum mining protocol.
  const extranonce1 = '08000002';
  const prevhash = '4d16b6f85af6e2198f44ae2a6de67f78487ae5611b77c6c0440b921e00000000';
  const coinb1 =
    '01000000010000000000000000000000000000000000000000000000000000000000000000ffffffff20020862062f503253482f04b8864e5008';
  const coinb2 =
    '072f736c7573682f000000000100f2052a010000001976a914d23fcdf86f7e756a64a7a9688ef9903327048ed988ac00000000';
  const submit = { extranonce2: '00000001', ntime: '504e86ed', nonce: 'b2957c02' };
  const swap32 = (buf) => {
    const out = Buffer.from(buf);
    for (let i = 0; i < out.length; i += 4) out.subarray(i, i + 4).reverse();
    return out;
  };
  const coinbase = fromHex(coinb1 + extranonce1 + submit.extranonce2 + coinb2);
  const header = Buffer.concat([
    swap32(fromHex('00000002')),
    swap32(fromHex(prevhash)),
    sha256d(coinbase),
    swap32(fromHex(submit.ntime)),
    swap32(fromHex('1c2ac4af')),
    swap32(fromHex(submit.nonce)),
  ]);
  const hash = hashHeader(header);
  assert.ok(meetsTarget(hash, DIFF1_TARGET), `share hash ${displayHash(hash)} should meet difficulty 1`);
});

test('amounts are read and written in exahashes', () => {
  // One exahash is 10^18 hashes, and its last decimal place is a single hash.
  assert.equal(parseAmount('1'), 10n ** 18n);
  assert.equal(parseAmount('1.5'), 1500000000000000000n);
  assert.equal(parseAmount('0.006'), 6000000000000000n);
  assert.equal(parseAmount('.5'), 500000000000000000n);
  assert.equal(parseAmount('2.'), 2n * 10n ** 18n);
  assert.equal(parseAmount(' 007 '), 7n * 10n ** 18n);
  assert.equal(parseAmount('0.000000000000000001'), 1n);
  assert.equal(parseAmount('0'), 0n);
  assert.throws(() => parseAmount('0.0000000000000000001'), /at most 18 decimal places/);
  // A comma is refused and not guessed at: read as setting thousands apart, the one in
  // "0,006" would make six thousandths into six. Nothing else is read into an amount either.
  for (const text of ['0,006', '1,500', '1,5', '1_000', '1.5M', '2E', '1e3', '-3', '+3', '', '.', '1.5.5', '1 5', '0x10']) assert.throws(() => parseAmount(text), /invalid amount/, text);
  assert.equal(parseAmount('340282366920938463463.374607431768211455'), (1n << 128n) - 1n);
  assert.throws(() => parseAmount('340282366920938463463.374607431768211456'), /amount too large/);

  // Written to the last hash.
  assert.equal(exa(0n), '0');
  assert.equal(exa(1n), '0.000000000000000001');
  assert.equal(exa(1500000000000000000n), '1.5');
  assert.equal(exa(6046130473192248n), '0.006046130473192248');
  assert.equal(exa(12345n * 10n ** 18n), '12345');
  assert.equal(exa('1229822102'), '0.000000001229822102');
  // And cut to four significant digits: nothing is rounded up, and the whole part is never cut.
  assert.equal(exaShort(1386979275403123456n), '1.386');
  assert.equal(exaShort(6046130473192248n), '0.006046');
  assert.equal(exaShort(1229822102n), '0.000000001229');
  assert.equal(exaShort(5630897n), '0.00000000000563');
  assert.equal(exaShort(999999999999999999n), '0.9999');
  assert.equal(exaShort(12345678901234567890n), '12.34');
  assert.equal(exaShort(1234567890123456789012n), '1,234');
  assert.equal(exaShort(12345678n * 10n ** 18n + 9n), '12,345,678');
  assert.equal(exaShort(1n), '0.000000000000000001');
  assert.equal(exaShort(0n), '0');
  // Asked to, the cut goes up instead: for the least amount to type somewhere.
  assert.equal(exaShort(60461304731922n), '0.00006046');
  assert.equal(exaShort(60461304731922n, true), '0.00006047');
  assert.equal(exaShort(6046n * 10n ** 10n, true), '0.00006046');
  assert.equal(exaShort(999950000000000001n, true), '1');
  // What is written reads back as the same amount.
  for (const value of [0n, 1n, 5630897n, 6046130473192248n, 10n ** 18n, (1n << 128n) - 1n]) assert.equal(parseAmount(exa(value)), value);

  // A number that is not an amount (a hashrate, a size in bytes) is shortened with a letter.
  assert.equal(human(999n), '999');
  assert.equal(human(65537n), '65.54k');
  assert.equal(human(4295032833n), '4.295G');
  // Rounded up to a thousand of its unit, a number is one of the next unit.
  assert.equal(human(999949n), '999.9k');
  assert.equal(human(999950n), '1M');
  assert.equal(human(999999999n), '1G');
  assert.equal(human(123456789n), '123.5M');
});

test('binary reader and writer agree', () => {
  const raw = new Writer().u8(7).u32(0xdeadbeef).u64(2 ** 40).u128((1n << 100n) + 5n).varint(300).varbytes(Buffer.from('hi')).done();
  const r = new Reader(raw);
  assert.equal(r.u8(), 7);
  assert.equal(r.u32(), 0xdeadbeef);
  assert.equal(r.u64(), 2 ** 40);
  assert.equal(r.u128(), (1n << 100n) + 5n);
  assert.equal(r.varint(), 300);
  assert.equal(r.varbytes().toString(), 'hi');
  r.end();
  assert.throws(() => new Reader(Buffer.from([0xfd, 0x01, 0x00])).varint(), /canonical/);
});
