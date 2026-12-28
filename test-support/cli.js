// The command line on small numbers, for the tests: the same commands as src/cli.js, given
// the parameters of the chain a test runs (see scaled.js) instead of the network's. The
// test passes them in the environment.
import { getCurveParams } from '../src/params.js';
import { runCli } from '../src/commands.js';

// A number too big for JSON (the smallest fee) arrives as its digits with an n after them.
const big = (name, value) => (typeof value === 'string' && /^\d+n$/.test(value) ? BigInt(value.slice(0, -1)) : value);
await runCli(process.argv.slice(2), getCurveParams(JSON.parse(process.env.HASHSTASH_TEST_PARAMS ?? '{}', big)));
