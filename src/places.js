// The places a node keeps for those that call it: other nodes on one port, miners on
// another. Who gets one, and who gives one up, is settled here, the same way for both.
//
// One address gets a quarter of the places at most, so that no one address holds them all.
//
// When every place is taken a new caller is let in all the same, and the holder that has
// been of least use makes way for it. Of use is a holder that has sent this node something
// it did not have: a block or a transaction, from a node; a share, from a miner. So a place
// is not kept by having been first to it, and a connection that does its work is not the
// one that goes:
//
//   * A holder that has never been of use goes before any that has. Among those, one at
//     the address that holds the most places, and of that address's the one that has been
//     there longest: an address that calls again and again makes room out of its own
//     places before it costs another address one.
//   * When every holder has been of use, the one that was so longest ago goes.

/** The address a connection comes from, written one way (an IPv4 address inside an IPv6 one is the IPv4 address). */
export const addressOf = (socket) => String(socket.remoteAddress ?? '').replace(/^::ffff:/, '');

export class Places {
  /** count  how many callers have a place at once */
  constructor(count) {
    this.count = count;
    this.share = Math.max(1, Math.floor(count / 4)); // the most one address holds
    this.holders = new Set(); // { address, who, used }, in the order they came
    this.held = new Map(); // address -> how many places it holds
    this.uses = 0; // counts the times a holder was of use: which was so before which
  }

  /**
   * A caller from `address` asks for a place. Returns null if it gets none: its address
   * holds its share already. Otherwise returns { place, leaves }: its place, and the holder
   * that makes way for it, or null if there was room. The place of the one that leaves is
   * free by then; ending its connection is for whoever asked to do.
   *
   * `place.who` is for the caller's own use: the connection the place belongs to.
   */
  enter(address) {
    if (this.count < 1 || (this.held.get(address) ?? 0) >= this.share) return null;
    const leaves = this.holders.size >= this.count ? this.leastUseful() : null;
    if (leaves !== null) this.leave(leaves);
    const place = { address, who: null, used: 0 };
    this.holders.add(place);
    this.held.set(address, (this.held.get(address) ?? 0) + 1);
    return { place, leaves };
  }

  /** The holder of this place has just been of use. */
  used(place) {
    this.uses += 1;
    place.used = this.uses;
  }

  /** Gives a place up. Doing it twice is doing it once. */
  leave(place) {
    if (!this.holders.delete(place)) return;
    const left = this.held.get(place.address) - 1;
    if (left > 0) this.held.set(place.address, left);
    else this.held.delete(place.address);
  }

  /** The holder that makes way when a place is wanted and none is free. */
  leastUseful() {
    let out = null;
    // In the order they came, and replaced only by one that goes sooner: of two that are
    // alike, the one that has been there longer.
    for (const place of this.holders) if (out === null || this.goesBefore(place, out)) out = place;
    return out;
  }

  goesBefore(a, b) {
    // Never of use is 0, which is before any use there has been. Of two that have been of use, the one that was so longer ago.
    if (a.used !== b.used) return a.used < b.used;
    // Neither has been: the address that holds more places gives one up.
    return this.held.get(a.address) > this.held.get(b.address);
  }
}
