// The cold wallet's page. The functions it uses (keyFromPassphrase, encodeAddress,
// readRequest, describeRequest, signRequest) come from web/lib, which the build puts in
// the same file. Nothing here reads or writes anything but the page itself.
const $ = (id) => document.getElementById(id);
let key = null;
let pending = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Works out the key and address for what is typed, a moment after the typing stops. */
function readPhrase() {
  clearTimeout(pending);
  pending = setTimeout(() => {
    const phrase = $('phrase').value;
    key = phrase ? keyFromPassphrase(phrase) : null;
    $('address').textContent = key ? encodeAddress(key.id) : '';
    $('address-box').hidden = !key;
    review();
  }, 150);
}

/** Shows what the pasted request does, or why it cannot be signed. */
function review() {
  const box = $('review');
  const text = $('request').value.trim();
  box.replaceChildren();
  $('signed-box').hidden = true;
  $('sign').disabled = true;
  if (!text) return;
  let request;
  try {
    request = readRequest(text);
  } catch (e) {
    box.append(el('div', 'error', e.message));
    return;
  }
  const { does, memo, facts } = describeRequest(request);
  for (const line of does) box.append(el('div', 'does', line));
  if (memo) box.append(el('pre', 'memo', memo)); // the memo, all of it, in a box of its own: nothing in it can pass for a line of the signer's
  for (const [name, value] of facts) {
    const row = el('div', 'fact');
    row.append(el('span', '', name), el('span', '', value));
    box.append(row);
  }
  if (!key) return;
  if (request.from !== encodeAddress(key.id)) {
    box.append(el('div', 'error', 'This request is for another address than this passphrase gives.'));
    return;
  }
  $('sign').disabled = false;
}

function sign() {
  try {
    $('signed').textContent = signRequest($('request').value, key);
    $('signed-box').hidden = false;
  } catch (e) {
    $('review').append(el('div', 'error', e.message));
  }
}

async function copy(button, text) {
  let copied = false;
  try {
    await navigator.clipboard.writeText(text);
    copied = true;
  } catch {
    // No clipboard here (a page on plain http is given none). The older way still works:
    // select the text and have the page copy what is selected.
    const range = document.createRange();
    range.selectNodeContents(button.previousElementSibling);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    try {
      copied = document.execCommand('copy');
    } catch {
      // Not that either. The text stays selected, to be copied by hand.
    }
    if (copied) getSelection().removeAllRanges();
  }
  button.textContent = copied ? 'Copied' : 'Selected';
  setTimeout(() => (button.textContent = 'Copy'), 1500);
}

$('phrase').addEventListener('input', readPhrase);
$('request').addEventListener('input', review);
$('sign').addEventListener('click', sign);
$('show').addEventListener('click', () => {
  const hidden = $('phrase').type === 'password';
  $('phrase').type = hidden ? 'text' : 'password';
  $('show').textContent = hidden ? 'Hide' : 'Show';
});
$('copy-address').addEventListener('click', () => copy($('copy-address'), $('address').textContent));
$('copy-signed').addEventListener('click', () => copy($('copy-signed'), $('signed').textContent));

// Say so when the computer is online: a cold wallet is meant to be used offline.
function connection() {
  const online = navigator.onLine;
  $('offline').textContent = online ? 'this computer is online: disconnect it before typing a passphrase' : 'offline: this page cannot connect to anything';
  $('offline').classList.toggle('bad', online);
}
window.addEventListener('online', connection);
window.addEventListener('offline', connection);
connection();
