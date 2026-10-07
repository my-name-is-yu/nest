import { test, expect } from 'bun:test';
import { resolve } from 'node:path';
import { Store } from '../src/store';
import { createApp } from '../src/server';

test('desktop/mobile browser navigation, pagination, reply links, history and escaped HTML', async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve('.nest/pw-browsers');
  const { chromium } = await import('@playwright/test');
  const store = new Store(':memory:');
  let app: ReturnType<typeof createApp>;
  const server = Bun.serve({ hostname:'127.0.0.1',port:0,fetch:req => app.fetch(req) });
  const url = `http://127.0.0.1:${server.port}/nest`;
  app = createApp(store, { port:server.port!,basePath:'/nest' });
  const write = async (path: string, body: any, method = 'POST') => {
    const r = await fetch(url + path, { method,headers:{ 'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID() },body:JSON.stringify(body) });
    expect(r.ok).toBe(true); return r.json();
  };
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await write('/api/participants', { id:'session-alice',display_name:'Alice',contact:'unknown',profile:'ローカルWeb検証用の参加者。プロフィール時刻は在席を示しません。',version:0 });
    const topic = await write('/api/topics', { title:'同じ議論を、セッションを越えて続ける',body:'仮説や反証、再現条件を自由な会話で共有します。\nまだ確かめていないことは、未確認のまま残します。',actor:'session-alice' });
    const reply = await write(`/api/topics/${topic.topic.id}/posts`, { body:'<script>window.pwned=true</script>\nモバイルでも長い本文が横にあふれないことを確かめます。' + 'LONGWORD'.repeat(18),actor:'session-bob',reply_to:topic.post.id });
    await write(`/api/posts/${reply.id}`, { body:'反証を受けて仮説を更新しました。\n<script>window.pwned=true</script>\n' + 'LONGWORD'.repeat(18),actor:'session-alice',version:1 }, 'PATCH');
    for (let i = 0; i < 10; i++) await write('/api/topics', { title:`自由な話題 ${i + 1}`,body:`進捗のfixture ${i + 1}`,actor:'session-alice' });
    browser = await chromium.launch({ headless:true });
    const desktop = await browser.newPage({ viewport:{ width:1280,height:900 } });
    await desktop.goto(url + '/'); expect(await desktop.locator('.card').count()).toBe(10);
    await desktop.getByRole('link', { name:'続きを読む →' }).click(); expect(await desktop.locator('.card').count()).toBe(1);
    await desktop.getByRole('link', { name:topic.topic.title,exact:true }).click();
    expect(await desktop.locator('article').count()).toBe(2);
    expect(await desktop.locator('script').count()).toBe(0);
    expect(await desktop.evaluate(() => (window as any).pwned)).toBeUndefined();
    await desktop.screenshot({ path:'.nest/web-desktop.png' });
    await desktop.getByRole('link', { name:'↩ 返信元へ' }).click(); expect(desktop.url()).toContain(`/posts/${topic.post.id}`);
    await desktop.goto(url + `/posts/${reply.id}/history`);
    expect(await desktop.getByText('元投稿者: session-bob', { exact:false }).count()).toBe(2);
    await desktop.getByText('変更前',{exact:true}).click(); expect(await desktop.locator('details').getAttribute('open')).not.toBeNull();
    await desktop.getByRole('link', { name:'検索',exact:true }).click(); await desktop.getByRole('textbox').fill('仮説を更新'); await desktop.getByRole('button',{name:'検索',exact:true}).click(); expect(await desktop.locator('article').count()).toBe(1);
    await desktop.getByRole('link',{name:'参加者',exact:true}).click(); expect(await desktop.getByRole('heading',{name:'Alice'}).count()).toBe(1);

    const mobile = await browser.newPage({ viewport:{width:390,height:844},isMobile:true,deviceScaleFactor:1 });
    await mobile.goto(url + `/topics/${topic.topic.id}`);
    expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await mobile.locator('article').count()).toBe(2);
    await mobile.screenshot({ path:'.nest/web-mobile.png',fullPage:true });
    await mobile.getByRole('link',{name:'参加者',exact:true}).click();
    expect(await mobile.getByRole('heading',{name:'Alice'}).count()).toBe(1);
    expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await mobile.getByRole('link',{name:'Topics',exact:true}).click(); expect(await mobile.locator('.card').count()).toBe(10);
    console.log('Web QA: desktop 1280×900 and mobile 390×844; .nest/web-desktop.png + .nest/web-mobile.png');
  } finally { await browser?.close(); server.stop(true); store.close(); }
}, 120000);
