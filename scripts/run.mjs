import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fixtureEnvironment } from './fixture-environment.mjs';

const [name, ...args] = process.argv.slice(2);
const executables = { wrangler: 'node_modules/wrangler/bin/wrangler.js', vitest: 'node_modules/vitest/vitest.mjs' };
const nodeDirectory = resolve('node_modules/node/bin');
let command = resolve(nodeDirectory, 'node');
let commandArgs;
if (name === 'fixture' && args[0]) {
  [command, ...commandArgs] = args;
} else if (name === 'wrangler' || name === 'vitest') {
  commandArgs = [executables[name], ...args];
} else {
  throw new Error('Unknown project executable');
}
const env = name === 'wrangler' ? process.env : fixtureEnvironment();
const child = spawn(command, commandArgs, {
  stdio: 'inherit', env: { ...env, PATH: `${nodeDirectory}:${env.PATH}` },
});
child.on('error', error => {
  process.stderr.write(`Failed to start ${command}: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(127);
});
child.on('exit', code => process.exit(code ?? 1));
