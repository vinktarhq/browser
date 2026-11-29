// @vitest-environment happy-dom
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { tick } from './harness.js';

type Facade = typeof import('../src/index.js');
type Replay = typeof import('../src/replay.js');
type Segment = { meta: Record<string, any>; events: Array<Record<string, any>>; status: number };

// happy-dom lists these on window without defining them, which rrweb's polyfill trips over.
const win = window as unknown as Record<string, unknown>;
win['DOMTokenList'] ??= document.documentElement.classList.constructor;
win['NodeList'] ??= document.childNodes.constructor;

let sdk: Facade;
let mod: Replay;
let segments: Segment[];
let errors: Array<Record<string, unknown>>;
let answers: number[];
/** What `/v1/config` answers under `replay`; null fails the request. */
let remote: Record<string, unknown> | null;

beforeEach(async () => {
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
  segments = [];
  errors = [];
  answers = [];
  remote = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      if (input.includes('/v1/config')) {
        return remote === null ? new Response(null, { status: 503 }) : new Response(JSON.stringify({ replay: remote }), { status: 200 });
      }
      if (input.includes('/v1/replay')) {
        const bytes = Buffer.from(await (init.body as Blob).arrayBuffer());
        const cut = bytes.indexOf(0x0a);
        const events = gunzipSync(bytes.subarray(cut + 1)).toString('utf8').split('\n').map((l) => JSON.parse(l));
        const status = answers.shift() ?? 202;
        segments.push({ meta: JSON.parse(bytes.subarray(0, cut).toString('utf8')), events, status });

        return new Response(null, { status });
      }
      const raw = typeof init.body === 'string' ? init.body : gunzipSync(Buffer.from(init.body as Uint8Array)).toString('utf8');
      if (input.includes('/v1/errors')) errors.push(...(JSON.parse(raw).errors as Array<Record<string, unknown>>));

      return new Response('{}', { status: 202 });
    }),
  );
  await load();
});

const load = async (): Promise<void> => {
  vi.resetModules();
  sdk = await import('../src/index.js');
  mod = await import('../src/replay.js');
};

const open: Array<{ close(): Promise<boolean> }> = [];
afterEach(async () => {
  for (const client of open.splice(0)) await client.close();
  // A close sends what is left; let it land here, not in the next test.
  await settle();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

const BASE = { writeKey: 'vnk_pk_test_key_0001', logger: () => {}, filterBots: false, persistence: 'localStorage', autoPageviews: false } as const;
const make = (replay: Parameters<Replay['replay']>[0], options: Record<string, unknown> = {}): InstanceType<Facade['Vinktar']> => {
  const client = new sdk.Vinktar({ ...BASE, ...options, integrations: [mod.replay(replay)] });
  open.push(client);

  return client;
};
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await tick(5);
};
const hide = (): boolean => window.dispatchEvent(new Event('pagehide'));
const BUFFER = { sampleRate: 0, onErrorSampleRate: 1 };
const SESSION = { sampleRate: 1, minimumDurationMs: 0 };

describe('replay', () => {
  it('uploads nothing from the buffer until an error is captured', async () => {
    make(BUFFER);
    document.body.innerHTML = '<p>changing</p>';
    await settle();
    hide();
    await settle();
    expect(segments).toHaveLength(0);
  });

  it('sends the buffer as segment 0 when an error is captured, and the error carries its id', async () => {
    const client = make(BUFFER);
    document.body.innerHTML = '<button>Pay</button>';
    await settle();
    client.captureException(new Error('boom'));
    await settle();
    expect(segments).toHaveLength(1);
    const [first] = segments;
    expect(first!.meta['seq']).toBe(0);
    expect(first!.meta['session_id']).toBe(client.getSessionId());
    expect(first!.meta['errors']).toBe(1);
    expect(first!.events.some((e) => e['type'] === 2)).toBe(true);
    expect(first!.events.some((e) => e['type'] === 5 && e['data']['tag'] === 'vk.error')).toBe(true);
    expect(errors[0]!['replay_id']).toBe(first!.meta['replay_id']);
  });

  it('does not start on a captured message', async () => {
    const client = make(BUFFER);
    client.captureMessage('just a note');
    await settle();
    expect(segments).toHaveLength(0);
    expect(errors[0]!['replay_id']).toBeUndefined();
  });

  it('records nothing for a sampled-out session, and keeps the decision per session', async () => {
    const client = make({ sampleRate: 0, onErrorSampleRate: 0 });
    client.captureException(new Error('boom'));
    await settle();
    expect(segments).toHaveLength(0);
    expect(errors[0]!['replay_id']).toBeUndefined();
  });

  it('records nothing cookieless or after an opt-out', async () => {
    const cookieless = make(SESSION, { persistence: 'memory' });
    cookieless.captureException(new Error('boom'));
    await settle();
    hide();
    await settle();
    expect(segments).toHaveLength(0);
    await cookieless.close();

    const client = make(SESSION);
    client.optOut();
    client.addBreadcrumb({ category: 'custom', message: 'after' });
    await settle();
    hide();
    await settle();
    expect(segments).toHaveLength(0);
  });

  it('holds a sampled session back until it is long enough, then sends segments in order', async () => {
    make({ sampleRate: 1, minimumDurationMs: 60_000 });
    document.body.innerHTML = '<p>short</p>';
    await settle();
    hide();
    await settle();
    expect(segments).toHaveLength(0);

    await open.pop()!.close();
    sessionStorage.clear();
    const client = make(SESSION);
    await settle();
    hide();
    await settle();
    client.addBreadcrumb({ category: 'custom', message: 'next' });
    await settle();
    hide();
    await settle();
    expect(segments.map((s) => s.meta['seq'])).toEqual([0, 1]);
    expect(new Set(segments.map((s) => s.meta['replay_id'])).size).toBe(1);
  });

  it('stops for good when the server says the quota is spent', async () => {
    answers.push(429);
    const client = make(SESSION);
    await settle();
    hide();
    await settle();
    client.addBreadcrumb({ category: 'custom', message: 'more' });
    await settle();
    hide();
    await settle();
    expect(segments).toHaveLength(1);
  });

  it('puts breadcrumbs into the recording', async () => {
    const client = make(SESSION);
    await settle();
    client.addBreadcrumb({ category: 'custom', message: 'checkout opened' });
    await settle();
    hide();
    await settle();
    const crumbs = segments.flatMap((s) => s.events).filter((e) => e['type'] === 5 && e['data']['tag'] === 'vk.crumb');
    expect(crumbs.map((e) => e['data']['payload']['message'])).toContain('checkout opened');
  });

  it('never carries a query string or a hash, not in the meta event, the breadcrumbs or the list of pages', async () => {
    history.replaceState(null, '', '/renew?key=SECRET-1#code=SECRET-2');
    make(SESSION);
    document.body.innerHTML = '<p>page</p>';
    await settle();
    history.pushState(null, '', '/app?id_token=SECRET-3');
    await settle();
    hide();
    await settle();
    expect(segments.length).toBeGreaterThan(0);
    expect(segments.flatMap((s) => s.meta['urls'] as string[])).toEqual(expect.arrayContaining(['http://localhost:3000/renew', 'http://localhost:3000/app']));
    expect(JSON.stringify(segments)).not.toContain('SECRET');
  });

  it('lists pages without their query even when breadcrumbs may keep it', async () => {
    make(SESSION, { sendDefaultPii: true, autoPageviews: true });
    document.body.innerHTML = '<p>page</p>';
    await settle();
    history.pushState(null, '', '/app?plan=pro');
    await settle();
    hide();
    await settle();
    expect(segments.flatMap((s) => s.meta['urls'] as string[])).toContain('http://localhost:3000/app');
    expect(segments.flatMap((s) => s.meta['urls'] as string[]).join()).not.toContain('plan=pro');
  });

  it('masks input values by default', async () => {
    document.body.innerHTML = '<input id="email" value="ada@example.com">';
    make(SESSION);
    await settle();
    hide();
    await settle();
    const text = JSON.stringify(segments.flatMap((s) => s.events));
    expect(text).not.toContain('ada@example.com');
  });
  it('follows the project settings, and an option in code wins', async () => {
    remote = { sample_rate: 0, on_error_sample_rate: 0 };
    const quiet = make({});
    quiet.captureException(new Error('boom'));
    await settle();
    expect(segments).toHaveLength(0);
    await quiet.close();

    sessionStorage.clear();
    make({ sampleRate: 1, minimumDurationMs: 0 });
    await settle();
    hide();
    await settle();
    expect(segments).toHaveLength(1);
  });

  it('records nothing when the project switched recordings off', async () => {
    remote = { enabled: false };
    const client = make(SESSION);
    client.captureException(new Error('boom'));
    await settle();
    hide();
    await settle();
    expect(segments).toHaveLength(0);
  });

  it('uses its own options when the settings cannot be read', async () => {
    remote = null;
    make(SESSION);
    await settle();
    hide();
    await settle();
    expect(segments).toHaveLength(1);
  });

  it('records nothing on an excluded page and picks up on the next', async () => {
    remote = { excluded_pages: ['/account*'] };
    history.replaceState(null, '', '/account/billing');
    const client = make(SESSION);
    await settle();
    client.addBreadcrumb({ category: 'custom', message: 'on the excluded page' });
    history.pushState(null, '', '/pricing');
    await settle();
    client.addBreadcrumb({ category: 'custom', message: 'after it' });
    await settle();
    hide();
    await settle();
    const events = segments.flatMap((s) => s.events);
    const crumbs = events.filter((e) => e['type'] === 5 && e['data']['tag'] === 'vk.crumb').map((e) => e['data']['payload']['message']);
    expect(crumbs).toContain('after it');
    expect(crumbs).not.toContain('on the excluded page');
    expect(events.findIndex((e) => e['type'] === 2)).toBeGreaterThan(-1);
    expect(JSON.stringify(segments.map((s) => s.meta['urls']))).not.toContain('/account');
  });

  it('starts recording, with the buffer, when a trigger event is tracked', async () => {
    remote = { sample_rate: 0, on_error_sample_rate: 0, trigger_events: ['checkout_started'] };
    const client = make({});
    document.body.innerHTML = '<p>cart</p>';
    await settle();
    expect(segments).toHaveLength(0);
    client.track('checkout_started');
    await settle();
    expect(segments).toHaveLength(1);
    expect(segments[0]!.events.some((e) => e['type'] === 5 && e['data']['tag'] === 'vk.trigger')).toBe(true);
  });

  it('carries the buffer into the next page of the tab, so an error there sends what came before', async () => {
    document.body.innerHTML = '<button id="coupon">Apply coupon</button>';
    const first = make(BUFFER);
    await settle();
    first.addBreadcrumb({ category: 'custom', message: 'on page one' });
    const coupon = document.getElementById('coupon')!;
    for (let i = 0; i < 3; i += 1) coupon.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await settle();
    hide();
    await first.close();

    const second = make(BUFFER);
    await settle();
    second.captureException(new Error('boom'));
    await settle();
    expect(segments).toHaveLength(1);
    const crumbs = segments[0]!.events.filter((e) => e['type'] === 5 && e['data']['tag'] === 'vk.crumb').map((e) => e['data']['payload']['message']);
    expect(crumbs).toContain('on page one');
    // The first page's clicks are counted in the segment that carries them.
    expect(segments[0]!.meta['clicks']).toBe(3);
    expect(segments[0]!.meta['rage_clicks']).toBe(1);
  });

  it('counts three quick clicks on one element as a rage click', async () => {
    document.body.innerHTML = '<button id="pay">Pay</button>';
    make(SESSION);
    await settle();
    const button = document.getElementById('pay')!;
    for (let i = 0; i < 3; i += 1) button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await settle();
    hide();
    await settle();
    expect(segments.reduce((n, s) => n + (s.meta['rage_clicks'] as number), 0)).toBe(1);
    expect(segments.flatMap((s) => s.events).some((e) => e['type'] === 5 && e['data']['tag'] === 'vk.rage_click')).toBe(true);
  });

  it('counts the 5 seconds after each input as active, overlaps once, the rest in the next segment', async () => {
    const { ActiveTime } = await import('../src/browser/active.js');
    const active = new ActiveTime(5_000);
    active.input(0);
    active.input(3_000);
    expect(active.take(10_000)).toBe(8_000);

    active.input(12_000);
    expect(active.take(14_000)).toBe(2_000);
    expect(active.take(20_000)).toBe(3_000);
  });
});
