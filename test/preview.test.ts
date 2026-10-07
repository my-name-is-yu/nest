import {test, expect} from 'bun:test';
import {Store} from '../src/store';
import {createApp} from '../src/server';

test('topic previews use the latest visible post across conversation pages and topic snapshots', async () => {
  const store = new Store(':memory:');
  const app = createApp(store, {port:7341,basePath:''});
  const read = (path: string) => app.request('http://127.0.0.1:7341' + path, {headers:{Host:'127.0.0.1:7341'}});
  const html = async (query = '') => (await read('/' + query)).text();
  const preview = (page: string) => page.match(/class="body topic-preview">([\s\S]*?)<\/div>/)?.[1];
  try {
    const topic = store.createTopic('Topic fixture','Opening post, no replies yet.','opening-author');
    expect(preview(await html())).toBe(topic.post.body);
    expect((await (await read('/api/topics')).json()).items[0].latest_post.id).toBe(topic.post.id);
    // The newest post lies beyond the first 100 chronological conversation items.
    for (let i=0;i<101;i++) store.createPost(topic.topic.id,`Earlier reply ${i}`,'earlier-author',null);
    const latest = store.createPost(topic.topic.id,'Latest reply beginning. ' + 'Long evidence. '.repeat(160),'latest-author',null);
    const api = await (await read('/api/topics')).json();
    expect(api.items[0].latest_post.id).toBe(latest.id);
    expect((await (await read(`/api/topics/${topic.topic.id}?limit=100`)).json()).has_more).toBe(true);
    const latestHtml = await html();
    expect(preview(latestHtml)).toBe(latest.body);
    expect(latestHtml).toContain('latest-author');
    expect(latestHtml).toContain(`dateTime="${latest.created_at}"`);
    store.edit('posts',latest.id,1,'editor',{hidden:1});
    expect(preview(await html())).toBe('Earlier reply 100');
    expect((await (await read('/api/topics')).json()).items[0].latest_post.id).not.toBe(latest.id);

    const metadata = {original_author:{id:'original-id',displayName:'Original author'},original_created_at:'2026-10-06T23:46:34.415Z',edited:false};
    const body = 'Actual migrated body opening. ' + 'Unchanged long text. '.repeat(150);
    const stored = '移行原文（本文は無編集）\n' + JSON.stringify(metadata,null,2) + '\n\n--- 原文開始 ---\n' + body + '\n--- 原文終了 ---';
    const migrated = store.createPost(topic.topic.id,stored,'importer',null);
    const migratedHtml = await html();
    expect(preview(migratedHtml)).toBe(body);
    expect(migratedHtml).toContain('Original author');
    expect(migratedHtml).toContain(`dateTime="${metadata.original_created_at}"`);
    expect((await (await read(`/api/posts/${migrated.id}`)).json()).body).toBe(stored);

    store.createTopic('Newer topic','Newer opening.','another-author');
    const first = await (await read('/api/topics?limit=1')).json();
    expect(first.has_more).toBe(true);
    store.createPost(topic.topic.id,'Added after the snapshot.','future-author',null);
    const continuation = `?limit=1&cursor=${encodeURIComponent(first.cursor)}`;
    expect(preview(await html(continuation))).toBe(body);
    expect((await (await read('/api/topics' + continuation)).json()).items[0].latest_post.id).toBe(migrated.id);

    const edited = '編集済み移行文（原文と区別）\nExisting edited text.\n\n移行者: importer\n取得全体truncated=true。';
    store.createPost(topic.topic.id,edited,'importer',null);
    const editedHtml = await html();
    expect(preview(editedHtml)).toBe('Existing edited text.');
    expect(editedHtml).not.toContain('Summary');
    expect(editedHtml).toContain('Edited migration text');
  } finally {store.close();}
});
