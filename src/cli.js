#!/usr/bin/env node
// The command line of the network. What each command does is in commands.js.
import { getParams } from './params.js';
import { runCli } from './commands.js';

await runCli(process.argv.slice(2), getParams());
