// Read-only HTTP JSON API plus one write endpoint (POST /tx) for signed transactions.
// Amounts are JSON strings because they do not fit in a JavaScript number.
//
//   GET  /status              chain, supply, rent, the buyback, governance and mining overview
//   GET  /mining/<address>    local share activity and active-chain block payouts to this address
//   GET  /account/<address>   balances, rent, next nonce, amounts backing or locked in proposals
//   GET  /activity/<address>  recent transactions signed by or transferred to this address  ?limit=20
//   GET  /tx/<id>             pending, confirmed or unknown within the reported recent window
//   GET  /block/<n|latest>    one block (also accepts a block hash), with its transactions and their memos whole
//   GET  /blocks              summaries of recent blocks, newest first  ?limit=20  ?before=<height>
//   GET  /proposals           proposals, newest first
//                             ?status=competing|open|closed|all (default all)  ?limit=50  ?before=<number>
//                             competing only: ?offset=0 in backing order
//   GET  /proposal/<number>   one proposal with its backers and order books, and its memo whole
//   GET  /proposal/<number>/transaction   original signed proposal needed to review an order offline
//   GET  /proof/<address>     the account's balances (or absence) with a proof against the tip block
//   GET  /headers             up to 2,000 raw headers, in order, ?from=1&limit=2000
//   GET  /stateproof          selected state leaves against the same tip, e.g. ?keys=g,p,c1
//   GET  /pending/<address>   signed outgoing transactions in queue order
//   GET  /inclusion/<id>      signed transaction and path to a recent block header
//   GET  /inclusions          receipts for up to 20 confirmed transactions, ?ids=<id>,...
//   GET  /mempool             transactions waiting for a block
//
// A memo can be as long as a block has room for. /proposals, /mempool, /activity and
// /tx give the first 256 bytes of one that is longer. memoBytes says how long it is.
//   GET  /miners              connected Stratum miners
//   GET  /peers               connected nodes
//   POST /tx  {"hex": "..."}  submit a signed transaction
//
// Every route also answers under /api (GET /api/status and so on). Any other path is a
// file of the website in the web folder, which is how the node serves its own site.
import http from 'node:http';
import { constants as bufferLimits } from 'node:buffer';
import { isIPv4 } from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toJson, toHex, fromHex, sha256d } from './util.js';
import { difficulty, displayHash } from './pow.js';
import { curveHost } from './params.js';
import { encodeAddress, decodeAddress } from './keys.js';
import { standing, priceQuote, compareCandidates, candidateLimit, stashPerDay, stashPerSecond, leadPeriod, stabilityWindow, leadSeconds, windowSeconds, feeSplit, MAX_GAP_BLOCK_TIMES, TxError } from './consensus.js';
import { parseBlock } from './block.js';
import { parseCoinbase } from './coinbase.js';
import { transactionPaths } from './merkle.js';
import { decodeTx } from './tx.js';
import { accountSize, keyPath, leafOf, smtProve } from './statetree.js';
import { RecentTransactions } from './activity.js';
import { curveLeader, decide } from './curve-market.js';
import { effectivePremium } from '../web/lib/curve.js';

// A transaction is posted as hex inside a little JSON: twice its bytes, and a bit. One can be as long as a block has room for.
const bodyLimit = (chain) => 2 * chain.blockBytes() + 1024;
// Drain small oversize requests without keeping them, so the sender sees the
// size error. Never wait for an arbitrary block length or exceed JSON capacity.
const DRAIN_BYTES = 4 * 1024 * 1024;
const MAX_LIST = 200; // most proposals returned by one request
const MAX_SCAN = 20_000; // most proposal numbers examined by one request
const MAX_DETAIL = 1000; // most backers or orders listed for one proposal
const MEMO_IN_LIST = 256; // bytes of a memo given where many proposals or transactions are listed at once
const MAX_BLOCKS = 100; // most block summaries returned by one request
const MAX_HEADERS = 2000; // as for one headers message over the peer network
const MAX_LEAVES = 50; // page larger requests by leaf name
const MAX_RECEIPTS = 20; // one activity page, also fits a conventional HTTP request line
const MAX_KEPT = 16 * 1024 * 1024; // characters of ready-made answers kept
const MAX_ACTIVITY = 100;
const TAKES_ARGUMENT = new Set(['account', 'activity', 'mining', 'tx', 'block', 'proposal', 'proof', 'pending', 'inclusion']);

// Exactly the public spellings of leafName in statetree.js. All IDs use their
// canonical form so two different names cannot address the same proof slot.
function validLeaf(name) {
  if (/^(?:g|p|[ao][0-9a-f]{40})$/.test(name)) return true;
  const id = /^c([1-9]\d{0,9})$/.exec(name) ?? /^b([1-9]\d{0,9}):[0-9a-f]{40}$/.exec(name);
  return id !== null && Number(id[1]) <= 0xffffffff;
}

function pathView({ siblings, terminal }) {
  return {
    siblings: siblings.map(toHex),
    terminal: terminal ? { path: toHex(terminal.path), valueHash: toHex(terminal.valueHash) } : null,
  };
}

function commitmentView({ block, header, coinbase, coinbaseBranch }) {
  return { block, header: toHex(header), coinbase: toHex(coinbase), coinbaseBranch: coinbaseBranch.map(toHex) };
}

/** A number in a query: digits, or left out. Anything else is refused, not guessed at. */
function numberIn(query, name) {
  const text = query.get(name);
  if (text === null) return null;
  if (!/^\d{1,15}$/.test(text)) throw new HttpError(400, `${name} must be a whole number`);
  return Number(text);
}

/** A memo as an answer gives it: its hex, cut to its start in a list if it is long, and how many bytes it has in all. */
function memoView(memo, whole) {
  if (!memo) return { memo: null, memoBytes: 0 };
  const memoBytes = memo.length / 2;
  // Copy a preview so an indexed transaction cannot retain the rest of a large memo.
  const preview = whole || memoBytes <= MEMO_IN_LIST ? memo : Buffer.from(memo.slice(0, 2 * MEMO_IN_LIST), 'hex').toString('hex');
  return { memo: preview, memoBytes };
}

function lockedIn(state, id) {
  const p = state.active;
  const lock = p?.locks.get(id);
  if (!lock) return [];
  // Curve balances are additional credits spendable on their respective
  // branches. They already include the refund on the opposite branch.
  if (p.policy) return [{ proposal: p.id, ...lock }];
  return [{
    proposal: p.id,
    ...lock,
    bids: { mint: p.bids.mint.get(id) ?? 0n, nonmint: p.bids.nonmint.get(id) ?? 0n },
    offers: { mint: p.offers.mint.get(id) ?? 0n, nonmint: p.offers.nonmint.get(id) ?? 0n },
  }];
}

function curveView(curve) {
  if (!curve) return null;
  // Outside the decision expose Spot. During it the stored spot book is
  // stale. In the closing block the surviving book already accepts swaps,
  // though the old round is retained internally for end-of-block settlement.
  const { spot, settling, ...view } = curve;
  if (settling) view.round = null;
  if (!view.round) view.spot = spot;
  view.effectivePremium = effectivePremium(curve.premium, curve.ratio); // display only, in ppm
  return view;
}

/**
 * An answer that is already written out. A block never changes, and the waiting
 * transactions change only when one comes or goes, so their JSON is made once and kept:
 * with thousands of transactions it takes the node's one thread tens of milliseconds to
 * make, and anyone can ask for it again and again.
 */
class Ready {
  constructor(text) {
    this.text = text;
  }
}

const PUBLIC = new Set(['status', 'blocks', 'proposals', 'mempool', 'headers', 'stateproof', 'inclusions', ...TAKES_ARGUMENT]);
const ROUTES = new Set([...PUBLIC, 'miners', 'peers']);
const WEB_DIR = fileURLToPath(new URL('../web', import.meta.url));
const WEB_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.vtt': 'text/vtt; charset=utf-8',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};
// The wallet reads public data from other nodes but loads its code only from this site.
const WEB_POLICY = "default-src 'self'; connect-src 'self' https: http://localhost:* http://127.0.0.1:*; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function loopback(address) {
  if (address === '::1') return true;
  const ip = address?.replace(/^::ffff:/, '');
  return isIPv4(ip) && ip.startsWith('127.');
}

export class ApiServer {
  /** `webDir` is the folder of the website to serve next to the API; null serves the API alone. */
  constructor({ chain, stratum = null, publicStratum, desktop, p2p = null, host = '127.0.0.1', port = 0, webDir = WEB_DIR }) {
    if (desktop && host !== '127.0.0.1') throw new Error('desktop controls require a loopback listener');
    if (chain.params.curve && !chain.params.publicCurve && !curveHost(chain.params, host)) throw new Error(chain.params.launch
      ? 'the launch rehearsal API requires a loopback or private listener' : 'the local curve API requires a loopback listener');
    this.desktop = desktop;
    if (desktop) {
      const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
      const versionPattern = chain.params.launch ? /^\d+\.\d+\.\d+(?:-rehearsal)?$/ : /^\d+\.\d+\.\d+$/;
      if (!versionPattern.test(version)) throw new Error('invalid desktop version');
      this.desktopVersion = version;
    }
    this.chain = chain;
    this.stratum = stratum;
    this.publicStratum = publicStratum;
    this.p2p = p2p;
    this.host = host;
    this.port = port;
    this.webDir = webDir && (chain.params.launch || fs.existsSync(path.join(webDir, 'index.html'))) ? path.resolve(webDir) : null;
    this.kept = new Map(); // block hash -> its answer, oldest first
    this.keptSize = 0;
    this.waiting = null; // the answer for the waiting transactions, and what it was made from
    this.outgoing = new WeakMap(); // queue -> outgoing transactions by sender
    this.paths = new WeakMap(); // cached only while the activity index keeps the block
    this.recent = new RecentTransactions(chain, (tx) => this.txView(tx, false));
    this.orderTerms = new Map(); // signed proposals by transaction ID, even across forks
    this.termsSize = 0;
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch(() => res.destroy());
    });
  }

  listen() {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  close() {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
      this.server.closeAllConnections?.();
    });
  }

  async handle(req, res) {
    let status = 200;
    let text;
    try {
      let url;
      try {
        url = new URL(req.url, 'http://localhost');
      } catch {
        throw new HttpError(400, 'bad request path');
      }
      let parts = url.pathname.split('/').filter(Boolean);
      const underApi = parts[0] === 'api';
      if (underApi) parts = parts.slice(1);
      if (this.desktop && (this.chain.params.launch || this.chain.params.publicCurve) && req.url === '/node') return await this.desktop(req, res);
      if (!underApi && this.webDir && !ROUTES.has(parts[0])) return await this.file(req, res, url.pathname);
      // One spelling per path. The parser above takes a backslash for a slash and drops
      // doubled slashes and dot segments. A proxy in front of this node may read those
      // differently, and a rule it has (the site keeps /api/miners and /api/peers on the
      // server) must not be got around by a spelling only this node understands.
      const spelled = req.url.split('?')[0];
      const canonical = `/${(underApi ? ['api', ...parts] : parts).join('/')}`;
      // The bare API ("/api", which answers with the status) may end in a slash.
      if (spelled !== canonical && !(parts.length === 0 && spelled === `${canonical}/`)) throw new HttpError(404, 'not found');
      if (this.desktop && underApi && parts[0] === 'desktop') return await this.desktop(req, res);
      // Public nodes also serve the standalone wallet (file: origin) and other
      // sites. No credentials, no cross-origin access to /miners or /peers.
      if (PUBLIC.has(parts[0] ?? 'status')) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Methods': parts.length === 1 && parts[0] === 'tx' ? 'POST' : 'GET',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Max-Age': '600',
          });
          return res.end();
        }
      }
      const answer = await this.route(req, parts, url.searchParams);
      text = answer instanceof Ready ? answer.text : toJson(answer, 2);
    } catch (e) {
      if (e instanceof HttpError) status = e.status;
      else if (e instanceof TxError) status = 400;
      else status = 500;
      if (status === 500) console.error(e);
      text = toJson({ error: status === 500 ? 'internal error' : e.message }, 2);
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
    res.end(text);
  }

  /** Sends one file of the website. Anything that is not a file inside the web folder is a 404. */
  async file(req, res, pathname) {
    const plain = (status, text) => {
      res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') return plain(405, 'method not allowed');
    let relative;
    try {
      relative = decodeURIComponent(pathname);
    } catch {
      return plain(400, 'bad request path');
    }
    if (relative.endsWith('/')) relative += 'index.html';
    if (this.chain.params.curve && !this.chain.params.publicCurve) {
      // Both wallets embed their own script hashes. Never fall back to a
      // different network if either of the staged artifacts is missing.
      const launch = this.chain.params.launch;
      const cold = relative === '/cold.html' || (!launch && relative === '/curve-cold.html');
      if (!cold && !['/index.html', '/light.html'].includes(relative) && (launch || relative !== '/curve.html')) return plain(404, 'not found');
      let html;
      if (launch) {
        try {
          html = await fs.promises.readFile(path.join(this.webDir, 'launch', cold ? 'cold.html' : 'light.html'));
        } catch {
          return plain(503, 'Launch rehearsal wallet missing. Install the matching light and cold wallets in web/launch/.');
        }
      } else {
        const { buildCurveWallets } = await import('../scripts/build-curve-wallets.js');
        this.curveWallets ??= buildCurveWallets(this.port, this.host);
        html = cold ? this.curveWallets.cold : this.curveWallets.light;
      }
      res.writeHead(200, {
        'content-type': WEB_TYPES['.html'], 'content-length': Buffer.byteLength(html),
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
      });
      return res.end(req.method === 'HEAD' ? undefined : html);
    }
    const file = path.join(this.webDir, relative);
    if (relative.includes(String.fromCharCode(0)) || !file.startsWith(this.webDir + path.sep)) return plain(404, 'not found');
    // Curve source templates are build inputs, never production pages.
    const resource = path.relative(this.webDir, file).split(path.sep).join('/').toLowerCase();
    if (resource.startsWith('curve/') || resource.startsWith('launch/') || ['curve.html', 'curve-cold.html'].includes(resource)) return plain(404, 'not found');
    const type = WEB_TYPES[path.extname(file).toLowerCase()];
    if (!type) return plain(404, 'not found');
    let size;
    try {
      const stat = await fs.promises.stat(file);
      if (!stat.isFile()) return plain(404, 'not found');
      size = stat.size;
    } catch {
      return plain(404, 'not found');
    }
    const page = type.startsWith('text/html');
    const headers = {
      'content-type': type,
      'content-length': size,
      // Pictures may be kept for a day. Pages, scripts and styles are asked for again each
      // time, so the parts of the site always match each other.
      'cache-control': type.startsWith('image/') ? 'public, max-age=86400' : 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    };
    // Each standalone wallet authenticates its own embedded script in a meta policy.
    const publicWallet = this.chain.params.publicCurve && ['index.html', 'light.html', 'cold.html'].includes(resource);
    if (publicWallet) {
      headers['x-frame-options'] = 'DENY';
      headers['cache-control'] = 'no-store';
      // The signed HTML supplies its script hash. Confine desktop requests to this node.
      if (this.desktop) headers['content-security-policy'] = "connect-src 'self'; frame-ancestors 'none'";
    } else if (page && !['cold.html', 'light.html'].includes(path.basename(file))) headers['content-security-policy'] = WEB_POLICY;
    if (this.desktop && !publicWallet && resource === 'index.html') {
      headers['content-security-policy'] = WEB_POLICY.replace(/connect-src [^;]+/, "connect-src 'self'");
      const html = await fs.promises.readFile(file, 'utf8');
      const bytes = Buffer.from(html
        .replace('<html lang="en">', '<html lang="en" data-desktop>')
        .replace('<span id="chain"></span>', `<span class="row"><span>Full node v${this.desktopVersion}</span>$&</span>`));
      res.writeHead(200, { ...headers, 'content-length': bytes.length, 'x-frame-options': 'DENY' });
      return res.end(req.method === 'HEAD' ? undefined : bytes);
    }
    // A browser may probe the first few bytes, then seek straight to a later scene.
    // Serve one range at a time. For multipart or unknown ranges send the full file.
    headers['accept-ranges'] = 'bytes';
    const range = req.method === 'GET' && !req.headers['if-range'] &&
      /^bytes=(\d*)-(\d*)$/i.exec(req.headers.range ?? '');
    let slice;
    if (range && (range[1] || range[2])) {
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
      if (start > end) {
        res.writeHead(416, { ...headers, 'content-range': 'bytes */' + size, 'content-length': 0 });
        return res.end();
      }
      slice = { start, end };
      headers['content-range'] = `bytes ${start}-${end}/${size}`;
      headers['content-length'] = end - start + 1;
    }
    res.writeHead(slice ? 206 : 200, headers);
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(file, slice);
    res.on('close', () => stream.destroy());
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  async route(req, parts, query) {
    if (req.method === 'POST' && parts.length === 1 && parts[0] === 'tx') return this.postTx(req);
    if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
    const [first = 'status', second] = parts;
    if (parts.length === 3 && first === 'proposal' && parts[2] === 'transaction') return this.proposalTransaction(second);
    if (parts.length > 2 || (second !== undefined && !TAKES_ARGUMENT.has(first))) throw new HttpError(404, 'not found');
    switch (first) {
      case 'status':
        return this.status();
      case 'account':
        return this.account(second);
      case 'activity': {
        const address = this.address(this.accountId(second));
        const limit = Math.min(Math.max(numberIn(query, 'limit') ?? 20, 1), MAX_ACTIVITY);
        return this.recent.activity(address, limit);
      }
      case 'tx':
      case 'inclusion': {
        if (!/^[0-9a-fA-F]{64}$/.test(second ?? '')) throw new HttpError(400, 'a transaction ID is 64 hexadecimal characters');
        const id = second.toLowerCase();
        return first === 'inclusion' ? this.inclusion(id) : this.recent.status(id);
      }
      case 'inclusions': {
        const ids = (query.get('ids') ?? '').split(',');
        if (query.getAll('ids').length !== 1 || ids.length > MAX_RECEIPTS || new Set(ids).size !== ids.length || !ids.every((id) => /^[0-9a-f]{64}$/.test(id))) {
          throw new HttpError(400, `ids must contain 1 to ${MAX_RECEIPTS} distinct lowercase transaction IDs`);
        }
        return { receipts: this.receipts(ids) };
      }
      case 'pending':
        return this.pending(this.accountId(second));
      case 'headers':
        return this.headers(query);
      case 'stateproof':
        return this.stateProof(query);
      case 'block':
        return this.block(second ?? 'latest');
      case 'blocks':
        return this.blocks(query);
      case 'proposals':
        return this.proposals(query);
      case 'proposal':
        return this.proposal(second);
      case 'proof':
        return this.proof(second);
      case 'mempool':
        return this.mempool();
      case 'mining': {
        const id = this.accountId(second);
        if (!this.stratum) throw new HttpError(503, 'mining data unavailable');
        return {
          address: this.address(id),
          ...this.stratum.miningStats(fromHex(id)),
          tip: displayHash(this.chain.tip.hash),
          ...this.chain.miningHistory(id),
        };
      }
      case 'miners':
        this.onlyHere(req);
        return this.stratum ? this.stratum.miners() : [];
      case 'peers':
        this.onlyHere(req);
        return this.p2p ? this.p2p.peers() : [];
      default:
        throw new HttpError(404, 'not found');
    }
  }

  /**
   * Only direct loopback requests on a loopback listener may see connection details.
   * A wildcard listener can also receive local requests. Check the actual bind address
   * as well as the caller. Keep the Host check and refuse forwarded requests. A proxy
   * that removes all forwarding headers must still deny these routes itself.
   */
  onlyHere(req) {
    const host = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
    const forwarded = Object.keys(req.headers).some((name) => name === 'forwarded' || name === 'via' || name === 'x-real-ip' || name.startsWith('x-forwarded-'));
    if (!loopback(this.server.address()?.address) || !loopback(req.socket.remoteAddress) || forwarded || !['localhost', '127.0.0.1'].includes(host)) {
      throw new HttpError(404, 'not found');
    }
  }

  /** The waiting transactions, written out once for as long as the list stays the same. */
  mempool() {
    const list = this.chain.mempool;
    const made = `${toHex(this.chain.tip.hash)} ${list.length} ${list[0]?.idHex} ${list.at(-1)?.idHex}`;
    if (this.waiting?.made !== made) this.waiting = { made, answer: new Ready(toJson(list.map((entry) => this.txView(entry.tx, false)), 2)) };
    return this.waiting.answer;
  }

  /** Only signed outgoing transactions count when a wallet checks its next nonce.
   * Index each arrival once. A block or reorganisation replaces the queue entirely. */
  pending(id) {
    const queue = this.chain.mempool;
    let index = this.outgoing.get(queue);
    if (!index) {
      index = { count: 0, bySender: new Map() };
      this.outgoing.set(queue, index);
    }
    while (index.count < queue.length) {
      const { tx, raw } = queue[index.count++];
      let row = index.bySender.get(tx.sender);
      if (!row) {
        row = { raws: [] };
        index.bySender.set(tx.sender, row);
      }
      row.raws.push(raw);
      row.answer = null;
    }
    const row = index.bySender.get(id);
    if (!row) return { transactions: [] };
    return row.answer ??= new Ready(toJson({ transactions: row.raws.map(toHex) }));
  }

  inclusion(id) {
    return this.receipts([id])[id];
  }

  /** Look up every receipt in the same activity window before reading any blocks.
   * Group by block so even interleaved IDs need only one tree per block. */
  receipts(ids) {
    const remaining = new Set(ids);
    const groups = new Map();
    for (const source of this.recent.sources()) {
      if (source.height === null) continue; // pending
      for (const id of remaining) {
        if (!source.byId.has(id)) continue;
        if (!groups.has(source)) groups.set(source, []);
        groups.get(source).push(id);
        remaining.delete(id);
      }
      if (!remaining.size) break;
    }
    if (remaining.size) throw new HttpError(404, 'no receipt for that transaction in the recent blocks');
    const out = {};
    for (const [source, matches] of groups) {
      const { height, blockHash } = source;
      let cache = this.paths.get(source);
      if (!cache) {
        const block = parseBlock(this.chain.rawBlock(height));
        const hashes = [sha256d(block.coinbase), ...block.txs.map((raw) => sha256d(raw))];
        const indices = new Map(hashes.map((hash, i) => [toHex(hash), i]));
        cache = { block, indices, path: transactionPaths(hashes) };
        if (block.size <= MAX_KEPT) this.paths.set(source, cache);
      }
      for (const id of matches) {
        const index = cache.indices.get(id);
        if (!index) throw new Error('the transaction is missing from its block');
        out[id] = {
          blockHash, height, index,
          header: toHex(cache.block.headerBytes),
          txHex: toHex(cache.block.txs[index - 1]),
          branch: cache.path(index).map(toHex),
        };
      }
    }
    return out;
  }

  address(id) {
    return encodeAddress(this.chain.params.hrp, id);
  }

  accountId(address) {
    try {
      return toHex(decodeAddress(this.chain.params.hrp, address ?? ''));
    } catch (e) {
      throw new HttpError(400, `bad address: ${e.message}`);
    }
  }

  // Height alone cannot identify a projection after a reorg. Cache only
  // the books at the start of the next block, never the scratch ledger or
  // a mempool-dependent price. Elapsed time is known from the current tip.
  nextCurve() {
    const { chain } = this;
    if (!chain.state.curve) return null; // no balances or trading before block one
    if (this.execution?.tip === chain.tip) return this.execution.view;
    const next = chain.nextState();
    const view = curveView(next.curve);
    view.market = !view.round ? 'spot' : decide(next) ? 'closed' : 'conditional';
    if (view.round) view.proposal = next.active.id;
    this.execution = { tip: chain.tip, view };
    return view;
  }

  status() {
    const { chain } = this;
    const { state, params } = chain;
    const miners = this.stratum ? this.stratum.miners() : [];
    const leader = state.lead ? state.candidates.get(state.lead.id) : null;
    return {
      chainId: displayHash(chain.chainId),
      ...(params.launch && { profile: 'launch-rehearsal', desktop: !!this.desktop }),
      ...(params.publicCurve && { profile: 'curve-main', desktop: !!this.desktop }),
      height: chain.tip.height,
      tip: displayHash(chain.tip.hash),
      tipTime: chain.tip.time,
      nextBlock: {
        bits: chain.next.bits.toString(16).padStart(8, '0'),
        difficulty: difficulty(chain.next.target),
        reward: chain.next.reward, // one coin per expected hash
        ...(params.curve ? { curve: this.nextCurve() } : { stash: chain.stashReward() }),
        blockTime: chain.blockTime(), // seconds between blocks the difficulty aims for
        maxBytes: chain.blockBytes(), // the most bytes it may have
        maxTxBytes: chain.longestTx(), // room for one signed transaction including its memo
      },
      minimums: chain.minimums(), // for the next block: the fee for each byte of a transaction, and the backing of a new proposal
      ...(params.curve ? { accounts: state.accounts.size } : {
        rent: {
          perBlock: chain.rent(), // rate for the next block
          perByte: chain.rentPerByte(),
          activationHeight: params.byteRentHeight,
          accounts: state.accounts.size,
          owing: state.outOfHashes, // accounts kept for their stash after their hashes run out
        },
      }),
      // The ordinary network fee uses these weights. Storage goes entirely to the buyback.
      feeSplit: feeSplit(state, params),
      // The selected proposal's backing joins fee shares, storage charges and direct receipts.
      // The pool flows into the reserve using the buyback half-life. The optional
      // reverse half-life burns reserve hashes separately in each outcome.
      // Fixed-price auctions use the pool for bids.
      buyback: state.buyback,
      // Curve policy holds exact settings. Only fixed-price chains count incremental changes.
      ...(params.curve ? { curve: curveView(state.curve) } : { steps: state.steps }),
      stateRoot: toHex(chain.stateRoot), // commitment to the whole ledger as of the tip; the tip block's coinbase carries it
      hashes: {
        minted: state.minted,
        burned: state.burned,
        circulating: state.minted - state.burned,
      },
      // The curve reports supply per book. During a decision the two
      // outcomes can have different supplies, so there is no single total.
      ...(!params.curve && {
        stash: { supply: state.stashSupply },
        stashPerDay: stashPerDay(state, params),
        stashPerSecond: stashPerSecond(state, params), // rounded down for older clients
        pendingStash: state.pendingStash,
      }),
      governance: {
        // Only fixed-price chains specify these intervals in block times.
        ...(!params.curve && {
          leadPeriod: leadPeriod(state, params),
          stabilityWindow: stabilityWindow(state, params),
        }),
        leadSeconds: leadSeconds(state, params),
        windowSeconds: windowSeconds(state, params),
        // The clock they are measured on: the seconds that passed while blocks were coming,
        // going by the dates of the blocks. No block adds more than longestGap seconds to it,
        // so a stop of any length counts as that much.
        clock: state.clock,
        longestGap: MAX_GAP_BLOCK_TIMES * chain.blockTime(),
        underConsideration: state.active ? state.active.id : null,
        competing: state.candidates.size,
        maxCandidates: candidateLimit(state, params),
        // The leader is taken up once it has led for the lead period and nothing else is
        // under consideration. ledFor: the seconds it has led, on that clock.
        leader: leader ? { proposal: leader.id, backing: leader.backed, since: state.lead.since, ledFor: state.clock - state.lead.at } : null,
        total: state.nextProposalId - 1,
      },
      mempool: chain.mempool.length,
      peers: this.p2p ? this.p2p.peers().length : 0,
      // A fully checked branch may have more work without clearing the switching margin.
      sync: { blocks: chain.tip.height, headers: chain.syncTip.height, behind: chain.syncTip.status !== 'valid' && chain.syncTip.work > chain.tip.work },
      mining: this.stratum
        ? {
            stratumPort: this.stratum.port,
            localOnly: loopback(this.stratum.server.address()?.address),
            publicStratum: this.publicStratum, // optional website suggestion, independent of the local listener and stats
            miners: miners.length,
            hashrate: miners.reduce((sum, m) => sum + m.hashrate, 0),
          }
        : null,
    };
  }

  account(address) {
    const id = this.accountId(address);
    const { state } = this.chain;
    const account = state.account(id);
    const backing = [];
    for (const c of state.candidates.values()) {
      const amount = c.backing.get(id);
      if (amount) backing.push({ proposal: c.id, hashes: amount });
    }
    const record = state.accounts.get(id);
    const size = record ? accountSize(record) : 0;
    const legacy = !this.chain.params.curve;
    let rent;
    if (legacy) {
      // At the boundary the first charge uses the converted checkpoint.
      const billable = record && !state.byteRent && this.chain.rentPerByte()
        ? accountSize({ ...record, level: account.hashes - state.owed(id), rentAt: 0n, memo: null })
        : size;
      rent = this.chain.rent() * (this.chain.rentPerByte() ? BigInt(billable) : 1n);
    }
    const pending = this.chain.pendingState();
    const next = pending.account(id);
    const existsNext = pending.accounts.has(id);
    return {
      address,
      exists: state.accounts.has(id), // false: the address holds nothing, so there is no account
      hashes: account.hashes,
      stash: account.stash,
      nonce: account.nonce,
      born: state.accounts.has(id) ? account.born : null, // the block this account was created in; transactions must name it
      ...memoView(record?.memo, true),
      size,
      ...(legacy && {
        rentPerBlock: rent,
        rentCoversBlocks: rent > 0n ? account.hashes / rent : null,
        rentOwed: state.owed(id),
      }),
      // Counts transactions still waiting. An account that cannot pay the next block's
      // rent is gone before anything it sends could be mined: its number stays as it is.
      nextNonce: existsNext ? next.nonce : account.nonce,
      // The next block has started and applied the node's waiting transactions.
      // These are projected balances, before any miner reward or market settlement.
      pending: {
        exists: existsNext,
        born: existsNext ? next.born : null,
        hashes: next.hashes,
        stash: next.stash,
        ...(!legacy || pending.byteRent ? { memo: next.memo ?? null } : {}),
        locked: lockedIn(pending, id),
      },
      backing, // hashes behind proposals still competing (returned if another one is taken up)
      locked: lockedIn(state, id), // commitments on the proposal under consideration
    };
  }

  block(which) {
    const { chain } = this;
    let height;
    if (which === 'latest') height = chain.tip.height;
    else if (/^\d{1,15}$/.test(which)) height = Number(which);
    else if (/^[0-9a-fA-F]{64}$/.test(which)) height = chain.heightOfDisplayHash(which.toLowerCase());
    const summary = height === undefined ? null : chain.blockSummary(height);
    if (!summary) throw new HttpError(404, 'no such block');
    const kept = this.kept.get(summary.hash);
    if (kept) return kept;
    const view = { ...summary, miner: summary.miner ? this.address(summary.miner) : null, txs: [] };
    if (height > 0) {
      const block = parseBlock(chain.rawBlock(height));
      view.stateRoot = toHex(parseCoinbase(block.coinbase).stateRoot); // commits to the ledger state this block produced
      view.txs = block.txs.map((raw) => this.txView(decodeTx(raw)));
    }
    const answer = new Ready(toJson(view, 2));
    this.kept.set(summary.hash, answer);
    this.keptSize += answer.text.length;
    for (const [hash, old] of this.kept) {
      if (this.keptSize <= MAX_KEPT || old === answer) break;
      this.kept.delete(hash);
      this.keptSize -= old.text.length;
    }
    return answer;
  }

  /** Summaries of recent blocks, newest first, without their transactions. */
  blocks(query) {
    const { chain } = this;
    const limit = Math.min(Math.max(numberIn(query, 'limit') ?? 20, 1), MAX_BLOCKS);
    const before = numberIn(query, 'before');
    const out = [];
    for (let height = before !== null ? Math.min(before - 1, chain.tip.height) : chain.tip.height; height >= 0 && out.length < limit; height--) {
      const summary = chain.blockSummary(height);
      out.push({ ...summary, miner: summary.miner ? this.address(summary.miner) : null });
    }
    return out;
  }

  headers(query) {
    const from = numberIn(query, 'from') ?? 1;
    const limit = Math.min(Math.max(numberIn(query, 'limit') ?? MAX_HEADERS, 1), MAX_HEADERS);
    const { chain } = this;
    return {
      chainId: displayHash(chain.chainId),
      height: chain.tip.height,
      tip: displayHash(chain.tip.hash),
      from,
      headers: toHex(chain.headerRange(from, limit)),
    };
  }

  /** A page of proofs against one tip. Curve totals commit to the full list
   * of candidate IDs. Only the fixed-price wallet needs a separate index. */
  stateProof(query) {
    const names = (query.get('keys') ?? '').split(',');
    if (query.getAll('keys').length !== 1 || names.length > MAX_LEAVES || new Set(names).size !== names.length || !names.every(validLeaf)) {
      throw new HttpError(400, `keys must name 1 to ${MAX_LEAVES} distinct state leaves`);
    }
    const { chain } = this;
    const { state, tip } = chain;
    if (!tip.height) throw new HttpError(404, 'no proof yet: no block has been mined');
    const stateRoot = toHex(state.root());
    const leaves = {};
    for (const name of names) {
      const { key, value } = leafOf(state, name);
      const proof = smtProve(state.tree, keyPath(key));
      const leaf = { value: value === null ? null : toHex(value), ...pathView(proof) };
      if (value && (name === 'p' || name[0] === 'c')) {
        const p = name === 'p' ? state.active : state.candidates.get(Number(name.slice(1)));
        leaf.proposalHex = this.signedProposal(p);
      }
      leaves[name] = leaf;
    }
    return {
      blockHash: displayHash(tip.hash),
      asOfBlock: tip.height,
      stateRoot,
      commitment: commitmentView(chain.tipCommitment()),
      leaves,
      ...(leaves.g && !chain.params.curve ? { candidateIds: [...state.candidates.keys()] } : {}),
    };
  }

  /** Balances as of the tip, or the fact that the address has no account, with everything needed to verify it (see proof.js). */
  proof(address) {
    const id = this.accountId(address);
    const p = this.chain.balanceProof(id);
    if (!p) throw new HttpError(404, 'no proof yet: no block has been mined');
    return {
      address,
      asOfBlock: p.asOfBlock,
      exists: p.exists, // false: the proof shows the address has no account
      account: {
        hashes: p.account.hashes,
        stash: p.account.stash,
        nonce: p.account.nonce,
        born: p.record ? p.record.born : null,
        level: p.record ? p.record.level : null,
        ...(p.record && this.chain.params.curve ? { memo: p.record.memo } : {}),
        ...(p.record?.rentAt !== undefined ? { rentAt: p.record.rentAt, memo: p.record.memo } : {}),
      },
      stateRoot: toHex(p.stateRoot),
      ...pathView(p),
      // The ledger totals and their own proof to the same root.
      totals: { value: toHex(p.totals.value), siblings: p.totals.siblings.map(toHex) },
      ...(p.order && { order: { value: p.order.value === null ? null : toHex(p.order.value), ...pathView(p.order) } }),
      commitment: commitmentView(p.commitment),
    };
  }

  /** A transaction. `whole`: with all of its memo, however long, as a block's own answer gives it. */
  txView(tx, whole = true) {
    // size: its bytes, which the fee is counted on. memo: what its sender attached, as hex, or null.
    const view = { id: toHex(tx.id), type: tx.type, from: this.address(tx.sender), nonce: tx.nonce, born: tx.born, fee: tx.fee, size: tx.size, ...memoView(tx.memo, whole) };
    if (tx.storageFee) view.storageFee = tx.storageFee;
    if (tx.type === 'transfer') {
      Object.assign(view, { to: this.address(tx.to), amount: tx.amount });
      if (tx.expiry !== undefined) view.expiry = tx.expiry;
    }
    else if (tx.type === 'buyback') Object.assign(view, { amount: tx.amount });
    else if (tx.type === 'swap') {
      Object.assign(view, { side: tx.side, market: tx.market, amount: tx.amount, minOut: tx.minOut, expiry: tx.expiry });
      if (tx.market !== 'spot') Object.assign(view, { proposal: tx.proposal, key: tx.key });
    }
    else if (tx.type === 'propose') {
      Object.assign(view, {
        raise: tx.raise,
        ...(!tx.policy && { mint: tx.mint }),
        pay: tx.payments.map((p) => ({ to: this.address(p.to), amount: p.amount })),
        burn: tx.burn,
        ...(tx.policy ? { policy: tx.policy } : { steps: tx.steps }),
        backing: tx.backing,
      });
    } else if (tx.type === 'back') Object.assign(view, { proposal: tx.proposal, key: tx.key, amount: tx.amount });
    else if (tx.type === 'bid' || tx.type === 'offer') Object.assign(view, { proposal: tx.proposal, key: tx.key, auction: tx.auction, stash: tx.stash });
    return view;
  }

  /** A bounded page of proposals. */
  proposals(query) {
    const filter = query.get('status') ?? 'all';
    if (!['competing', 'open', 'closed', 'all'].includes(filter)) {
      throw new HttpError(400, 'status must be competing, open, closed or all');
    }
    const limit = Math.min(Math.max(numberIn(query, 'limit') ?? 50, 1), MAX_LIST);
    const before = numberIn(query, 'before'); // read here, so that it is checked whichever list is asked for
    const { state } = this.chain;
    if (filter === 'open') return state.active ? [this.proposalView(state.active, false)] : [];
    if (filter === 'competing') {
      // Best backed first: the order that decides which one is taken up.
      const offset = numberIn(query, 'offset') ?? 0;
      return [...state.candidates.values()]
        .sort((a, b) => compareCandidates(a, b, state.lead?.id))
        .slice(offset, offset + limit)
        .map((c) => this.proposalView(c, false));
    }
    const newest = state.nextProposalId - 1;
    const out = [];
    let id = before !== null ? Math.min(before - 1, newest) : newest;
    for (let scanned = 0; id >= 1 && out.length < limit && scanned < MAX_SCAN; id--, scanned++) {
      const p = this.chain.proposal(id, { summary: true });
      if (!p || (filter === 'closed' && (p.status === 'open' || p.status === 'competing'))) continue;
      out.push(this.proposalView(p, false));
    }
    // A competition can now occupy the entire scan window. The retained
    // history is bounded, and its insertion order is settlement order, not ID.
    if (filter === 'closed' && id >= 1 && out.length < limit) {
      const older = [...this.chain.closed.keys()].filter((n) => n <= id).sort((a, b) => b - a);
      for (const n of older.slice(0, limit - out.length)) out.push(this.proposalView(this.chain.closed.get(n), false));
    }
    return out;
  }

  /** A curve signer also reviews a competing proposal before adding backing. */
  proposalTransaction(idText) {
    const { state, params } = this.chain;
    const p = state.active ?? (params.curve ? state.candidates.get(Number(idText)) : null);
    if (!p || String(p.id) !== idText) throw new HttpError(404, 'this proposal is not open for orders');
    return { proposalHex: this.signedProposal(p) };
  }

  signedProposal(p) {
    const cached = this.orderTerms.get(p.key);
    if (cached) return cached;
    const block = parseBlock(this.chain.rawBlock(p.created));
    const raw = block.txs.find((bytes) => toHex(sha256d(bytes)) === p.key);
    if (!raw) throw new Error('the proposal is missing from its block');
    const hex = toHex(raw);
    if (hex.length > MAX_KEPT) return hex;
    this.orderTerms.set(p.key, hex);
    this.termsSize += hex.length;
    for (const [key, bytes] of this.orderTerms) {
      if (this.termsSize <= MAX_KEPT) break;
      this.orderTerms.delete(key);
      this.termsSize -= bytes.length;
    }
    return hex;
  }

  proposal(idText) {
    const p = /^\d{1,10}$/.test(idText ?? '') ? this.chain.proposal(Number(idText)) : null;
    if (!p) throw new HttpError(404, 'no such proposal');
    return this.proposalView(p, true);
  }

  /**
   * status is one of:
   *   competing  in the running for consideration      dropped   lost the competition, backing returned
   *   open       under consideration, markets trading
   *   decided    approved / rejected on the curve, minted / rejected / unfilled otherwise
   */
  proposalView(p, detailed) {
    const { params, state } = this.chain;
    const people = (map) => [...map.entries()].slice(0, MAX_DETAIL).map(([id, amount]) => ({ address: this.address(id), amount }));
    const view = {
      id: p.id,
      key: p.key, // creating transaction ID that all backing and conditional trades must name
      status: p.status,
      proposer: this.address(p.proposer),
      ...(p.policy ? { policy: p.policy } : priceQuote(p)),
      raise: p.raise,
      ...(!p.policy && { mint: p.mint }),
      instruction: {
        pay: p.payments.map((x) => ({ to: this.address(x.to), amount: x.amount })),
        ...(!detailed && p.paymentCount ? { paymentCount: p.paymentCount } : {}),
        burn: p.burn,
        ...(!p.policy && { steps: p.steps }),
      },
      ...memoView(p.memo, detailed), // what its proposer attached, as hex; the chain does nothing with it
      created: p.created,
    };
    if (p.trimmed) view.detailTrimmed = true; // old proposals keep totals, but not per-account detail or their memo

    if (p.status === 'competing' || p.status === 'dropped') {
      view.backing = p.backed;
      if (p.status === 'competing') {
        view.leading = state.lead !== null && state.lead.id === p.id;
        if (view.leading) {
          view.leadingSince = state.lead.since; // the block it took the lead in
          view.ledFor = state.clock - state.lead.at; // the seconds it has led, on the ledger's clock
        }
      } else {
        view.resolved = p.resolved;
      }
      if (detailed) view.backers = people(p.backing);
      return view;
    }

    if (p.policy) {
      view.takenUp = p.takenUp;
      view.backing = p.backed;
      view.curve = p.status === 'open' ? state.curve.round : p.result.curve;
      if (p.status === 'open') {
        view.leader = curveLeader(state);
        view.ratio = state.curve.ratio;
        view.effectivePremium = effectivePremium(view.curve.premium, view.ratio);
        view.nextMarket = this.nextCurve().market;
        view.elapsed = Math.min(view.curve.duration, state.clock - view.curve.opened);
        view.remaining = view.curve.duration - view.elapsed;
      } else {
        view.resolved = p.resolved;
        const { curve, ...result } = p.result;
        view.result = result;
      }
      if (detailed) view.backers = people(p.backing);
      return view;
    }
    const live = standing(p);
    view.takenUp = p.takenUp;
    // The scheduled sale is fixed when trading opens. The signed price and
    // proposal raise use only the extra stash issued if the proposal passes.
    view.baseMint = p.baseMint;
    // The buyback: what had been collected, and the backing the proposal won with. It bids in
    // both auctions. It burns the stash it buys and keeps unspent hashes for the next round.
    view.buyback = p.buyback;
    view.collected = p.collected; // how much of it was collected before; the rest is the backing
    view.buybackBidsFor = p.buybackStash; // stash the buyback asks for in each auction
    view.mintAuction = {
      freshStash: p.baseMint + p.mint,
      offeredByHolders: p.totals.offerMint,
      forSale: p.baseMint + p.mint + p.totals.offerMint,
      bids: p.totals.bidMint + p.buybackStash,
      filled: live.mintFilled,
    };
    view.nonmintAuction = {
      freshStash: p.baseMint,
      offeredByHolders: p.totals.offerNonmint,
      forSale: p.baseMint + p.totals.offerNonmint,
      bids: p.totals.bidNonmint + p.buybackStash,
      filled: live.nonmintFilled,
    };
    if (p.status === 'open') {
      view.leader = p.leader;
      view.leaderSince = p.leaderSince; // the block it took the lead in
      // What leads now (mint, nonmint, or none = neither auction filled) locks in once it has
      // led for the stability window, unless it changes. Both in seconds on the ledger's clock:
      // how long it has led, and how much of the window is still to come.
      view.heldFor = state.clock - p.leaderAt;
      view.locksInAfter = Math.max(0, windowSeconds(state, params) - view.heldFor);
    } else {
      view.resolved = p.resolved;
      const { allocations, ...totals } = p.result;
      view.result = totals;
      if (detailed) {
        view.result.allocations = Object.entries(allocations)
          .slice(0, MAX_DETAIL)
          .map(([id, stash]) => ({ address: this.address(id), stash }));
      }
    }
    if (detailed) {
      const book = (map) => [...map.entries()].slice(0, MAX_DETAIL).map(([id, stash]) => ({ address: this.address(id), stash }));
      view.backers = people(p.backing);
      view.bids = { mint: book(p.bids.mint), nonmint: book(p.bids.nonmint) };
      view.offers = { mint: book(p.offers.mint), nonmint: book(p.offers.nonmint) };
    }
    return view;
  }

  async postTx(req) {
    const most = bodyLimit(this.chain);
    const drainLimit = Math.min(bufferLimits.MAX_STRING_LENGTH, most + DRAIN_BYTES);
    const declared = Number(req.headers['content-length'] ?? 0);
    const tooLong = () => new HttpError(413, `request too large: a block has room for a transaction of ${this.chain.longestTx()} bytes at most`);
    const rejectOversize = () => most > bufferLimits.MAX_STRING_LENGTH
      ? new HttpError(413, 'transaction request exceeds the JSON string limit on this node')
      : tooLong();
    if (declared > drainLimit) throw rejectOversize();
    let over = declared > most;
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > drainLimit) throw rejectOversize();
        if (size > most) over = true;
        if (over) chunks.length = 0;
        else chunks.push(chunk);
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, 'the request ended before its body did'); // the sender went away: nothing of this node's went wrong
    }
    if (over) throw tooLong();
    let raw;
    try {
      raw = fromHex(JSON.parse(Buffer.concat(chunks).toString('utf8')).hex);
    } catch {
      throw new HttpError(400, 'expected a JSON body like {"hex": "<signed transaction>"}');
    }
    return { id: this.chain.addTx(raw) };
  }
}
