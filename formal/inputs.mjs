import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = fileURLToPath(new URL('.', import.meta.url));
export const jarSha = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88';
export const modes = ['risk', 'fixed', 'base', 'split', 'cas'];
export const checks = ['NoStuck', 'NoOversell', 'NonNegative', 'Conservation'];
export const hashes = {
  risk: 'ce86129b847a8cd79c5e59c824a9dca0740b44285624a0df6d39619189c08316',
  fixed: '1335d10b9e653ba6a2d3e4a9a328f8f3508da7ca3f4cf3d03e7e495f57d506ec',
  base: '590eca2e4c58d971dcffce5e86f4c5ffe483a761ac5f4680c1360f5a40c1f5fc',
  memory: '00b51abb0245872d6bcce05f5ebd01d5f0b09b6bf9a178f67d49db772492dd54',
  atomic: '1b7de9266fc5962237b245060956f24a7c5e8349f22130da2a03b5dede387a08'
};
export const revisions = {
  risk:'6443a500a81ebd0910fae8282364efbf1116a556',
  fixed:'a82bf1a6eed8163484b335fca3a3ca2a6eeef16f',
  base:'dba4fc46132dd85853a1764fcc5cf7c553ce01b1'
};
export const paths = {
  reserve:'src/inventory/reserve.mjs',
  memory:'src/inventory/memory.mjs',
  atomic:'examples/lens-atomic.mjs'
};
export function requireFact(ok, why) { if (!ok) throw Error('SharedLimit · ' + why); }
export const sha = value => createHash('sha256').update(value).digest('hex');
export const read = file => readFileSync(join(here, file), 'utf8').replaceAll('\r\n','\n');
export function specInput(mode) {
  requireFact(modes.includes(mode), 'unknown policy');
  const spec = read('spec/SharedLimit.tla');
  const config = read('spec/' + mode + '.cfg');
  requireFact(config.includes('Policy = "' + mode + '"') && config.includes('Initial = 1') &&
    config.endsWith('INVARIANTS ' + checks.join(' ') + '\n'), 'unexpected configuration');
  const configs = Object.fromEntries(checks.map(key => [key, config.replace(/^INVARIANTS .+$/m, 'INVARIANT ' + key)]));
  return { spec, config, configs, inputs: {
    model: sha(spec), config: sha(config),
    ...Object.fromEntries(checks.map(key => [key, sha(configs[key])]))
  } };
}
