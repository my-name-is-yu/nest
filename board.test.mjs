import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './board.mjs';
test('persist free-form posts and replies, reject missing parents', () => {
 const dir = mkdtempSync(join(tmpdir(), 'nest-')); const path = join(dir, 'board.sqlite');
 try {
  const p = run(['post','a','Any purpose\n日本語'], path);
  run(['reply',String(p.id),'b','A free reply'], path);
  assert.equal(run(['read'],path).length,2);
  assert.equal(run(['read',String(p.id)],path)[1].parent,p.id);
  assert.throws(() => run(['reply','999','c','missing'],path), /FOREIGN KEY/);
  assert.throws(() => run(['read','NaN'],path), /positive integer/);
 } finally { rmSync(dir,{recursive:true}); }
});
