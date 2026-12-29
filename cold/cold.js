// The standalone wallet. The functions it uses (keyFromPassphrase, encodeAddress,
// readRequest, describeRequest, signRequest) come from web/lib, which the build puts in
// the same file. Only a request or a signed reply travels between the two pages.
const $ = (id) => document.getElementById(id);
let key = null;
let pending = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function clearKey() {
  clearTimeout(pending);
  key?.seed.fill(0);
  key = null;
  $('address').textContent = '';
  $('address-box').hidden = true;
  clearReply();
}

/** Works out the key and address for what is typed, a moment after the typing stops. */
function readPhrase() {
  clearKey();
  pending = setTimeout(() => {
    const phrase = $('phrase').value;
    key = phrase ? keyFromPassphrase(phrase) : null;
    $('address').textContent = key ? encodeAddress(key.id) : '';
    $('address-box').hidden = !key;
    review();
  }, 150);
}

function clearReply() {
  $('signed-box').hidden = true;
  $('signed').textContent = '';
  $('save-error').hidden = true;
  $('sign').disabled = true;
}

/** Shows what the pasted or imported request does, or why it cannot be signed. */
function review() {
  const box = $('review');
  const text = $('request').value.trim();
  box.replaceChildren();
  clearReply();
  if (!text) return;
  let request;
  try {
    request = readRequest(text);
  } catch (e) {
    box.append(el('div', 'error', e.message));
    return;
  }
  const { does, memo, facts, metadata } = describeRequest(request, { signer: true });
  for (const line of does) box.append(el('div', 'does', line));
  if (memo) box.append(el('pre', 'memo', memo)); // the memo, all of it, in a box of its own: nothing in it can pass for a line of the signer's
  function fact([name, value]) {
    const row = el('div', 'fact');
    row.append(el('span', '', name), el('span', '', value));
    return row;
  }
  const details = el('details');
  details.append(el('summary', '', 'Chain and nonce'), ...metadata.map(fact));
  box.append(...facts.map(fact), details);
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
    $('signed').focus();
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
$('phrase').addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
});
// Clear the signer too when the browser keeps a page in its history cache.
window.addEventListener('pagehide', () => {
  clearKey();
  $('phrase').value = '';
  $('phrase').type = 'password';
  $('show').textContent = 'Show';
});
$('request').addEventListener('input', review);
$('open-request').addEventListener('click', () => $('request-file').click());
$('request-file').addEventListener('change', async () => {
  const file = $('request-file').files[0];
  if (!file) return;
  $('request-file').value = '';
  $('open-request').disabled = $('request').disabled = true;
  $('request').value = '';
  review(); // Never leave the previous request ready to sign while another is opening.
  $('review').append(el('div', 'note', 'Opening request…'));
  try {
    $('request').value = await readHandoffFile(file, 'request');
    review();
  } catch (e) {
    $('review').replaceChildren(el('div', 'error', e.message));
  } finally {
    $('open-request').disabled = $('request').disabled = false;
  }
});
$('sign').addEventListener('click', sign);
$('show').addEventListener('click', () => {
  const hidden = $('phrase').type === 'password';
  $('phrase').type = hidden ? 'text' : 'password';
  $('show').textContent = hidden ? 'Hide' : 'Show';
});
$('copy-address').addEventListener('click', () => copy($('copy-address'), $('address').textContent));
$('copy-signed').addEventListener('click', () => copy($('copy-signed'), $('signed').textContent));
$('save-signed').addEventListener('click', () => {
  $('save-error').hidden = true;
  try {
    saveHandoffFile($('signed').textContent, 'signed');
  } catch (e) {
    $('save-error').textContent = e.message;
    $('save-error').hidden = false;
  }
});

// Losing connectivity cannot turn a tab opened from the site into cold storage.
function connection() {
  const online = window.location.protocol === 'file:' ? navigator.onLine : true;
  if (online === true) $('offline').textContent = 'Running online. Use a separate passphrase for small amounts only. Never enter your cold wallet passphrase here.';
  else if (online === false) $('offline').textContent = 'Browser reports offline. This does not confirm an air gap.';
  else $('offline').textContent = 'Connection unknown. The browser cannot verify an air gap.';
  $('offline').classList.toggle('bad', online === true);
}
window.addEventListener('online', connection);
window.addEventListener('offline', connection);
connection();
