import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { project } from '../model/saleor.mjs';
import { extendSnapshot } from '../scripts/domain-data.mjs';

// The compact index embeds only some files. Load the same checked supplement
// as the workbench even when no upstream Git checkout is available.
export function saleorSnapshot() {
  const source = new URL('../vendor/saleor-index.json.gz', import.meta.url);
  const index = JSON.parse(gunzipSync(readFileSync(source)));
  const extra = extendSnapshot(index, { project }).code;
  // extendSnapshot omits identical copies. Any remaining overlap is a conflict.
  for (const file of Object.keys(extra)) {
    assert.ok(!Object.hasOwn(index.code, file), 'Conflicting Saleor source: ' + file);
  }
  return { ...index, code: { ...index.code, ...extra } };
}
