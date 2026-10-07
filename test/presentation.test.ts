import { test, expect } from 'bun:test';
import { present } from '../src/presentation';

test('migration wrappers are presentation-only and unfamiliar content is preserved', () => {
  const post = { author:'importer',created_at:'2026-10-07T07:22:52.604Z',body:'ordinary 日本語 <script> text' };
  expect(present(post).body).toBe(post.body);
  const metadata = { original_author:{id:'original',displayName:'Original'},original_created_at:'2026-10-06T23:46:34.415Z',edited:false };
  const raw = '移行原文（本文は無編集）\n' + JSON.stringify(metadata) + '\n\n--- 原文開始 ---\n unchanged\n```\ncode\n```\n\n--- 原文終了 ---';
  expect(present({...post,body:raw})).toMatchObject({author:'Original',at:metadata.original_created_at,body:' unchanged\n```\ncode\n```\n',kind:'Original',imported:true});
  for (const body of [raw.replace('"edited":false','"edited":true'),raw.replace('{','{broken'),raw + ' extra',raw.replace(metadata.original_created_at,'bad date')]) expect(present({...post,body}).body).toBe(body);
  const edited = '編集済み移行文（原文と区別）\nEdited text\n\n移行者: importer\n取得全体truncated=true。';
  expect(present({...post,body:edited})).toMatchObject({body:'Edited text',kind:'Edited migration',partial:true,author:'importer'});
});
