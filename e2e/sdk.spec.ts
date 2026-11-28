import { expect, test, type Page } from '@playwright/test';

import { startIngest, startSite, type Ingest, type Received, type Site } from './harness.js';

interface Global {
  track(name: string, properties?: object): void;
  identify(userId: string): void;
  reset(): void;
  flush(): Promise<boolean>;
  close(): Promise<boolean>;
  captureException(error: unknown): string;
  getDeviceId(): string;
  getUserId(): string | null;
}

let ingest: Ingest;
let site: Site;

test.beforeEach(async () => {
  ingest = await startIngest();
  site = await startSite(ingest.url, '', ingest);
});

test.afterEach(async () => {
  await site.close();
  await ingest.close();
});

async function open(page: Page, extra = '', attributes = ''): Promise<void> {
  if (extra !== '' || attributes !== '') {
    await site.close();
    site = await startSite(ingest.url, extra, ingest, attributes);
  }
  await page.goto(`${site.url}/`);
}

const PERSISTENT = 'data-persistence="localStorage"';

const events = (received: Received[]): Array<Record<string, unknown>> =>
  received.flatMap((r) => (r.body['batch'] as Array<Record<string, unknown>> | undefined) ?? []);

test('keeps the ids in a first-party cookie by default and sends them', async ({ page, context }) => {
  await open(page);
  const [first] = await ingest.waitFor((r) => r.length >= 1);
  const batch = first!.body['batch'] as Array<Record<string, unknown>>;
  const device = await page.evaluate(() => (window as unknown as { vinktar: Global }).vinktar.getDeviceId());
  expect(batch[0]!['name']).toBe('$pageview');
  expect(batch[0]!['device_id']).toBe(device);
  const cookies = await context.cookies();
  expect(cookies.some((c) => c.value.includes(device) && site.url.includes(c.domain))).toBe(true);
});

test('sends a cookieless pageview on load, cross-origin, without a preflight', async ({ page, context }) => {
  await open(page, '', 'data-persistence="memory"');
  const [first] = await ingest.waitFor((r) => r.length >= 1);
  expect(first!.path).toBe('/v1/batch');
  expect(first!.beacon).toBe(true); // the key in the query string
  expect(first!.headers['x-vinktar-key']).toBeUndefined();
  expect(first!.headers['origin']).toBe(site.url);
  expect(ingest.preflights()).toBe(0);
  const batch = first!.body['batch'] as Array<Record<string, unknown>>;
  expect(batch[0]!['name']).toBe('$pageview');
  expect(batch[0]!['device_id']).toBeUndefined();
  expect((batch[0]!['context'] as Record<string, unknown>)['$lib']).toBe('vinktar-browser');
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie])).toEqual([0, 0, '']);
  expect(await context.cookies()).toEqual([]);
});

test('compresses a large batch and the server can read it', async ({ page }) => {
  await open(page);
  await ingest.waitFor((r) => r.length >= 1);
  await page.evaluate(() => {
    const v = (window as unknown as { vinktar: Global }).vinktar;
    for (let i = 0; i < 10; i += 1) v.track('bulk', { text: 'x'.repeat(300), i });

    return v.flush();
  });
  const received = await ingest.waitFor((r) => r.some((x) => (x.body['batch'] as unknown[] | undefined)?.length === 10));
  const big = received.find((x) => (x.body['batch'] as unknown[] | undefined)?.length === 10)!;
  expect(big.headers['content-encoding']).toBe('gzip');
});

test('reports an uncaught error with crash-last frames and a click breadcrumb', async ({ page }) => {
  await open(page, `<script>document.getElementById('buy').addEventListener('click', function boom() { throw new TypeError('clicked and broke'); });</script>`);
  await ingest.waitFor((r) => r.length >= 1);
  await page.click('#buy');
  const received = await ingest.waitFor((r) => r.some((x) => x.path === '/v1/errors'));
  const error = (received.find((x) => x.path === '/v1/errors')!.body['errors'] as Array<Record<string, unknown>>)[0]!;
  expect(error['mechanism']).toEqual({ type: 'onerror', handled: false, synthetic: false });
  const [exception] = error['exceptions'] as Array<{ type: string; value: string; stack: Array<{ function?: string; col?: number; line: number }> }>;
  expect(exception!.type).toBe('TypeError');
  expect(exception!.value).toBe('clicked and broke');
  const crash = exception!.stack[exception!.stack.length - 1]!;
  expect(crash.function ?? '').toContain('boom');
  expect(crash.line).toBeGreaterThan(0);
  const crumbs = error['breadcrumbs'] as Array<{ category: string; message: string }>;
  expect(crumbs.some((c) => c.category === 'ui.click' && c.message.includes('button#buy'))).toBe(true);
});

test('delivers what is queued, and the time on the page, when the page is closed', async ({ page, context }) => {
  await open(page);
  await ingest.waitFor((r) => r.length >= 1);
  await page.evaluate(() => {
    (window as unknown as { vinktar: Global }).vinktar.track('last words');
  });
  await page.waitForTimeout(200);
  await page.close();
  const received = await ingest.waitFor((r) => events(r).some((e) => e['name'] === 'last words') && events(r).some((e) => e['name'] === '$engagement'));
  const pageview = events(received).find((e) => e['name'] === '$pageview')!;
  const engagement = events(received).find((e) => e['name'] === '$engagement')!['payload'] as Record<string, unknown>;
  expect(engagement['$pageview_id']).toBe(pageview['event_id']);
  expect(engagement['$engaged_ms']).toBeGreaterThan(0);
  expect(events(received).filter((e) => e['name'] === 'last words')).toHaveLength(1);
  await context.close();
});

test('scrubs a secret out of an error message', async ({ page }) => {
  await open(page);
  await ingest.waitFor((r) => r.length >= 1);
  await page.evaluate(() => {
    (window as unknown as { vinktar: Global }).vinktar.captureException(new Error('key sk_live_abcdefghijklmnop leaked'));
  });
  const received = await ingest.waitFor((r) => r.some((x) => x.path === '/v1/errors'));
  const error = (received.find((x) => x.path === '/v1/errors')!.body['errors'] as Array<Record<string, unknown>>)[0]!;
  expect((error['exceptions'] as Array<{ value: string }>)[0]!.value).toBe('key [Filtered] leaked');
});

test('one pageview per real navigation in a single-page app', async ({ page }) => {
  await open(page);
  await ingest.waitFor((r) => r.length >= 1);
  await page.evaluate(async () => {
    history.replaceState({ a: 1 }, '', location.pathname);
    history.replaceState({ a: 2 }, '', location.pathname + '?tab=2');
    history.pushState({}, '', '/settings');
    await (window as unknown as { vinktar: Global }).vinktar.flush();
  });
  const received = await ingest.waitFor((r) => events(r).filter((e) => e['name'] === '$pageview').length >= 2);
  const views = events(received).filter((e) => e['name'] === '$pageview');
  expect(views).toHaveLength(2);
  expect((views[1]!['payload'] as Record<string, unknown>)['$navigation_type']).toBe('pushState');
});

test('keeps a batch the server did not store and sends it after a reload', async ({ page }) => {
  ingest.respond({ status: 503, body: { error: 'storage_unavailable' }, headers: { 'Retry-After': '10' } });
  await open(page, '', PERSISTENT);
  const [refused] = await ingest.waitFor((r) => r.length >= 1);
  expect(refused!.status).toBe(503);
  const lost = (refused!.body['batch'] as Array<{ event_id: string }>)[0]!.event_id;

  await page.reload();
  const received = await ingest.waitFor((r) => r.some((x) => x.status === 202 && events([x]).some((e) => e['event_id'] === lost)));
  // Sent again with the id and timestamp it was captured with. It may arrive more than once (the
  // unload send on reload cannot report back before the page is gone), and the server
  // deduplicates exactly those copies.
  const copies = events(received.filter((x) => x.status === 202)).filter((e) => e['event_id'] === lost);
  expect(copies.length).toBeGreaterThanOrEqual(1);
  const original = (refused!.body['batch'] as Array<Record<string, unknown>>)[0]!;
  for (const copy of copies) expect(copy['timestamp']).toBe(original['timestamp']);
});

test('a logout in one tab is adopted by the other tabs', async ({ context }) => {
  await site.close();
  site = await startSite(ingest.url, '', ingest, PERSISTENT);
  const first = await context.newPage();
  const second = await context.newPage();
  await first.goto(`${site.url}/`);
  await second.goto(`${site.url}/`);
  await ingest.waitFor((r) => events(r).filter((e) => e['name'] === '$pageview').length >= 2);

  const sdk = (page: Page) => ({
    identify: (id: string) => page.evaluate((u) => (window as unknown as { vinktar: Global }).vinktar.identify(u), id),
    reset: () => page.evaluate(() => (window as unknown as { vinktar: Global }).vinktar.reset()),
    device: () => page.evaluate(() => (window as unknown as { vinktar: Global }).vinktar.getDeviceId()),
    user: () => page.evaluate(() => (window as unknown as { vinktar: Global }).vinktar.getUserId()),
  });

  await sdk(first).identify('alice');
  await expect.poll(() => sdk(second).user()).toBe('alice');

  await sdk(first).reset();
  const rotated = await sdk(first).device();
  await expect.poll(() => sdk(second).device()).toBe(rotated);
  expect(await sdk(second).user()).toBeNull();
});

test('close resolves with whether the last delivery was accepted', async ({ page }) => {
  await open(page, '', PERSISTENT);
  await ingest.waitFor((r) => r.length >= 1);
  ingest.respond({ status: 503, body: { error: 'storage_unavailable' }, headers: { 'Retry-After': '10' } });
  const refused = await page.evaluate(() => {
    const v = (window as unknown as { vinktar: Global }).vinktar;
    v.track('not stored');

    return v.close();
  });
  expect(refused).toBe(false);

  await page.reload();
  await ingest.waitFor((r) => r.filter((x) => x.status === 202).length >= 2);
  const accepted = await page.evaluate(() => {
    const v = (window as unknown as { vinktar: Global }).vinktar;
    v.track('stored');

    return v.close();
  });
  expect(accepted).toBe(true);
});

test.describe('replay', () => {
  const REPLAY = `${PERSISTENT} data-replay data-replay-sample-rate="0"`;
  const replays = (received: Received[]): Array<{ meta: Record<string, any>; events: Array<Record<string, any>> }> =>
    received.filter((r) => r.path === '/v1/replay').map((r) => r.body as never);

  test('sends the minute before an error, masked, and links the error to it', async ({ page }) => {
    await open(page, '<input id="card" value="4242 4242 4242 4242"><button id="fail" onclick="throw new Error(\'checkout broke\')">Pay</button>', REPLAY);
    await page.waitForFunction(() => (window as unknown as { __vinktar_client__?: unknown }).__vinktar_client__ !== undefined);
    await page.waitForTimeout(500);
    expect(replays(ingest.received)).toHaveLength(0);
    await page.click('#fail');
    const received = await ingest.waitFor((r) => replays(r).length >= 1 && r.some((x) => x.path === '/v1/errors'));
    const [segment] = replays(received);
    expect(segment!.meta['seq']).toBe(0);
    expect(segment!.events.some((e) => e['type'] === 2)).toBe(true);
    expect(JSON.stringify(segment!.events)).not.toContain('4242 4242');
    const error = received.find((x) => x.path === '/v1/errors')!.body['errors'] as Array<Record<string, unknown>>;
    expect(error[0]!['replay_id']).toBe(segment!.meta['replay_id']);
  });

  test('carries the buffer across a reload, so an error on the next page sends what came before', async ({ page }) => {
    await open(page, '<p id="note">loaded</p><button id="fail" onclick="throw new Error(\'second page broke\')">Pay</button>', REPLAY);
    await page.waitForFunction(() => (window as unknown as { __vinktar_client__?: unknown }).__vinktar_client__ !== undefined);
    await page.waitForTimeout(500);
    await page.evaluate(() => {
      document.getElementById('note')!.textContent = 'seen on the first page';
    });
    await page.waitForTimeout(300);
    await page.reload();
    await page.waitForFunction(() => (window as unknown as { __vinktar_client__?: unknown }).__vinktar_client__ !== undefined);
    await page.waitForTimeout(500);
    await page.click('#fail');
    const received = await ingest.waitFor((r) => replays(r).length >= 1);
    expect(JSON.stringify(replays(received)[0]!.events)).toContain('seen on the first page');
  });

  test('counts a click the page never answers as a dead click', async ({ page }) => {
    await open(page, '<button id="noop">Does nothing</button>', `${PERSISTENT} data-replay data-replay-sample-rate="1"`);
    await page.waitForFunction(() => (window as unknown as { __vinktar_client__?: unknown }).__vinktar_client__ !== undefined);
    await page.waitForTimeout(500);
    await page.click('#noop');
    await page.waitForTimeout(7_500);
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    const received = await ingest.waitFor((r) => replays(r).reduce((n, s) => n + (s.meta['dead_clicks'] ?? 0), 0) >= 1, 10_000);
    const custom = replays(received).flatMap((s) => s.events).filter((e) => e['type'] === 5 && e['data']['tag'] === 'vk.dead_click');
    expect(custom[0]!['data']['payload']['selector']).toBe('button#noop');
  });

  test('stops rather than record a storm of DOM changes', async ({ page }) => {
    await open(page, '', `${PERSISTENT} data-replay data-replay-sample-rate="1"`);
    await page.waitForFunction(() => (window as unknown as { __vinktar_client__?: unknown }).__vinktar_client__ !== undefined);
    await page.waitForTimeout(6_000);
    await page.evaluate(() => {
      const box = document.createElement('div');
      for (let i = 0; i < 10_001; i += 1) box.appendChild(document.createElement('i'));
      document.body.appendChild(box);
    });
    await page.waitForTimeout(500);
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await page.waitForTimeout(1_000);
    const added = replays(ingest.received).flatMap((s) => s.events).filter((e) => e['type'] === 3 && e['data']['source'] === 0);
    expect(added.every((e) => (e['data']['adds']?.length ?? 0) <= 10_000)).toBe(true);
  });
});
