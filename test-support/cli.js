// The command line on small numbers, for the tests: the same commands as src/cli.js, given
// the parameters of the chain a test runs (see scaled.js) instead of the network's. The
// test passes them in the environment.
import { getParams } from '../src/params.js';
import { runCli } from '../src/commands.js';

await runCli(process.argv.slice(2), getParams(JSON.parse(process.env.HASHSTASH_TEST_PARAMS ?? '{}')));
