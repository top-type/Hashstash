// Amounts as a test writes them. The tests run the chain on small numbers (see scaled.js),
// and people read and type amounts in exahashes, so a test that speaks the way a person
// does writes its handful of hashes that way: eh(300) is "0.0000000000000003".
import { exa } from '../src/util.js';

/** `hashes` single hashes, or as much stash, as they are typed and printed: in exahashes. */
export const eh = (hashes) => exa(BigInt(hashes));

/** `text` with nothing in it that a pattern would read as more than itself. */
export const esc = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A pattern for exactly this text, wherever it stands in a longer one. */
export const said = (text) => new RegExp(esc(text));
