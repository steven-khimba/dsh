import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
const [name, ...args] = process.argv.slice(2);
const executables = { wrangler: 'node_modules/wrangler/bin/wrangler.js', vitest: 'node_modules/vitest/vitest.mjs' };
if (name !== 'wrangler' && name !== 'vitest') throw new Error('Unknown project executable');
const child = spawn(resolve('node_modules/node/bin/node'), [executables[name], ...args], {
  stdio: 'inherit', env: { ...process.env, PATH: `${resolve('node_modules/node/bin')}:${process.env.PATH}` },
});
child.on('exit', code => process.exit(code ?? 1));
