// Shared passphrase, memo display and file helpers for the two wallets.
import { shake256, keyFromSeed, fromHex, SEED_BYTES } from './hashstash.js';

const REQUEST = 'hashstash:curve:';

/** The key a passphrase stands for: SHAKE256 of its text exactly as typed, as UTF-8, the 57 bytes a key seed takes. */
export function keyFromPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw new Error('type a passphrase');
  return keyFromSeed(shake256(new TextEncoder().encode(passphrase), SEED_BYTES));
}

// A handoff is one ASCII string in the browser. 64-bit V8's maximum string
// length is a client constraint, independent of the governed block size.
const MAX_TEXT = 2 ** 29 - 24;
const TOO_LARGE = 'This transaction is too large for the browser wallet. Try a smaller transaction or use a wallet that can handle larger files.';
export function toBase64Url(text) {
  if (4 * Math.ceil(text.length / 3) + REQUEST.length > MAX_TEXT) throw new Error(TOO_LARGE);
  const bytes = new TextEncoder().encode(text);
  if (4 * Math.ceil(bytes.length / 3) + REQUEST.length > MAX_TEXT) throw new Error(TOO_LARGE);
  // Encode complete triples in bounded groups, with padding only in the last group.
  const chunks = [];
  const chunkSize = 3 * 4096;
  for (let at = 0; at < bytes.length; at += chunkSize) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(at, at + chunkSize))).replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return chunks.join('').replace(/=+$/, '');
}

export function fromBase64Url(text) {
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}
const full = (value) => BigInt(value).toLocaleString('en-US');

// What a reader does not see, or cannot tell apart: control and format characters, line and
// paragraph separators, code points nobody has given a meaning, private ones, and those a
// screen leaves out by rule (variation selectors, fillers).
const UNSEEN = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

/**
 * The words a memo's bytes spell, or null where the memo is to be shown as hex: where the
 * bytes are not text, and where the text holds anything a reader would not see. Shown as
 * words, a memo shows all there is of it. A line feed is a new line and nothing more: it
 * is the one such character that may be there. The site reads a memo by this too, so the
 * two never tell it differently.
 */
export function memoWords(bytes) {
  let words;
  try {
    // ignoreBOM keeps a byte-order mark at the start in the words, where the test below finds it: left to itself the decoder drops it unseen.
    words = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null; // not text
  }
  return UNSEEN.test(words.replaceAll('\n', '')) ? null : words;
}

/**
 * A memo for a person to read before signing: its words in quotes if its bytes read as
 * words (see memoWords), otherwise its hex, and its length. All of it, however long it is:
 * a memo is signed like everything else, so none of it goes unshown.
 */
export function memoShown(memo) {
  const bytes = fromHex(memo);
  const words = memoWords(bytes);
  return { text: words === null ? memo : `"${words}"`, length: `${full(bytes.length)} ${bytes.length === 1 ? 'byte' : 'bytes'}` };
}

function checkFileSize(size) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error('The selected file is empty.');
  if (size > MAX_TEXT) throw new Error(TOO_LARGE);
}

function checkFileKind(text, kind) {
  if (kind === 'curve-request' && text.startsWith(REQUEST)) return;
  if (kind === 'curve-signed' && text.startsWith('hashstash:curve-signed:')) return;
  throw new Error(kind === 'curve-request' ? 'Choose the request file saved by the site.' : 'Choose the signed reply saved by the wallet.');
}

/** Check the envelope here. Both pages then use the same checks as for pasted text. */
export async function readHandoffFile(file, kind) {
  checkFileSize(file.size);
  async function read(part) {
    try {
      return (await part.text()).trim();
    } catch {
      throw new Error('Could not read the file. Choose it again or paste the text.');
    }
  }
  // Reject unrelated files before reading their entire contents into memory.
  if (file.size > 1024) checkFileKind(await read(file.slice(0, 1024)), kind);
  const text = await read(file);
  checkFileKind(text, kind);
  return text;
}

/** Only the request or the signed reply belongs in a download. */
export function saveHandoffFile(text, kind) {
  checkFileSize(text.length);
  checkFileKind(text, kind);
  try {
    const link = document.createElement('a');
    link.download = `hashstash-${kind}.txt`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    try {
      link.href = url;
      link.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  } catch {
    throw new Error('Could not save the file. Use Copy to transfer the text.');
  }
}
