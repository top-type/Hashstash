// The desktop settings page is served only on the desktop's exact loopback
// origin. It is separate from both signed wallet files and never reads keys.
import { randomBytes } from 'node:crypto';

function panel() {
  const $ = id => document.getElementById(id);
  const publicNetwork = !!$('public-ip');
  function selectMode() {
    if (!publicNetwork) return;
    const external = $('mode').value === 'public';
    $('public-fields').hidden = !external;
    $('public-ip').required = external;
  }
  let token, busy = false, stopped = false, timer, revision = 0;
  let modes = '';
  async function request(path, body) {
    const response = await fetch('/api/' + path, {
      cache: 'no-store', redirect: 'error',
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hashstash-Token': token },
        body: JSON.stringify(body) }),
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error || 'Node unavailable'), { workers: result.workers });
    return result;
  }
  function render(status, mining, connections, reset) {
    token = mining.token;
    $('chain').textContent = status.chainId;
    $('height').textContent = status.height.toLocaleString('en-US') + (status.sync.behind ? ' · syncing' : '');
    $('connections').textContent = status.peers;
    $('workers').textContent = mining.workers;
    $('endpoint').textContent = mining.listening ? mining.endpoint : 'Offline';
    $('warnings').textContent = [mining.warning, connections.warning, mining.indexWarning].filter(Boolean).join(' ');
    const { enabled, failed, ready, height } = status.fullIndex;
    const pending = mining.fullIndex !== enabled;
    const indexed = height.toLocaleString('en-US');
    $('index-status').textContent = !enabled ? 'Recent blocks only' : failed ? 'Index unavailable' :
      ready ? 'Indexed through block ' + indexed : height >= status.height ? 'Updating index…' :
      'Indexing ' + indexed + ' of ' + status.height.toLocaleString('en-US');
    $('index-toggle').textContent = pending ? 'Cancel change' : enabled ? 'Disable full history' : 'Enable full history';
    $('index-toggle').onclick = () => change('/index', { fullIndex: !mining.fullIndex });
    $('index-note').textContent = pending
      ? 'Choose Stop node below and reopen the app to ' + (mining.fullIndex ? 'enable full history.' : 'disable full history. The index stays on disk.')
      : 'Index transactions and address activity from every block. Uses extra disk space. Changes apply on restart.';
    $('index-repair').hidden = !failed || !mining.fullIndex;
    const current = JSON.stringify([mining.interfaces, mining.mode, mining.lanAddress, mining.publicAddress]);
    if (reset || current !== modes) {
      modes = current;
      $('mode').replaceChildren(new Option('This computer only', 'local'),
        ...mining.interfaces.map(row => new Option(row.name + ' · ' + row.address, row.address)));
      if (publicNetwork) {
        $('mode').add(new Option('Public IPv4', 'public'));
        $('public-ip').value = mining.publicAddress;
        $('check').hidden = mining.mode !== 'public';
      }
      $('mode').value = mining.mode === 'lan' ? mining.lanAddress : mining.mode;
      selectMode();
    }
    const peers = $('peers');
    if (publicNetwork) $('restore').hidden = connections.defaults.every(address =>
      connections.peers.some(peer => peer.address === address));
    const snapshot = JSON.stringify(connections.peers);
    if (peers.dataset.snapshot !== snapshot) {
      peers.dataset.snapshot = snapshot;
      peers.replaceChildren();
      if (!connections.peers.length) peers.textContent = 'No outgoing peers configured.';
      for (const peer of connections.peers) {
        const row = document.createElement('li');
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Remove';
        remove.onclick = () => {
          const last = connections.peers.length === 1;
          if (last && !confirm('Remove the last outgoing peer and stop reconnecting?')) return;
          change('/peers', { action: 'remove', address: peer.address, allowEmpty: last });
        };
        row.append(peer.address + ' · ' + peer.status + (peer.height === null ? '' : ' · block ' + peer.height), remove);
        peers.append(row);
      }
    }
  }
  async function refresh(reset = false) {
    if (busy || stopped) return;
    clearTimeout(timer);
    const ticket = ++revision;
    try {
      const values = await Promise.all(['status', 'desktop', 'desktop/peers'].map(path => request(path)));
      if (revision !== ticket || busy || stopped) return;
      render(...values, reset);
      $('controls').disabled = false;
      $('connection-error').textContent = '';
    } catch {
      if (revision === ticket) {
        $('controls').disabled = true;
        $('connection-error').textContent = 'Cannot reach the local node. Retrying…';
      }
    } finally {
      if (revision === ticket && !stopped) timer = setTimeout(refresh, 5000);
    }
  }
  async function change(path, data) {
    if (busy || stopped) return;
    clearTimeout(timer);
    revision++;
    busy = $('controls').disabled = true;
    $('error').textContent = '';
    $('message').textContent = '';
    try {
      try {
        const result = await request('desktop' + path, data);
        if (path === '/check') $('message').textContent = result.reachable
          ? 'The public mining server is reachable.' : 'The check could not reach this mining server.';
      } catch (error) {
        if (!error.workers) throw error;
        if (!confirm('Disconnect ' + error.workers + ' active mining connection(s) to continue?')) return;
        await request('desktop' + path, { ...data, disconnect: true });
      }
      if (data.action === 'add') $('address').value = '';
      if (path === '/stop') {
        stopped = true;
        $('controls').hidden = true;
        $('message').textContent = 'Stopping the node. You can close this tab.';
      }
    } catch (error) {
      $('error').textContent = error.message;
    } finally {
      busy = false;
      if (!stopped) refresh(true);
    }
  }
  $('add').onsubmit = event => {
    event.preventDefault();
    change('/peers', { action: 'add', address: $('address').value });
  };
  $('mining').onsubmit = event => {
    event.preventDefault();
    const mode = $('mode').value;
    if (mode === 'public') {
      const publicAddress = $('public-ip').value.trim();
      if (confirm('Allow miners to connect on all IPv4 interfaces?')) change('', { mode, publicAddress });
      return;
    }
    change('', mode === 'local' ? { mode } : { mode: 'lan', lanAddress: mode });
  };
  if (publicNetwork) {
    $('mode').onchange = selectMode;
    $('restore').onclick = () => change('/peers', { action: 'restore' });
    $('check').onclick = () => change('/check', {});
  }
  $('stop').onclick = () => {
    if (confirm('Stop the local node? The wallet will lose its connection.')) change('/stop', {});
  };
  refresh();
}

export function showPanel(req, res, publicNetwork, version) {
  const nonce = randomBytes(18).toString('base64');
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Full node · Hashstash</title>
<style nonce="${nonce}">
:root{color-scheme:dark;background:#090b0f;color:#f4f6fa;font:15px/1.55 system-ui,sans-serif}
body{max-width:760px;margin:auto;padding:1.5rem}header,form,li,.stats{display:flex;gap:1rem;align-items:center;flex-wrap:wrap}
header,li{justify-content:space-between}header strong{font-size:1.45rem;letter-spacing:-.05em}header span{color:#ff7926}
h1{margin:2rem 0 0;font-size:2rem;letter-spacing:-.04em}h2{font-size:1.2rem;margin:0 0 .6rem}
section{border-top:1px solid #252b35;margin-top:1.5rem;padding-top:1.5rem}
a{color:#90c4ff}p,small,ul{color:#a0acbe}code{overflow-wrap:anywhere}ul{list-style:none;padding:0}li{margin:.6rem 0}
.stats{gap:1rem 3rem}.stats strong{display:block;font-size:1.3rem}.stats h2{margin:0}fieldset{border:none;padding:0;margin:0;min-width:0}
input,select,button{font:inherit;padding:.6rem .8rem;background:#12161d;color:inherit;border:1px solid #38404e;border-radius:8px;max-width:100%}
input,select{flex:1 1 16rem;min-width:0}button{cursor:pointer;color:#90c4ff}button:hover{background:#1b212c}button:disabled{opacity:.6}
[role=alert],#stop{color:#ff9aa5}label{display:block;margin:.7rem 0}
</style></head><body>
<header><strong><span>Hash</span>stash</strong><a href="/">Open wallet →</a></header>
<h1>Full node v${version}</h1>${publicNetwork ? '' : '<p>Launch rehearsal · Test balances only</p>'}
<p id="connection-error" role="alert"></p><p id="message" role="status"></p>
<fieldset id="controls" disabled>
<div class="stats"><div>Block<strong id="height">…</strong></div><div>Connected peers<strong id="connections">…</strong></div><div>Miners<strong id="workers">…</strong></div></div>
<p id="warnings" role="alert"></p>
<section><h2>Peers</h2><ul id="peers"></ul>
<label for="address">${publicNetwork ? 'Hostname or IP address, optionally followed by a port' : 'Loopback or private IP address and port'}</label>
<form id="add"><input id="address" required autocomplete="off" maxlength="260" placeholder="${publicNetwork ? 'node.example:8443' : '192.168.1.20:8443'}"><button>Add peer</button></form>
${publicNetwork ? '<button id="restore" type="button" hidden>Restore default peers</button>' : ''}</section>
<section>
<div class="stats"><h2>Explorer history</h2><span id="index-status" role="status">…</span><button id="index-toggle" type="button">Enable full history</button></div>
<small id="index-note" role="status"></small>
<p id="index-repair" role="alert" hidden>To rebuild the index, stop the node. Move <code>full-index.sqlite</code> and any
<code>full-index.sqlite-*</code> files out of the chain data folder, then reopen the app.</p>
</section>
<section><h2>Mining server</h2><code id="endpoint"></code>
<p>Use your wallet address as the worker name. LAN access lets miners on your private network connect.</p>
<label for="mode">Listen on</label><form id="mining"><select id="mode"></select>
${publicNetwork ? `<div id="public-fields" hidden><label for="public-ip">Your public IPv4 address</label>
<input id="public-ip" inputmode="decimal" autocomplete="off">
<p>Allow inbound TCP traffic on the mining port. Behind a router, forward that port to this computer.</p></div>` : ''}
<button>Save</button></form>
${publicNetwork ? '<button id="check" type="button" hidden>Check public reachability</button>' : ''}</section>
<p id="error" role="alert"></p>
<section><small>Chain ID</small><p><code id="chain"></code></p>
<button id="stop" type="button">Stop node</button></section></fieldset>
<script nonce="${nonce}">(${panel.toString()})();</script></body></html>`;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html),
    'Content-Security-Policy': "default-src 'none'; connect-src 'self'; script-src 'nonce-" + nonce +
      "'; style-src 'nonce-" + nonce + "'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin',
  });
  res.end(req.method === 'HEAD' ? undefined : html);
}
