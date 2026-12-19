// No storage, requests or persistent key. The caller receives only a public
// address or the signed reply to the exact request displayed for review.
import { encodeAddress } from './hashstash.js';
import { keyFromPassphrase, signRequest } from './offline.js';

export function canSignOnline(context = window) {
  const { protocol, hostname } = context.location;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
  return context.isSecureContext === true && (protocol === 'https:' || (protocol === 'http:' && local));
}

export function usePassphrase(input, { repeat, request } = {}, context = window) {
  let key;
  try {
    if (!canSignOnline(context)) throw new Error('Browser signing is unavailable on this connection');
    if (repeat && input.value !== repeat.value) throw new Error('The passphrases did not match. Enter both again');
    key = keyFromPassphrase(input.value);
    if (!request) return encodeAddress(key.id);
    if (encodeAddress(key.id) !== request.from) throw new Error('That passphrase does not match the sending address');
    return signRequest(request.text, key);
  } finally {
    input.value = '';
    if (repeat) repeat.value = '';
    // Best effort for the mutable seed. JavaScript cannot erase all copies.
    key?.seed.fill(0);
  }
}
