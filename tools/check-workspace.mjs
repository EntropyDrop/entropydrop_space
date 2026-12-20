// Report all independent checks, even when the first one fails. Run serially
// to avoid starving the compiler/worker timing tests on smaller machines.
import { spawnSync } from 'node:child_process';

const failures = [];
for (const [task, workspace] of [
  ['check:english'], ['check', '@entropydrop/space-engine'],
  ...['typecheck', 'check:docs', 'test:app', 'build'].map(name => [name, '@entropydrop/space']),
  ['check:server'],
]) {
  const args = ['run', task];
  if (workspace) args.push('--workspace', workspace);
  const result = spawnSync(process.execPath, [process.env.npm_execpath, ...args], { stdio: 'inherit' });
  if (result.signal) process.exit(1);
  if (result.error) throw result.error;
  if (result.status !== 0) failures.push(args.join(' '));
}
if (failures.length) {
  console.error('Failed checks', failures);
  process.exitCode = 1;
}
