#!/usr/bin/env node
// The command line of the network. What each command does is in commands.js.
import { runCli } from './commands.js';

await runCli(process.argv.slice(2));
