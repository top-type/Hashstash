// The commands of the command line, which cli.js starts: run a node, keep a wallet, send
// transactions, take part in governance, and mine with the built-in CPU miner.
import fs from 'node:fs';
import { CURVE_DIR, LAUNCH_DIR, NETWORK_DIR, PUBLIC_WALLET, defaultPeers, getCurveParams, getLaunchParams, getPublicParams, curveHost } from './params.js';
import path from 'node:path';
import { generateSeed, keyFromSeed, encodeAddress, decodeAddress, SEED_BYTES } from './keys.js';
import { decodeTx, signTx, txSize, verifyTx } from './tx.js';
import { verifyBalanceProof } from './proof.js';
import { genesis } from './block.js';
import { displayHash } from './pow.js';
import { parseAmount, exa, human, fromHex, toHex, MAX_U128 } from './util.js';
import { storageBytes, storageCost } from '../web/lib/storage.js';
import { POLICY_FIELDS, isPolicyAmount, validateSetting, validateTiming } from '../web/lib/curve-policy.js';

function profileOption(params) {
  return params.launch ? ' --launch' : !params.publicCurve ? ' --curve' : '';
}

function profileFolder(params) {
  return params.publicCurve ? NETWORK_DIR : params.launch ? LAUNCH_DIR : CURVE_DIR;
}

function profileWallet(params) {
  return params.publicCurve ? PUBLIC_WALLET : params.launch ? 'wallet-launch.json' : 'wallet-curve.json';
}

function curveHelp(params) {
  const profile = profileOption(params);
  const title = params.publicCurve ? 'public curve network'
    : (params.launch ? 'launch rehearsal' : 'local network') + ', test balances only';
  const network = params.publicCurve ? `  --peer HOST:PORT            connect to a chosen peer (repeatable)
  --seed DNS[:PORT]           discover peers through a DNS seed (repeatable)
  --no-peers                  start without outbound peers
  ${defaultPeers(params).length ? 'Defaults to ' + defaultPeers(params).join(' and ') + ' unless a peer, seed or --no-peers is given.' : 'Staging build. No default peers.'}
  --data DIR                  use another chain directory
  --p2p-host HOST             peer listener (default 127.0.0.1)
  --stratum-host HOST         mining listener (default 127.0.0.1)
  --no-stratum                do not start a mining listener
  --full-index                index all transactions and address history on disk
  --api-host HOST             wallet and API listener (default 127.0.0.1)
  --p2p-port N | --stratum-port N | --api-port N
  HASHSTASH_PUBLIC_STRATUM    advertised public IP:PORT for miners`
    : params.launch ? '  --peer IP:PORT              connect to a private rehearsal peer (repeatable)\n  Mining uses ASIC difficulty. No public peers or DNS discovery.'
      : `  --no-peers                  start without outbound peers
  --no-stratum                do not start a mining listener
  mine                        CPU miner paying the local wallet`;
  return `hashstash${profile} - ${title}

Usage: node src/cli.js${profile} <command> [options]

  node                        local API and wallets at http://127.0.0.1:${params.apiPort}
                              Stratum ${params.stratumPort}, P2P ${params.p2pPort}, data ./data/${profileFolder(params)}
${network}
  wallet new                  create ./${profileWallet(params)} or use --wallet FILE
  address | balance | proof   inspect your local account
  status | block | peers | miners
  send ADDRESS EH [--expiry HEIGHT]
                              Last block that may include the transfer.
                              Omit --expiry for no deadline.
  buyback EH | setmemo --memo-text WORDS | setmemo --clear
  Senders pay once to open an account or grow their public account memo.
  Only hashes can be sent or used to pay fees. Storage fees go to the buyback.
  A stash sale can pay its own fee from immediately available proceeds.
  --max-storage-fee EH        cap the charge for send or setmemo (0 to refuse it)
                              Default rate limit is ten times the starting rate.

Swaps
  buy EH --min-out STASH --expiry HEIGHT
  sell STASH --min-out EH --expiry HEIGHT
  swap buy|sell AMOUNT        equivalent to buy or sell with the same options
  Check status for next-block prices before other trades.
  Spot (default) reopens in the closing block. During a decision add
  --proposal ID --market both|pass|fail. A trade on both books must meet
  the minimum on each. Reuse proceeds on the same branch while trading.
  Only the winning history settles. Expiry is a block height.

Governance
  propose --backing EH [--pay ADDRESS:EH ...] [--burn EH]
  Payments and any burn determine the amount requested from the reserve.
  Any setting below takes its exact proposed value. Omitted settings stay
  unchanged. Buybacks move pool revenue into the reserve. Amounts that
  would leave too little trading precision wait in the pool.
  Reverse buybacks burn hashes from the reserve. Both flows pause when
  stash supply is zero. Neither changes stash balances.
    --ratio PPM               target reserve ratio, 1 to 999999
    --adjustment SECONDS      time for one doubling or halving toward the target
    --premium PPM             Pass premium at a 90% reserve ratio (2500 = 0.25%)
    --half-life SECONDS       time to move half the pool into the reserve
    --reverse-half-life SECONDS
                              time to burn half the reserve, 0 to turn it off
    --storage HASHES          one-time fee per new account byte, in whole hashes
    --tx-fee HASHES           minimum network fee per transaction byte
    --min-backing PPM         share of a block reward, minimum one hash
    --miners PPM              miners' share of network fees, 0 to 1000000
    --lead SECONDS            time the best-backed proposal must lead
    --window SECONDS          decision duration, at least 3 target intervals
    --blocktime SECONDS       target block interval, 1 to 8191
    --blocksize BYTES         maximum block size, at least 686 bytes
    --candidates N            maximum competing proposals, at least 1
  back ID --hashes EH         add backing to a competing proposal
  proposals [--all] | proposal ID

${params.publicCurve ? 'Use --api URL for a specific node. For isolated testing see --curve help or --launch help.'
    : 'Use' + profile + ' on every command. ' + (params.launch ? 'Listeners default to loopback. Use numeric private IPs for LAN tests.' : 'The default API accepts numeric loopback only.')}
Use --api-port PORT to select another local node. Amounts accept up to
18 decimal places. Signed transactions also accept --fee EH and --memo-text.
--fee and --backing apply to this transaction. --tx-fee and --min-backing
set network rules if the proposal passes.`;
}

const BOOLEAN_FLAGS = new Set(['all', 'version-rolling', 'help', 'clear', 'curve', 'launch', 'no-peers', 'no-stratum', 'full-index']);
const REPEATABLE = new Set(['peer', 'seed', 'pay']);
// What each command takes: how many words after its name at most, and which options on
// top of the common ones. Anything else is refused, so a slip of the keyboard is not
// quietly left out of what gets signed.
const COMMON_OPTIONS = ['curve', 'launch', 'api', 'api-port', 'wallet', 'fee', 'help'];
const MEMO_OPTIONS = ['memo', 'memo-text', 'memo-file']; // on everything that sends a transaction
const SWAP_OPTIONS = ['market', 'proposal', 'min-out', 'expiry', ...MEMO_OPTIONS];
const POLICY_FLAGS = { fee: 'tx-fee', backing: 'min-backing', halfLife: 'half-life', reverseHalfLife: 'reverse-half-life' };
const policyFlag = name => POLICY_FLAGS[name] ?? name;
const COMMANDS = {
  node: [0, ['data', 'stratum-host', 'stratum-port', 'peer', 'seed', 'p2p-host', 'p2p-port', 'api-host', 'start-difficulty']],
  mine: [0, ['address', 'host', 'port', 'stratum-port', 'worker', 'version-rolling']],
  wallet: [1, []],
  address: [0, []],
  balance: [1, []],
  proof: [1, []],
  send: [2, ['asset', ...MEMO_OPTIONS, 'max-storage-fee', 'expiry']],
  buyback: [1, MEMO_OPTIONS],
  setmemo: [0, ['clear', ...MEMO_OPTIONS, 'max-storage-fee']],
  back: [1, ['hashes', ...MEMO_OPTIONS]],
  proposals: [0, ['all']],
  proposal: [1, []],
  status: [0, []],
  block: [1, []],
  peers: [0, []],
  miners: [0, []],
  propose: [0, ['raise', 'pay', 'burn', 'backing', ...POLICY_FIELDS.map(policyFlag), ...MEMO_OPTIONS]],
  buy: [1, SWAP_OPTIONS],
  sell: [1, SWAP_OPTIONS],
  swap: [2, SWAP_OPTIONS],
};
const LOCAL_COMMANDS = { ...COMMANDS, node: [0, [...COMMANDS.node[1], 'no-peers', 'no-stratum']] };
const PUBLIC_COMMANDS = { ...COMMANDS, node: [0, [...LOCAL_COMMANDS.node[1], 'full-index']] };

function parseArgs(argv) {
  const positional = [];
  const flags = new Map();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq < 0 ? arg.slice(2) : arg.slice(2, eq);
    let value;
    if (eq >= 0) value = arg.slice(eq + 1);
    else if (BOOLEAN_FLAGS.has(name)) value = true;
    else {
      value = argv[++i];
      // Never swallow a network selector or a disabled listener as a missing option value.
      if (value === undefined || ['--curve', '--launch', '--no-peers', '--no-stratum', '--full-index'].includes(value)) {
        throw new Error(`--${name} needs a value`);
      }
    }
    if (!flags.has(name)) flags.set(name, []);
    flags.get(name).push(value);
  }
  return { positional, flags };
}

let args;
const opt = (name, fallback) => (args.flags.has(name) ? args.flags.get(name).at(-1) : fallback);
const opts = (name) => args.flags.get(name) ?? [];
function curvePolicy() {
  const policy = {};
  for (const name of POLICY_FIELDS) {
    const flag = policyFlag(name);
    const raw = opt(flag);
    if (raw === undefined) continue;
    let value;
    if (isPolicyAmount(name)) {
      if (!/^\d{1,39}$/.test(raw) || BigInt(raw) > MAX_U128) throw new Error(`--${flag} requires a whole number of hashes from 0 through ${MAX_U128}`);
      value = BigInt(raw);
    } else {
      if (!/^\d+$/.test(raw)) throw new Error(`--${flag} requires a whole number`);
      value = Number(raw);
    }
    policy[name] = validateSetting(name, value);
  }
  return policy;
}

function policyText(name, value) {
  switch (name) {
    case 'ratio': return `target reserve ratio ${value} ppm`;
    case 'adjustment': return `ratio adjustment ${value} seconds per doubling or halving`;
    case 'premium': return `premium ${value} ppm at 90% reserve ratio`;
    case 'halfLife': return `buyback half-life ${value} seconds`;
    case 'reverseHalfLife': return value ? `reserve burn half-life ${value} seconds` : 'reserve burn off';
    case 'storage': return `storage ${value} hashes per new byte`;
    case 'fee': return `minimum network fee ${value} hashes per transaction byte`;
    case 'backing': return `minimum backing ${value} ppm of reward (at least one hash)`;
    case 'miners': return `miners' share ${value} ppm of network fees`;
    case 'lead': return `lead period ${value} ${value === 1 ? 'second' : 'seconds'}`;
    case 'window': return `decision window ${value} ${value === 1 ? 'second' : 'seconds'}`;
    case 'blocktime': return `target block interval ${value} seconds`;
    case 'blocksize': return `maximum block size ${value} bytes`;
    case 'candidates': return `maximum competing proposals ${value}`;
    default: throw new Error('unknown curve setting ' + name);
  }
}

// An amount as it is printed: in exahashes, to the last hash. "EH" follows hashes, "stash" follows stash.
const fmt = (value) => exa(value);
function perStash(reserve, supply, ratio) {
  const n = BigInt(reserve) * 1000000n;
  const d = BigInt(supply) * BigInt(ratio);
  const places = 12 + Math.max(0, d.toString().length - n.toString().length);
  const scale = 10n ** BigInt(places);
  const scaled = n * scale / d;
  const fraction = (scaled % scale).toString().padStart(places, '0').replace(/0+$/, '');
  const price = fraction ? `${scaled / scale}.${fraction}` : String(scaled / scale);
  return `${n * scale % d ? '≈' : ''}${price} EH per stash`;
}
/**
 * The fee paid when none is named: the smallest the latest block allows for a transaction
 * of `size` bytes, at `perByte` for each. A rate of more than ten times what the chain
 * started with is not paid without being told to. How far proposals have moved the rate
 * is the node's word: it stands in a ledger nobody here has checked block by block.
 */
export function unaskedFee(perByte, size, params) {
  const fee = perByte * BigInt(size);
  if (perByte > 10n * params.minFee) {
    throw new Error(`the smallest fee the latest block allows works out at ${fmt(perByte)} EH a byte, more than ten times what the chain started with. To pay it, say so: --fee ${fmt(fee)}`);
  }
  return fee;
}
/**
 * A memo as it is printed: its words in quotes if its bytes read as words, otherwise its
 * hex. A long one is cut short and its length said. `total` is how many bytes it has in
 * all, where a list gave only its start.
 */
function shownMemo(memo, total) {
  const bytes = Buffer.from(memo, 'hex');
  const length = Math.max(Number(total ?? 0), bytes.length);
  const part = length > bytes.length; // only its start is here
  // Cut by whole characters: one that takes two places in a string is never cut in half.
  const shown = (text, most, quote = '') => {
    // At most two UTF-16 code units per character. A whole block can fit in this field.
    const characters = Array.from(text.slice(0, 2 * most + 1));
    return part || characters.length > most ? `${quote}${characters.slice(0, most).join('')}...${quote} (${length} bytes)` : `${quote}${text}${quote}`;
  };
  try {
    // Where only the start is here, it may stop in the middle of a character: read up to that character.
    // ignoreBOM keeps a byte-order mark at the start in the words, where the next line finds it.
    const words = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(part ? bytes.subarray(0, bytes.length - cutCharacter(bytes)) : bytes);
    if (!UNSEEN.test(words)) return shown(words, 120, '"');
  } catch {
    // Not text.
  }
  return shown(memo, 128);
}
// What a reader does not see, or cannot tell apart, the same as on the site (memoWords in
// web/lib/offline.js): control and format characters, line and paragraph separators, code
// points nobody has given a meaning, private ones, and those a screen leaves out by rule.
// Here a line feed is one of them: what is printed is one line.
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
/** How many bytes at the end are the start of a character that is not all there: 0 to 3. Bytes that could never start one are not counted. */
function cutCharacter(bytes) {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back];
    if ((byte & 0xc0) === 0x80) continue; // a byte from inside a character: look for the one that starts it
    const needs = byte >= 0xf0 && byte <= 0xf4 ? 4 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xc2 && byte <= 0xdf ? 2 : 1;
    return needs > back ? back : 0;
  }
  return 0;
}
/**
 * A length of time in words, to its two largest parts: "45 seconds", "6 hours",
 * "2 hours 10 minutes". The lead period and the decision window are lengths of time.
 */
export function span(seconds) {
  let left = Math.round(Number(seconds));
  if (!Number.isSafeInteger(left) || left < 0) return 'an unknown time';
  const sizes = [['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];
  const first = sizes.findIndex(([, size]) => left >= size);
  if (first === -1) return '0 seconds';
  const parts = [];
  for (const [name, size] of sizes.slice(first, first + 2)) {
    const n = Math.floor(left / size);
    left -= n * size;
    if (n > 0) parts.push(`${n} ${name}${n === 1 ? '' : 's'}`);
  }
  return parts.join(' ');
}
// A number that is not an amount: how many blocks, how many bytes.
const num = (value) => {
  const n = BigInt(value);
  return n >= 10000n ? `${n} (${human(n)})` : `${n}`;
};
// Much of what is printed comes from a node or, through it, from miners and other
// people's transactions. It is printed as text and nothing else: a character that would
// move the cursor, start a new line or reorder what is shown comes out as "?".
const plain = (text) => String(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
const say = (line = '') => console.log(plain(line));
function main(params) {
  const [command, ...rest] = args.positional;
  if (!command || command === 'help' || opt('help')) {
    console.log(curveHelp(params));
    return undefined;
  }
  const cli = 'node src/cli.js' + profileOption(params);
  const available = params.publicCurve ? PUBLIC_COMMANDS : params.launch ? COMMANDS : LOCAL_COMMANDS;
  if (!Object.hasOwn(available, command)) throw new Error(`unknown command "${command}". Run "${cli} help" for the list.`);
  const [mostWords, options] = available[command];
  if (rest.length > mostWords) {
    throw new Error(`"${rest[mostWords]}" is one word too many for "${command}". Run "${cli} help" for what it takes.`);
  }
  for (const [name, values] of args.flags) {
    if (!COMMON_OPTIONS.includes(name) && !options.includes(name)) {
      throw new Error(`"${command}" has no option --${name}. Run "${cli} help" for the list.`);
    }
    if (values.length > 1 && !REPEATABLE.has(name)) throw new Error(`--${name} is given more than once`);
  }
  const apiBase = String(opt('api', `http://127.0.0.1:${opt('api-port', params.apiPort)}`)).replace(/\/$/, '');
  const walletFile = path.resolve(opt('wallet', profileWallet(params)));
  if (!params.publicCurve) {
    const api = new URL(apiBase);
    const production = getPublicParams();
    const mainPorts = [production.apiPort, production.p2pPort, production.stratumPort];
    if (api.protocol !== 'http:' || !curveHost(params, api.hostname.replace(/^\[|\]$/g, '')) ||
        !api.port || api.username || api.password || api.search || api.hash || !['/', '/api'].includes(api.pathname)) {
      throw new Error(params.launch ? 'the launch rehearsal API requires a numeric loopback or private HTTP address and port'
        : 'the local curve API requires a numeric loopback HTTP address and port');
    }
    if (!curveHost(params, opt('host', '127.0.0.1'))) throw new Error(params.launch
      ? 'the launch rehearsal miner requires a loopback or private IP' : 'the local curve miner requires loopback');
    const ports = [api.port, opt('api-port'), opt('port'), opt('p2p-port'), opt('stratum-port'), ...opts('peer').map((p) => p.split(':').at(-1))];
    if (!params.launch && ports.some((port) => mainPorts.includes(Number(port)))) throw new Error('use separate ports for the local curve network');
  }

  let checkedNetwork = false;
  async function api(pathname, body) {
    // The rehearsal deliberately exercises the public ports. An old node on
    // the same machine must not be mistaken for the new chain, even on reads.
    if ((params.launch || params.publicCurve) && !checkedNetwork && pathname !== '/status') await api('/status');
    let response;
    try {
      response = await fetch(apiBase + pathname, {
        redirect: 'error',
        ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      });
    } catch {
      throw new Error(`cannot reach a node at ${apiBase}. Start one with: ${cli} node`);
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error(`${apiBase} does not answer the way a node does (status ${response.status})`);
    }
    if (!response.ok) throw new Error(data?.error ?? `request failed with status ${response.status}`);
    if ((params.launch || params.publicCurve) && pathname === '/status') {
      if (data?.chainId !== displayHash(genesis(params).hash)) throw new Error('the node is on another chain. Start a ' +
        (params.launch ? '--launch rehearsal node' : 'public Hashstash node'));
      checkedNetwork = true;
    }
    return data;
  }

  function wallet() {
    if (!fs.existsSync(walletFile)) throw new Error(`no wallet at ${walletFile}. Create one with: ${cli} wallet new`);
    let file;
    let key;
    try {
      file = JSON.parse(fs.readFileSync(walletFile, 'utf8'));
      key = keyFromSeed(fromHex(file.seed, SEED_BYTES));
    } catch {
      throw new Error(`${walletFile} is not a wallet file: it should hold a key seed of ${SEED_BYTES} bytes`);
    }
    // The file states its address and public key next to the seed. If they are not this
    // seed's, the file was changed by hand or damaged, and its owner may be expecting
    // another address than the one that would sign.
    const address = encodeAddress(params.hrp, key.id);
    if ((file.address !== undefined && file.address !== address) || (file.publicKey !== undefined && file.publicKey !== toHex(key.publicKey))) {
      throw new Error(`${walletFile} does not agree with itself: its key is the key of ${address}, and it states ${file.address === address ? 'another public key' : file.address}. Nothing was done.`);
    }
    return key;
  }
  const myAddress = () => encodeAddress(params.hrp, wallet().id);
  const accountOf = (address) => toHex(decodeAddress(params.hrp, address));

  /** Read one consistent view for automatic fees. Retry once if a block arrived between requests. */
  async function signingContext(address, chainId, initialStatus, fields) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const status = attempt === 0 && initialStatus ? initialStatus : await api('/status');
      if (status.chainId !== displayHash(chainId)) {
        throw new Error(`the node at ${apiBase} is on another chain than this program: its first block is ${status.chainId}, and ours is ${displayHash(chainId)}. Nothing was signed.`);
      }
      if (fields.type === 'swap') checkSwapMarket(status, fields);
      const account = await api(`/account/${address}`);
      if (!account.exists) {
        throw new Error(`your address ${address} holds nothing on this chain, so there is no account to send from. If hashes are on their way to it, wait for the block that carries them.`);
      }
      // Pending transactions count toward nextNonce. The proof covers confirmed transactions only.
      const tx = { ...fields, nonce: account.nextNonce, born: account.born };
      const writes = ['transfer', 'setmemo'].includes(fields.type);
      let proof, bytes = 0;
      if (writes || tx.policy || opt('fee') === undefined) {
        proof = verifyBalanceProof(await api(`/proof/${address}`), params, address);
        if (proof.blockHash !== status.tip || proof.asOfBlock !== status.height || !proof.exists ||
            proof.born !== account.born || proof.nonce !== account.nonce) continue;
      }
      if (tx.policy) validateTiming(tx.policy, proof.curve);
      if (writes) {
        // Derive the extra charge from the same committed tip as the sender.
        // A pending change can invalidate this quote, never increase the signed cost.
        let exists = true;
        if (tx.type === 'transfer') {
          if (tx.expiry !== undefined && tx.expiry <= proof.asOfBlock) {
            throw new Error(`the transfer has already expired. Choose --expiry ${proof.asOfBlock + 1} or later`);
          }
          const to = encodeAddress(params.hrp, tx.to);
          const [raw, recipient] = await Promise.all([api(`/proof/${to}`), api(`/account/${to}`)]);
          const checked = verifyBalanceProof(raw, params, to);
          if (checked.blockHash !== proof.blockHash || checked.exists !== recipient.exists) continue;
          exists = checked.exists;
          if (exists !== recipient.pending.exists) throw new Error('the recipient has a pending account change. Wait for confirmation before sending again');
        } else if (account.pending.memo !== proof.memo) {
          throw new Error('your account memo has a pending update. Wait for confirmation before changing it again');
        }
        bytes = storageBytes(tx, exists, proof.memo);
        const cost = storageCost(tx, exists, proof.memo, proof.curve.storage);
        if (cost > MAX_U128) throw new Error('the required storage fee exceeds the largest signed amount');
        const limit = opt('max-storage-fee') === undefined
          ? 10n * params.curveStorage * BigInt(bytes) : parseAmount(opt('max-storage-fee'));
        if (cost > limit) {
          throw new Error(`storage for ${bytes} new bytes costs ${fmt(cost)} EH, above the ${fmt(limit)} EH limit. To allow it, use --max-storage-fee ${fmt(cost)}`);
        }
        if (cost) tx.storageFee = cost;
      }
      // A positive storage fee has its own signed field. Include it in the
      // byte count before computing the ordinary network fee and checking fit.
      const size = txSize(tx);
      if (size > status.nextBlock.maxTxBytes) {
        throw new Error(`the transaction is ${size} bytes, and a block has room for one of ${status.nextBlock.maxTxBytes} at most`);
      }
      if (opt('fee') !== undefined) tx.fee = parseAmount(opt('fee'));
      else {
        const rate = proof.curve.fee;
        tx.fee = unaskedFee(rate, size, params);
      }
      // Conditional orders may use market credits and sales may pay from
      // their proceeds. Let the node check those against the execution state.
      if (tx.type !== 'swap' || (tx.side === 'buy' && tx.market === 'spot')) {
        const cost = (tx.amount ?? tx.backing ?? 0n) + tx.fee + (tx.storageFee ?? 0n);
        if (BigInt(account.pending.hashes) < cost) {
          throw new Error('not enough hashes: need ' + fmt(cost) + ' EH including fees');
        }
      }
      return { tx, size, bytes };
    }
    throw new Error('the fee proof, account and reported tip do not agree. Nothing was signed. Try again with a synchronized node.');
  }

  /** Signs with the wallet and submits. Returns the transaction id. */
  async function submit(fields, status) {
    const key = wallet();
    const address = encodeAddress(params.hrp, key.id);
    const chainId = genesis(params).hash;
    // A memo can go on any transaction. The commands that say something about theirs hand it over themselves.
    if (fields.memo === undefined) fields = { ...fields, memo: memoOption() };
    const { tx, size, bytes } = await signingContext(address, chainId, status, fields);
    const raw = signTx(tx, key, chainId);
    const { fee, storageFee } = tx;
    if (fee > 0n) {
      say(`fee ${fmt(fee)} EH for ${size} bytes`);
    }
    if (storageFee) say(`storage ${fmt(storageFee)} EH for ${bytes} new ${bytes === 1 ? 'byte' : 'bytes'}, all to the buyback. Total fees ${fmt(fee + storageFee)} EH`);
    if (fields.memo && !['buyback', 'propose', 'setmemo'].includes(fields.type)) say(`memo ${shownMemo(fields.memo)}`);
    const { id } = await api('/tx', { hex: toHex(raw) });
    return id;
  }

  /** The memo given with --memo (hex), --memo-text (words) or --memo-file (a file's bytes), as hex, or null. */
  function memoOption() {
    if (MEMO_OPTIONS.filter((name) => opt(name) !== undefined).length > 1) throw new Error('give the memo one way: as hex with --memo, as words with --memo-text, or as a file with --memo-file');
    if (opt('memo-text') !== undefined) {
      const memo = Buffer.from(String(opt('memo-text')), 'utf8').toString('hex');
      if (memo.length === 0) throw new Error('--memo-text takes the words of the memo');
      return memo;
    }
    if (opt('memo-file') !== undefined) {
      const file = path.resolve(String(opt('memo-file')));
      let memo;
      try {
        memo = fs.readFileSync(file).toString('hex');
      } catch {
        throw new Error(`--memo-file: cannot read ${file}`);
      }
      if (memo.length === 0) throw new Error(`--memo-file: ${file} is empty`);
      return memo;
    }
    if (opt('memo') === undefined) return null;
    const memo = String(opt('memo')).toLowerCase();
    if (memo.length === 0 || memo.length % 2 !== 0 || !/^[0-9a-f]+$/.test(memo)) throw new Error('--memo takes hex: two characters, 0-9 or a-f, for every byte. For words, use --memo-text');
    return memo;
  }

  /** Looks a proposal up, so a transaction can quote the exact proposal it is for. */
  async function proposalIn(idText, wanted) {
    if (!/^\d+$/.test(idText ?? '')) throw new Error('give the proposal number');
    const p = await api(`/proposal/${idText}`);
    // What gets signed names the proposal by the number typed here, whatever was answered.
    if (p.id !== Number(idText)) throw new Error(`asked the node about proposal ${idText} and it answered about another one. Nothing was signed.`);
    if (p.status !== wanted) {
      const now = { competing: 'still competing for consideration', open: 'under consideration' }[p.status] ?? `closed (${p.status})`;
      const need = wanted === 'open' ? 'under consideration' : 'competing for consideration';
      throw new Error(`proposal ${idText} is ${now}; this needs a proposal that is ${need}`);
    }
    // Bind the order to the original signed transaction.
    const { proposalHex } = await api(`/proposal/${p.id}/transaction`);
    const terms = decodeTx(fromHex(proposalHex));
    if (terms.type !== 'propose' || toHex(terms.id) !== p.key || !verifyTx(terms, genesis(params).hash) ||
        String(terms.raise) !== p.raise ||
        !terms.policy) {
      throw new Error('the signed proposal does not match the quoted terms on this chain. Nothing was signed.');
    }
    return { ...p, raise: terms.raise, policy: terms.policy };
  }

  function unsignedOption(name, min, max) {
    const text = opt(name);
    const value = Number(text);
    if (!/^\d+$/.test(text ?? '') || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error(`--${name} requires a whole number from ${min} through ${max}`);
    }
    return value;
  }

  function checkSwapMarket(status, { market, expiry, proposal }) {
    if (!status.curve) throw new Error('trading starts after the first block');
    if (expiry <= status.height) throw new Error('the swap has already expired');
    const next = status.nextBlock.curve;
    if (!next) throw new Error('this node does not report the next block’s trading market');
    if (next.market === 'closed') throw new Error('trading is closed for the next block. Check status after settlement.');
    if (next.market === 'spot') {
      if (market !== 'spot') throw new Error('the next block trades on spot. Remove --market and --proposal, then check your minimum output.');
    } else if (next.market === 'conditional') {
      if (market === 'spot' || proposal !== next.proposal) {
        throw new Error(`trading is conditional. Specify --market both|pass|fail and --proposal ${next.proposal}`);
      }
    } else throw new Error('unrecognized next-block trading market');
  }

  async function swap(side, input) {
    if (!['buy', 'sell'].includes(side) || !input || opt('min-out') === undefined || opt('expiry') === undefined) {
      throw new Error(`usage: ${cli} swap buy|sell AMOUNT --min-out AMOUNT --expiry HEIGHT [--market both|pass|fail --proposal ID]`);
    }
    const amount = parseAmount(input);
    const minOut = parseAmount(opt('min-out'));
    if (!amount || !minOut) throw new Error('the swap input and minimum output must be positive');
    const expiry = unsignedOption('expiry', 1, Number.MAX_SAFE_INTEGER);
    const market = opt('market', 'spot');
    if (!['spot', 'both', 'pass', 'fail'].includes(market)) throw new Error('use --market spot, both, pass or fail');
    if ((market === 'spot') !== (opt('proposal') === undefined)) throw new Error('only a conditional swap requires --proposal ID');
    const fields = { type: 'swap', side, market, amount, minOut, expiry };
    const status = await api('/status');
    checkSwapMarket(status, { ...fields, proposal: Number(opt('proposal')) });
    if (market !== 'spot') {
      const p = await proposalIn(opt('proposal'), 'open');
      Object.assign(fields, { proposal: p.id, key: p.key });
    }
    const id = await submit(fields, status);
    const [unitIn, unitOut] = side === 'buy' ? ['EH', 'stash'] : ['stash', 'EH'];
    say(`${market} ${side}: ${fmt(amount)} ${unitIn} for at least ${fmt(minOut)} ${unitOut}, expiry block ${expiry}`);
    say(`transaction ${id} (waiting for the next block)`);
  }

  function printClaims(order) {
    for (const branch of ['pass', 'fail']) {
      const hashes = fmt(order[branch + 'Hashes']);
      const stash = fmt(order[branch + 'Stash']);
      say(`  extra available to trade on ${branch}: ${hashes} EH, ${stash} stash`);
    }
  }

  const commands = {
    buy: () => swap('buy', rest[0]),
    sell: () => swap('sell', rest[0]),
    swap: () => swap(rest[0], rest[1]),

    async node() {
      const { startNode } = await import('./node.js');
      const { leadSeconds, windowSeconds } = await import('./consensus.js');
      const folder = profileFolder(params);
      const dataDir = path.resolve(opt('data', path.join('data', folder)));
      if ([NETWORK_DIR, 'curve-main-v040', 'launch-981486', CURVE_DIR, LAUNCH_DIR].some(other =>
        folder !== other && path.relative(path.resolve('data', other), dataDir) === '')) throw new Error('choose a separate curve data directory');
      const stamp = () => new Date().toISOString().slice(11, 19);
      const peers = opts('peer').map(String);
      const seeds = opts('seed').map(String);
      if (opt('no-peers') && (peers.length || seeds.length)) throw new Error('choose --no-peers or supply --peer and --seed options');
      if (!peers.length && !seeds.length && !opt('no-peers')) peers.push(...defaultPeers(params));
      const noStratum = opt('no-stratum', false);
      const startDifficulty = opt('start-difficulty') === undefined ? undefined : Number(opt('start-difficulty'));
      // Checked here: a share difficulty that is no number would only show once a miner connects, and then it gets no work.
      if (startDifficulty !== undefined && !(startDifficulty > 0 && Number.isFinite(startDifficulty))) {
        throw new Error('--start-difficulty takes a number greater than zero');
      }
      const node = await startNode({
        params,
        dataDir,
        apiHost: opt('api-host', '127.0.0.1'),
        apiPort: Number(opt('api-port', params.apiPort)),
        stratumHost: opt('stratum-host', '127.0.0.1'),
        stratumPort: Number(opt('stratum-port', params.stratumPort)),
        noStratum,
        fullIndex: !!opt('full-index'),
        publicStratum: noStratum || !params.publicCurve ? undefined : process.env.HASHSTASH_PUBLIC_STRATUM,
        p2pHost: opt('p2p-host', '127.0.0.1'),
        p2pPort: Number(opt('p2p-port', params.p2pPort)),
        peers, seeds,
        startDifficulty,
        log: (line) => say(`${stamp()} ${line}`),
      });
      const { chain } = node;
      say(params.publicCurve ? 'hashstash public curve node'
        : params.launch ? 'hashstash launch rehearsal (test balances only)'
        : 'hashstash curve node (local test balances only)');
      say(`  chain      ${displayHash(chain.chainId)}`);
      if (seeds.length) say(`  seeds      ${seeds.join(', ')}`);
      if (params.publicCurve && !peers.length && !seeds.length) say('  peers      no outbound peers configured. Use --peer or --seed to join other nodes.');
      say(`  data       ${dataDir}`);
      say(`  height     ${chain.tip.height}`);
      say(`  API        http://${node.api.host}:${node.api.port}`);
      say(noStratum ? '  Stratum    disabled' : `  Stratum    stratum+tcp://${node.stratum.host}:${node.stratum.port}   username = your ${params.hrp}1... address`);
      say(`  nodes      listening on ${node.p2p.host}:${node.p2p.port}${peers.length ? `, connecting to ${peers.join(', ')}` : ''}`);
      say(`  reward     ${fmt(chain.next.reward)} EH to the miner of the next block`);
      say(`  governance one proposal at a time: ${span(leadSeconds(chain.state, params))} in the lead, then up to ${span(windowSeconds(chain.state, params))} of trading`);
      say(`  storage    ${chain.state.curve?.storage ?? params.curveStorage} hashes per new account byte, paid once to the buyback`);
      say(noStratum ? 'Node running. Stop with Ctrl+C.' : 'Waiting for miners. Stop with Ctrl+C.');
      chain.on('block', (b) => {
        const notes = [];
        if (b.txCount) notes.push(`${b.txCount} tx`);
        const active = chain.state.active;
        if (b.deleted) notes.push(`${b.deleted} empty account(s) removed`);
        if (active?.takenUp === b.height) {
          notes.push('proposal ' + active.id + ' opened Pass and Fail curve trading');
        }
        const dropped = b.resolved.filter((p) => p.status === 'dropped').length;
        if (dropped) notes.push(`${dropped} other proposal(s) refunded`);
        for (const p of b.resolved) {
          if (p.status === 'dropped') continue;
          notes.push(`proposal ${p.id} ${p.status}`);
          if (p.status === 'approved') for (const [name, value] of Object.entries(p.policy)) notes.push(policyText(name, value));
        }
        if (notes.length) say(`${stamp()} block ${b.height}: ${notes.join(', ')}`);
      });
      chain.on('reorg', (r) => {
        say(`${stamp()} switched to a branch with more work at block ${r.fork + 1}: ${r.dropped} block(s) dropped, ${r.added} taken in`);
      });
      const stop = async () => {
        console.log('\nstopping');
        await node.close();
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
      return new Promise(() => {}); // run until stopped
    },

    async mine() {
      if (params.launch) await api('/status');
      const { StratumMiner } = await import('./miner.js');
      const address = opt('address') ?? myAddress();
      decodeAddress(params.hrp, address);
      const host = opt('host', '127.0.0.1');
      const port = Number(opt('port', opt('stratum-port', params.stratumPort)));
      const miner = new StratumMiner({ host, port, address, worker: opt('worker', ''), versionRolling: Boolean(opt('version-rolling')) });
      miner.on('share', (s) => {
        if (s.accepted) say(`share accepted  ${Buffer.from(s.hash).reverse().toString('hex').slice(0, 24)}...`);
        else say(`share rejected  ${s.error?.[1] ?? ''}`);
      });
      miner.on('hashrate', (rate) => say(`hashrate ${human(BigInt(Math.round(rate)))}H/s, ${miner.accepted} accepted, ${miner.rejected} rejected`));
      miner.on('close', () => {
        say('connection closed');
        process.exit(1);
      });
      try {
        await miner.connect();
      } catch (e) {
        throw new Error(`cannot mine at ${host}:${port}: ${e.message}`);
      }
      say(`mining to ${address} at stratum+tcp://${host}:${port}. Stop with Ctrl+C.`);
      process.on('SIGINT', () => {
        miner.removeAllListeners('close');
        miner.stop();
        process.exit(0);
      });
      return new Promise(() => {});
    },

    async wallet() {
      if (rest[0] !== 'new') throw new Error('usage: wallet new');
      const key = keyFromSeed(generateSeed());
      const address = encodeAddress(params.hrp, key.id);
      try {
        // "wx": a new file or nothing. A wallet that is already there is never written
        // over, also not one that appears between looking and writing.
        fs.writeFileSync(walletFile, `${JSON.stringify({ seed: toHex(key.seed), publicKey: toHex(key.publicKey), address }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      } catch (e) {
        if (e.code === 'EEXIST') throw new Error(`${walletFile} already exists; refusing to overwrite it`);
        throw e;
      }
      say(`wallet created: ${walletFile}`);
      say(`address: ${address}`);
      say('The file holds your private key in plain text. Keep it safe and back it up.');
      // Elsewhere the file is created readable by its owner alone. Windows has no such setting on a file.
      if (process.platform === 'win32') say('On Windows it is as private as its folder: whoever can open the folder can read the key.');
    },

    async address() {
      say(myAddress());
    },

    async balance() {
      const address = rest[0] ?? myAddress();
      decodeAddress(params.hrp, address); // a typed word that is no address of this chain stops here and is not sent to the node
      const a = await api(`/account/${address}`);
      say(`address  ${a.address}`);
      say(`hashes   ${fmt(a.hashes)} EH`);
      say(`stash    ${fmt(a.stash)} stash`);
      if (a.memo) say(`memo     ${shownMemo(a.memo, a.memoBytes)}`);
      if (a.exists && a.size) say(`size     ${num(a.size)} bytes`);
      if (a.pending.hashes !== a.hashes || a.pending.stash !== a.stash) {
        say(`pending  ${fmt(a.pending.hashes)} EH and ${fmt(a.pending.stash)} stash after waiting transactions`);
      }
      for (const b of a.backing) say(`backing proposal ${b.proposal}: ${fmt(b.hashes)} EH`);
      for (const lock of a.locked) {
        say(`proposal ${lock.proposal}:`);
        printClaims(lock);
      }
    },

    async proof() {
      const address = rest[0] ?? myAddress();
      decodeAddress(params.hrp, address);
      const proof = await api(`/proof/${address}`);
      const checked = verifyBalanceProof(proof, params, address);
      say(`address  ${address}`);
      // The node picks the block. Its date is said, so that an old one does not pass for now.
      say(`as of    block ${checked.asOfBlock}, dated ${new Date(checked.time * 1000).toISOString().replace('T', ' ').slice(0, 19)} UTC`);
      say(`hashes   ${fmt(checked.hashes)} EH`);
      say(`stash    ${fmt(checked.stash)} stash`);
      if (checked.order) printClaims(checked.order);
      if (checked.memo) say(`memo     ${shownMemo(checked.memo)}`);
      if (checked.exists && checked.size) say(`size     ${num(checked.size)} bytes`);
      if (!checked.exists) say('the proof shows this account holds nothing');
      say(`checked here: block ${checked.committedInBlock} (${checked.blockHash}) commits to these balances, and its header carries proof of work`);
      say(`              of difficulty ${checked.difficulty}: about ${fmt(checked.work)} EH of work, which is what making this answer up would take`);
      say('not checked:  that this block is on the chain with the most work. The node picked the block: compare its hash with a second source.');
    },

    async send() {
      const [to, amount] = rest;
      if (!to || !amount) throw new Error('usage: send ADDR AMOUNT [--expiry HEIGHT]');
      const asset = opt('asset', 'hashes');
      if (asset === 'stash') {
        throw new Error('stash cannot be sent. Use buy or sell to trade it on the curve.');
      }
      if (asset !== 'hashes') throw new Error('only --asset hashes is supported');
      const value = parseAmount(amount);
      if (!value) throw new Error('amount must be positive');
      const transfer = { type: 'transfer', to: accountOf(to), amount: value };
      if (opt('expiry') !== undefined) transfer.expiry = unsignedOption('expiry', 1, Number.MAX_SAFE_INTEGER);
      const id = await submit(transfer);
      say(`sent ${fmt(value)} EH to ${to}` + (transfer.expiry ? `, valid through block ${transfer.expiry}` : ''));
      say(`transaction ${id} (waiting for the next block)`);
    },

    async buyback() {
      const [amount] = rest;
      if (!amount) throw new Error('usage: buyback AMOUNT [--memo HEX | --memo-text WORDS]');
      const memo = memoOption();
      const id = await submit({ type: 'buyback', amount: parseAmount(amount), memo });
      say(`paid ${fmt(parseAmount(amount))} EH into the buyback${memo ? `, with memo ${shownMemo(memo)}` : ''}`);
      say(`transaction ${id} (waiting for the next block)`);
    },

    async setmemo() {
      const clear = opt('clear', false);
      const memo = memoOption();
      if (clear !== (memo === null)) throw new Error('usage: setmemo --memo-text WORDS | --memo HEX | --memo-file FILE | --clear');
      const status = await api('/status');
      const id = await submit({ type: 'setmemo', memo }, status);
      say(clear ? 'clearing your public account memo' : `setting your public account memo to ${shownMemo(memo)}`);
      say(`transaction ${id} (waiting for the next block)`);
    },

    async propose() {
      const raise = opt('raise') === undefined ? undefined : parseAmount(opt('raise'));
      const payments = opts('pay').map((entry) => {
        const cut = String(entry).lastIndexOf(':');
        if (cut < 0) throw new Error('--pay takes ADDRESS:AMOUNT');
        return { to: accountOf(entry.slice(0, cut)), amount: parseAmount(entry.slice(cut + 1)) };
      });
      const burn = parseAmount(opt('burn', '0'));
      const total = payments.reduce((sum, p) => sum + p.amount, burn);
      // An optional --raise checks the total against the signed instruction.
      if (raise !== undefined && total !== raise) {
        throw new Error(`the instruction must account for the whole raise: --pay and --burn add up to ${fmt(total)} EH, the raise is ${fmt(raise)} EH`);
      }
      const policy = curvePolicy();
      if (!total && !Object.keys(policy).length) throw new Error('a proposal needs a payment, burn or rule change');
      const status = await api('/status');
      if (opt('backing') === undefined) {
        throw new Error(`say what you back it with: --backing N (at least ${fmt(status.minimums.backing)} EH right now). The best-backed proposal is the one taken under consideration.`);
      }
      const backing = parseAmount(opt('backing'));
      const memo = memoOption();
      const id = await submit({ type: 'propose', burn, payments, backing, memo, policy }, status);
      say(`curve proposal entered: ${fmt(total)} EH from the reserve if approved, backed with ${fmt(backing)} EH`);
      for (const [name, value] of Object.entries(policy)) say('  ' + policyText(name, value));
      say(`transaction ${id}. It gets its number in the next block: ${cli} proposals`);
    },

    async back() {
      const [idText] = rest;
      if (!/^\d+$/.test(idText ?? '') || opt('hashes') === undefined) throw new Error('usage: back ID --hashes N');
      const p = await proposalIn(idText, 'competing');
      const amount = parseAmount(opt('hashes'));
      const id = await submit({ type: 'back', proposal: p.id, key: p.key, amount });
      say(`backed proposal ${idText} with ${fmt(amount)} EH more`);
      say(`transaction ${id}`);
    },

    async proposals() {
      const [open, competing, status] = await Promise.all([api('/proposals?status=open'), api('/proposals?status=competing&limit=200'), api('/status')]);
      if (open.length === 0) say('nothing is under consideration');
      for (const p of open) printProposal(p);
      const g = status.governance;
      if (open.length > 0) say(`new proposals are taken once proposal ${open[0].id} is decided`);
      else if (competing.length === 0) say('no proposals are competing');
      else {
        say(`competing for consideration (the leader is taken up after leading for ${span(g.leadSeconds)}):`);
        for (const p of competing) printProposal(p);
        // Ask for the remaining pages only up to the count from the first status.
        for (let offset = competing.length; offset < g.competing; ) {
          const page = await api(`/proposals?status=competing&limit=200&offset=${offset}`);
          if (!page.length) break;
          for (const p of page) printProposal(p);
          offset += page.length;
        }
      }
      if (opt('all')) {
        const past = await api('/proposals?status=closed&limit=50');
        if (past.length) say('past proposals:');
        for (const p of past) printProposal(p);
      }
    },

    async proposal() {
      if (!/^\d+$/.test(rest[0] ?? '')) throw new Error('usage: proposal ID');
      const p = await api(`/proposal/${rest[0]}`);
      printProposal(p);
      for (const b of p.backers ?? []) say(`    backer ${b.address}  ${fmt(b.amount)} EH`);
    },

    async status() {
      const s = await api('/status');
      const g = s.governance;
      if (params.launch) say('network     launch rehearsal, test balances only');
      say(`chain       ${s.chainId}`);
      say(`height      ${s.height}`);
      say(`tip         ${s.tip}`);
      say(`next block  difficulty ${s.nextBlock.difficulty}, reward ${fmt(s.nextBlock.reward)} EH`);
      say(`blocks      one every ${s.nextBlock.blockTime} seconds is the aim; each may have up to ${num(s.nextBlock.maxBytes)} bytes`);
      say(`hashes      ${fmt(s.hashes.circulating)} EH circulating (${fmt(s.hashes.minted)} EH mined, ${fmt(s.hashes.burned)} EH burned)`);
      const c = s.curve;
      const reverse = c?.reverseHalfLife ?? params.curveReverseHalfLife;
      say(`buyback     ${fmt(s.buyback)} EH in the pool, half-life ${span(c?.halfLife ?? params.curveHalfLife)}`);
      say(reverse ? `reverse     reserve burn half-life ${span(reverse)}` : 'reverse     off');
      if (!c || (c.spot && !BigInt(c.spot.supply))) say('            Both flows pause while stash supply is zero.');
      if (!c) say('curve       waiting for the first block');
      else {
        say(`committed   reserve ratio ${c.ratio} ppm, target ${c.target} ppm, ${span(c.adjustment)} per doubling or halving`);
        say(`premium     ${c.premium} ppm at 90% reserve ratio, ${ppm(c.effectivePremium)} effective now`);
        say(`rules       ${policyText('fee', c.fee)}, ${policyText('backing', c.backing)}`);
        if (c.round) printRound(c.round, c.ratio);
        else printBook('spot', c.spot, c.ratio);
        const next = s.nextBlock.curve;
        say(`next prices block ${s.height + 1} before other trades`);
        if (next.market === 'closed') say('  trading closed until settlement');
        else {
          say(`  reserve ratio ${next.ratio} ppm, effective premium ${ppm(next.effectivePremium)}`);
          if (next.round) printRound(next.round, next.ratio);
          else {
            if (c.round) say(`  proposal ${g.underConsideration} closes in this block. Use spot.`);
            printBook('spot', next.spot, next.ratio);
          }
        }
      }
      say(`governance  ${g.underConsideration === null ? 'nothing under consideration' : `proposal ${g.underConsideration} under consideration`}, ${g.competing} competing (limit ${g.maxCandidates})`);
      if (g.leader) say(`            proposal ${g.leader.proposal} leads with ${fmt(g.leader.backing)} EH since block ${g.leader.since}, for ${span(g.leader.ledFor)}`);
      say(`            lead period ${span(g.leadSeconds)}, decision window ${span(g.windowSeconds)}`);
      say(`            both are counted while blocks come: a stop of any length counts as ${span(g.longestGap)}`);
      say(`mempool     ${s.mempool} waiting`);
      say(`nodes       ${s.peers} connected${s.sync.behind ? `; catching up: at block ${s.sync.blocks}, headers up to ${s.sync.headers}` : ''}`);
      say(`minimums    fee ${fmt(s.minimums.feePerByte)} EH for each byte of a transaction, backing ${fmt(s.minimums.backing)} EH for a new proposal`);
      const weights = [BigInt(s.feeSplit.miners), BigInt(s.feeSplit.buyback)];
      const percent = (weight) => `${Number((weight * 1000n) / (weights[0] + weights[1])) / 10}%`;
      say(`fee split   miners ${weights[0]} : ${weights[1]} buyback (${percent(weights[0])} / ${percent(weights[1])} of every network fee)`);
      say(`storage     ${s.curve?.storage ?? params.curveStorage} hashes per new account byte, paid once to the buyback`);
      if (s.mining) say(`mining      ${s.mining.miners} miner(s), about ${human(BigInt(Math.round(s.mining.hashrate)))}H/s, Stratum port ${s.mining.stratumPort}`);
      else if (params.publicCurve) say('mining      Stratum disabled');
      if (s.mining?.publicStratum) say(`advertised  stratum+tcp://${s.mining.publicStratum}`);
    },

    async block() {
      if (rest[0] !== undefined && rest[0] !== 'latest' && !/^\d{1,15}$/.test(rest[0])) throw new Error('usage: block [NUMBER|latest]');
      const b = await api(`/block/${rest[0] ?? 'latest'}`);
      say(`block ${b.height}  ${b.hash}`);
      say(`  time        ${new Date(b.time * 1000).toISOString()}`);
      say(`  difficulty  ${b.difficulty} (bits ${b.bits})`);
      say(`  miner       ${b.miner ?? '-'}`);
      say(`  reward      ${fmt(b.reward)} EH, plus ${fmt(b.fees)} EH as the miner's part of the fees`);
      if (b.stateRoot) say(`  state root  ${b.stateRoot}`);
      for (const tx of b.txs) {
        let detail = tx.type === 'buyback' ? `: ${fmt(tx.amount)} EH into the buyback` : '';
        if (tx.type === 'transfer') {
          detail = `: ${fmt(tx.amount)} EH to ${tx.to}`;
          if (tx.expiry !== undefined) detail += `, valid through block ${tx.expiry}`;
        }
        if (tx.type === 'propose') detail = `: ${fmt(tx.raise)} EH requested from reserve`;
        if (tx.type === 'swap') {
          const [input, output] = tx.side === 'buy' ? ['EH', 'stash'] : ['stash', 'EH'];
          detail = `: ${tx.market} ${tx.side} ${fmt(tx.amount)} ${input}, minimum ${fmt(tx.minOut)} ${output}, expiry ${tx.expiry}`;
          if (tx.proposal) detail += `, proposal ${tx.proposal}`;
        }
        detail += `, fee ${fmt(tx.fee)} EH`;
        if (tx.storageFee) detail += `, storage ${fmt(tx.storageFee)} EH`;
        if (tx.memo) detail += `, memo ${shownMemo(tx.memo, tx.memoBytes)}`;
        else if (tx.type === 'setmemo') detail += ', account memo cleared';
        say(`  tx ${tx.id.slice(0, 16)}... ${tx.type} from ${tx.from}${detail}`);
      }
    },

    async peers() {
      const list = await api('/peers');
      if (list.length === 0) say('no nodes connected');
      for (const p of list) say(`${p.address}  ${p.direction}  at block ${p.height}`);
    },

    async miners() {
      const list = await api('/miners');
      if (list.length === 0) say('no miners connected');
      for (const m of list) {
        say(`${m.address}${m.worker ? `.${m.worker}` : ''}  ${human(BigInt(Math.round(m.hashrate)))}H/s  shares ${m.shares}  blocks ${m.blocks}  difficulty ${m.difficulty}  ${m.agent}`);
      }
    },
  };

  function ppm(value) {
    return Number(value.toPrecision(9)) + ' ppm';
  }

  function printBook(name, book, ratio) {
    const marginal = ratio && BigInt(book.supply)
      ? ', ' + perStash(book.reserve, book.supply, ratio)
      : '';
    say(`  ${name}  reserve ${fmt(book.reserve)} EH, ${fmt(book.supply)} stash${marginal}`);
  }

  function printRound(round, ratio) {
    printBook('pass', round.pass, ratio);
    printBook('fail', round.fail, ratio);
    say(`  Pass cleared the required premium for ${round.ahead} s of ${round.duration} s, ${fmt(round.escrow)} EH escrowed`);
  }

  function printProposal(p) {
    const pays = p.instruction.pay.map((x) => `pay ${fmt(x.amount)} EH to ${x.to}`);
    if (p.instruction.paymentCount) pays.push(`${p.instruction.paymentCount} payments (see proposal ${p.id})`);
    if (BigInt(p.instruction.burn) > 0n) pays.push(`burn ${fmt(p.instruction.burn)} EH`);
    const label = { competing: 'competing', dropped: 'dropped (backing returned)', open: 'under consideration' }[p.status] ?? p.status;
    say(`proposal ${p.id}: ${label}`);
    for (const [name, value] of Object.entries(p.policy)) pays.push(policyText(name, value));
    if (BigInt(p.raise)) say(`  requested ${fmt(p.raise)} EH from reserve`);
    say(`  instruction: ${pays.join('; ')}`);
    if (p.memo) say(`  memo ${shownMemo(p.memo, p.memoBytes)}`);
    if (p.status === 'competing' || p.status === 'dropped') {
      say(`  backed with ${fmt(p.backing)} EH${p.leading ? `, leading since block ${p.leadingSince}, for ${span(p.ledFor)}` : ''}`);
      return;
    }
    printRound(p.curve, p.ratio);
    if (p.status === 'open') {
      say(`  premium ${p.curve.premium} ppm at 90% reserve ratio, ${ppm(p.effectivePremium)} effective now`);
      if (p.nextMarket === 'spot') say('  settles in the next block. Use spot.');
      else if (p.nextMarket === 'closed') say('  trading closed until settlement');
      else say(`  ${p.leader} leads now, ${span(p.remaining)} remaining`);
    } else {
      say(`  resolved at block ${p.resolved}, ${p.result.outcome} settled`);
      if (BigInt(p.raise)) say(`  paid ${fmt(p.result.paidByInstruction)} EH, burned ${fmt(p.result.burnedByInstruction)} EH by instruction`);
    }
  }

  return commands[command]();
}

/**
 * Runs one command. `argv` is what was typed after the program's name, and `params` are
 * the optional parameters injected by the test runner.
 */
export async function runCli(argv, params) {
  try {
    args = parseArgs(argv);
    for (const flag of ['curve', 'launch', 'no-peers', 'no-stratum', 'full-index']) {
      if (args.flags.has(flag) && opt(flag) !== true) throw new Error(`--${flag} does not take a value`);
    }
    if (opt('curve') && opt('launch')) throw new Error('choose either --curve or --launch');
    const profile = params ?? (opt('launch') ? getLaunchParams() : opt('curve') ? getCurveParams() : getPublicParams());
    if (opt('curve') && (!profile.curve || profile.launch || profile.publicCurve)) throw new Error('cannot use --curve with another network');
    if (opt('launch') && !profile.launch) throw new Error('cannot use --launch with another network');
    await main(profile);
  } catch (e) {
    console.error(plain(`error: ${e.message}`));
    process.exit(1);
  }
}
