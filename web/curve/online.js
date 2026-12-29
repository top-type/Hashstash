// A single tab can sign for one address. Only the address and a handle
// tied to this particular unlock leave the session.
import { encodeAddress } from '../lib/hashstash.js';
import { keyFromPassphrase } from '../lib/offline.js';
import { signRequest } from './handoff.js';

export const IDLE_MS = 10 * 60 * 1000;

export function onlineSession(onLock, clock = Date.now) {
  let key, current = null, deadline = 0, timer;

  function lock() {
    if (!current) return;
    clearTimeout(timer);
    key.seed.fill(0);
    key = current = null;
    onLock();
  }

  // A suspended tab can wake up before its timer fires.
  function check() {
    if (current && clock() >= deadline) lock();
    return current;
  }

  function touch() {
    if (!check()) return;
    clearTimeout(timer);
    deadline = clock() + IDLE_MS;
    timer = setTimeout(lock, IDLE_MS);
  }

  function newHandle() {
    const handle = {
      address: encodeAddress(key.id),
      sign(text) {
        if (check() !== handle) throw new Error('Wallet locked. Review again.');
        return signRequest(text, key);
      },
    };
    return handle;
  }

  function open(phrase) {
    lock();
    key = keyFromPassphrase(phrase);
    current = newHandle();
    deadline = clock() + IDLE_MS;
    touch();
    return current.address;
  }

  return { open, lock, touch, check };
}
