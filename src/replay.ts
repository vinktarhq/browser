import { record } from '@rrweb/record';

import { natives } from './browser/natives.js';
import { ActiveTime } from './browser/active.js';
import { uuidv7 } from './core/ids.js';
import { isObject } from './core/guard.js';
import { sampled } from './core/sampling.js';
import type { HostContext, Integration, IntegrationHost } from './types.js';
import { VERSION } from './version.js';

/**
 * Session replay: the page as the visitor saw it, recorded as its DOM and the changes to it
 * (rrweb), never as video, and sent to `/v1/replay` a segment at a time.
 *
 * A session is recorded from its first page view when it falls in `sampleRate`. Any other session
 * keeps the last minute in memory and sends it only when an error is captured, then goes on
 * recording; that error carries the recording's `replay_id`, and so does a session that tracks one of
 * the project's trigger events. Nothing is recorded for a visitor who is cookieless, has not answered
 * an on_reject banner, or opted out.
 *
 * The project's recording settings (`/v1/config`, set in Vinktar) are read once per page load before
 * anything is recorded; an option passed here wins over the same setting.
 *
 *     import { init } from '@vinktarhq/browser';
 *     import { replay } from '@vinktarhq/browser/replay';
 *     init({ writeKey, integrations: [replay()] });
 */
export interface ReplayOptions {
  /** Share of sessions recorded from the start, 0 to 1. Default 1. */
  sampleRate?: number;
  /** Share of the other sessions that start recording on an error, with the minute before it. Default 1. */
  onErrorSampleRate?: number;
  /** A recording shorter than this is never sent, unless an error started it. Default 5000. */
  minimumDurationMs?: number;
  /** Mask every input's value. Passwords are always masked. Default true. */
  maskAllInputs?: boolean;
  /** Mask all text on the page; `vk-unmask` shows an element again. Default false. */
  maskAllText?: boolean;
  /** Elements recorded as an empty box of the same size, besides `.vk-block` and `[data-vk-block]`. */
  blockSelector?: string;
  /** Elements whose text is masked, besides `.vk-mask` and `[data-vk-mask]`. */
  maskTextSelector?: string;
}

/** rrweb's numbers for what it emits. */
const META = 4;
const FULL = 2;
const INCREMENTAL = 3;
const MUTATION = 0;
const MOUSE = 2;
const SCROLL = 3;
const INPUT = 5;
const TOUCH = 6;
const CLICK = 2;

const BUFFER_CHECKOUT_MS = 60_000;
const SESSION_CHECKOUT_MS = 5 * 60_000;
const FLUSH_MS = 5_000;
const SEGMENT_BYTES = 1024 * 1024;
const MAX_UNSENT_BYTES = 20 * 1024 * 1024;
const MAX_MUTATIONS = 10_000;
const IDLE_MS = 5 * 60_000;
const ACTIVE_WINDOW_MS = 5_000;
const MAX_URLS = 25;
const MAX_URL_BYTES = 2048;
const STATE_KEY = 'vk_replay';
const PARKED_KEY = 'vk_replay_buffer';
/** What a buffer may carry into the next page of the tab; a larger one starts that page empty. */
const PARK_BYTES = 1024 * 1024;
const CONFIG_TIMEOUT_MS = 3_000;
const RAGE_CLICKS = 3;
const RAGE_MS = 1_000;
const DEAD_MS = 7_000;
const ACTIONABLE = 'a,button,[role=button],input[type=submit],input[type=button],input[type=image],input[type=reset]';

type Mode = 'buffer' | 'session';
type RrwebEvent = { type: number; timestamp: number; data?: Record<string, any> };
interface Stored { s: string; id: string; seq: number; t: number; m: Mode }
/** `/v1/config`'s `replay` block, as the server sends it. */
interface Remote { enabled?: unknown; sample_rate?: unknown; on_error_sample_rate?: unknown; minimum_duration_ms?: unknown; mask_all_text?: unknown; excluded_pages?: unknown; trigger_events?: unknown }

export function replay(options: ReplayOptions = {}): Integration {
  return {
    name: 'replay',
    setup(host: IntegrationHost) {
      if (natives.document === undefined || natives.CompressionStream === undefined) {
        host.logger.debug('replay needs a page and CompressionStream; not recording');

        return;
      }
      const recorder = new Recorder(host, options);
      void recorder.start();

      return () => recorder.end();
    },
  };
}

/** An address up to its query string or hash, which can hold a token. */
const withoutQuery = (href: string): string => href.split(/[?#]/, 1)[0] ?? '';

class Recorder {
  private mode: Mode | null = null;
  private stopRecording: (() => void) | undefined;
  private stopped = false;
  private context!: HostContext;
  private id = '';
  private seq = 0;
  private startedAt = 0;
  private lines: string[] = [];
  private bytes = 0;
  private unsent = 0;
  private sending: Promise<void> = Promise.resolve();
  private clicks = 0;
  private keys = 0;
  private errors = 0;
  private rage = 0;
  private dead = 0;
  private active = new ActiveTime(ACTIVE_WINDOW_MS);
  private lastInput = 0;
  private ready = false;
  private disabled = false;
  private errorAllowed = false;
  private maskAllText = false;
  private excludedPages: RegExp[] = [];
  private triggers: string[] = [];
  private excluded = false;
  private streak: { target: EventTarget | null; first: number; n: number } | null = null;
  private deadAt = 0;
  private paused = false;
  private urls: string[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly onHide = (event: Event): void => {
    if (event.type === 'pagehide' || natives.document?.visibilityState === 'hidden') void this.flush();
  };
  /** Buffer mode: the next page of this tab and session picks the buffer up, so an error there sends this page's last seconds. */
  private readonly onPark = (): void => {
    if (this.mode !== 'buffer' || this.bytes === 0 || this.bytes > PARK_BYTES) return;
    try {
      natives.window?.sessionStorage.setItem(PARKED_KEY, JSON.stringify({ s: this.context.sessionId, id: this.id, lines: this.lines, n: [this.clicks, this.keys, this.errors, this.rage, this.dead, this.active.take(Date.now())], u: this.urls }));
    } catch {
      // Over the storage quota: the next page starts with an empty buffer.
    }
  };
  private readonly onClick = (event: Event): void => this.clicked(event.target);

  private sampleRate = 1;
  private errorRate = 1;
  private minimumMs = 5_000;

  constructor(private readonly host: IntegrationHost, private readonly o: ReplayOptions) {
    host.on('error', (event) => this.onError(event));
    host.on('event', (event) => this.onEvent(event));
    host.on('crumb', (crumb) => {
      // A single-page app's route change has no rrweb page event; its navigation crumb names the page.
      const to = crumb.category === 'navigation' ? (crumb.data as { to?: unknown } | undefined)?.to : undefined;
      if (typeof to === 'string' && to !== '') this.navigated(to);
      this.custom('vk.crumb', crumb);
    });
    host.on('consent', () => {
      if (!this.host.context().persistent) this.drop();
      else if (this.mode === null && !this.stopped) this.begin();
    });
  }

  /** Read the project's settings, then begin. Nothing is recorded before they arrive, so a setting to mask all text is never late. */
  async start(): Promise<void> {
    const context = this.host.context();
    this.configure(await loadConfig(context.host, context.writeKey));
    this.ready = true;
    if (!this.stopped) this.begin();
  }

  /** The project's settings under the options given in code, which win. */
  private configure(remote: Remote | null): void {
    const r = remote ?? {};
    const o = this.o;
    this.disabled = r.enabled === false;
    this.sampleRate = rate(o.sampleRate ?? r.sample_rate, 1);
    this.errorRate = rate(o.onErrorSampleRate ?? r.on_error_sample_rate, 1);
    const minimum = o.minimumDurationMs ?? r.minimum_duration_ms;
    this.minimumMs = typeof minimum === 'number' && minimum >= 0 ? minimum : 5_000;
    this.maskAllText = o.maskAllText ?? r.mask_all_text === true;
    this.excludedPages = strings(r.excluded_pages).map(glob);
    this.triggers = strings(r.trigger_events).map((name) => name.toLowerCase());
  }

  /** Start recording for the current session, continuing this tab's recording after a reload. */
  begin(): void {
    if (!this.ready) return;
    if (this.disabled) return clearState();
    this.context = this.host.context();
    if (!this.context.persistent || this.context.sessionId === '') return;
    const session = this.context.sessionId;
    this.errorAllowed = sampled(`${session}:replay-error`, this.errorRate);
    const stored = readState();
    if (stored !== null && stored.s === session) {
      [this.id, this.seq, this.startedAt, this.mode] = [stored.id, stored.seq, stored.t, stored.m];
    } else if (sampled(`${session}:replay`, this.sampleRate)) {
      [this.id, this.seq, this.startedAt, this.mode] = [uuidv7(), 0, Date.now(), 'session'];
    } else if (this.errorAllowed || this.triggers.length > 0) {
      [this.id, this.seq, this.startedAt, this.mode] = [uuidv7(), 0, Date.now(), 'buffer'];
    } else {
      return;
    }
    if (this.mode === 'buffer') this.unpark(session);
    this.excluded = this.excludes(natives.window?.location.pathname ?? '/');
    this.save();
    this.record();
  }

  end(): void {
    this.stopped = true;
    void this.flush();
    this.halt();
  }

  private record(): void {
    this.halt();
    const buffer = this.mode === 'buffer';
    const blocked = ['.vk-block', '[data-vk-block]', this.o.blockSelector].filter(Boolean).join(',');
    const masked = this.maskAllText ? '*' : ['.vk-mask', '[data-vk-mask]', this.o.maskTextSelector].filter(Boolean).join(',');
    try {
      this.stopRecording = record<RrwebEvent>({
        emit: (event, checkout) => this.emit(event, checkout === true),
        checkoutEveryNms: buffer ? BUFFER_CHECKOUT_MS : SESSION_CHECKOUT_MS,
        blockSelector: blocked,
        ignoreClass: 'vk-ignore',
        ignoreSelector: '[data-vk-ignore]',
        maskTextSelector: masked,
        maskAllInputs: this.o.maskAllInputs !== false,
        maskInputOptions: { password: true },
        maskTextFn: (text, element) => (unmasked(element) ? text : text.replace(/\S/g, '*')),
        maskInputFn: (text, element) => (unmasked(element) && element.getAttribute('type') !== 'password' ? text : '*'.repeat(text.length)),
        slimDOMOptions: 'all',
        inlineStylesheet: true,
        sampling: { mousemove: 50, scroll: 150, input: 'last' },
        errorHandler: () => true,
      });
    } catch (error) {
      this.host.logger.debug(`replay could not start: ${String(error)}`);

      return;
    }
    natives.document?.addEventListener('click', this.onClick, true);
    if (buffer) natives.window?.addEventListener('pagehide', this.onPark);
    else this.watch();
  }

  /** Session mode: a segment every few seconds, and the last one when the tab goes away. */
  private watch(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    natives.window?.addEventListener('pagehide', this.onHide);
    natives.document?.addEventListener('visibilitychange', this.onHide);
  }

  private halt(): void {
    try {
      this.stopRecording?.();
    } catch {
      // A recorder that fails to stop has nothing left to give.
    }
    this.stopRecording = undefined;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    natives.window?.removeEventListener('pagehide', this.onHide);
    natives.window?.removeEventListener('pagehide', this.onPark);
    natives.document?.removeEventListener('visibilitychange', this.onHide);
    natives.document?.removeEventListener('click', this.onClick, true);
  }

  private emit(event: RrwebEvent, checkout: boolean): void {
    try {
      if (this.mode === null || this.excluded) return;
      // The buffer only ever holds what followed the latest full snapshot.
      if (this.mode === 'buffer' && checkout && event.type === META) this.discard();
      const now = event.timestamp;
      const source = event.type === INCREMENTAL ? event.data?.['source'] : undefined;
      const input = source === MOUSE || source === SCROLL || source === INPUT || source === TOUCH;
      if (input) {
        if (this.paused) {
          // Back from idle: start again from a fresh picture of the page.
          this.paused = false;
          this.lastInput = now;
          record.takeFullSnapshot(true);

          return;
        }
        this.active.input(now);
        this.lastInput = now;
        if (source === SCROLL || source === INPUT) this.deadAt = 0;
        if (source === MOUSE && event.data?.['type'] === CLICK) this.clicks += 1;
        if (source === INPUT) this.keys += 1;
      } else if (this.mode === 'session' && this.lastInput > 0 && now - this.lastInput > IDLE_MS) {
        this.paused = true;
      }
      if (this.paused) return;
      if (source === MUTATION) {
        // A click the page answered with a change is not dead.
        this.deadAt = 0;
        const d = event.data!;
        const count = (d['adds']?.length ?? 0) + (d['removes']?.length ?? 0) + (d['texts']?.length ?? 0) + (d['attributes']?.length ?? 0);
        if (count > MAX_MUTATIONS) return this.stop(`more than ${MAX_MUTATIONS} DOM changes at once`);
      }
      if (event.type === META && typeof event.data?.['href'] === 'string') {
        // Before anything keeps it: a page's query or hash can hold a token.
        event.data['href'] = withoutQuery(event.data['href']);
        this.url(event.data['href']);
      }
      if (this.lastInput === 0) this.lastInput = now;

      const line = JSON.stringify(event);
      this.lines.push(line);
      this.bytes += line.length;
      this.unsent += line.length;
      if (this.mode === 'buffer' && this.bytes > MAX_UNSENT_BYTES) this.discard();
      if (this.unsent > MAX_UNSENT_BYTES) return this.stop('more than 20 MiB not yet sent');
      if (this.mode === 'session' && this.bytes >= SEGMENT_BYTES) void this.flush();
    } catch {
      // Nothing from here may reach rrweb or the page.
    }
  }

  private onError(event: Record<string, unknown>): (() => void) | void {
    if (this.mode === null || this.stopped) return;
    const synthetic = (event['mechanism'] as { synthetic?: boolean } | undefined)?.synthetic === true;
    if (this.mode === 'buffer' && (synthetic || !this.errorAllowed)) return;
    if (this.mode === 'buffer') this.adopt();
    event['replay_id'] = this.id;
    this.errors += 1;
    const exception = (event['exceptions'] as Array<{ type?: string; value?: string }> | undefined)?.[0];
    this.custom('vk.error', { event_id: event['event_id'], type: exception?.type, message: exception?.value });
    if (this.mode === 'session') return;

    // Only once the error itself is queued: a buffer sent without one is a recording nobody asked for.
    return () => this.convert();
  }

  /** A trigger event, already queued: the buffer becomes the start of a recording. */
  private onEvent(event: Record<string, unknown>): void {
    const name = typeof event['name'] === 'string' ? event['name'].toLowerCase() : '';
    if (this.mode !== 'buffer' || this.stopped || !this.triggers.includes(name)) return;
    this.adopt();
    this.custom('vk.trigger', { event: name });
    this.convert();
  }

  /** The buffer may have outlived its session; the recording belongs to the one it is sent in. */
  private adopt(): void {
    const context = this.host.context();
    if (context.sessionId !== this.context.sessionId) [this.context, this.id] = [context, uuidv7()];
    this.startedAt = this.lines.length > 0 ? timestampOf(this.lines[0]!) : Date.now();
  }

  private convert(): void {
    this.mode = 'session';
    this.save();
    void this.flush(true);
    this.record();
  }

  /** Rage: the same element clicked 3 times within a second. Dead: a link or button the page never answers. */
  private clicked(target: EventTarget | null): void {
    try {
      if (this.mode === null || this.paused || this.excluded) return;
      const now = Date.now();
      const s = this.streak;
      if (s !== null && s.target === target && now - s.first <= RAGE_MS) {
        s.n += 1;
        if (s.n === RAGE_CLICKS) {
          this.rage += 1;
          this.custom('vk.rage_click', { selector: describe(target) });
        }
      } else {
        this.streak = { target, first: now, n: 1 };
      }
      const element = (target as Element | null)?.closest?.(ACTIONABLE);
      if (element == null) return;
      this.deadAt = now;
      natives.setTimeout(() => {
        if (this.deadAt !== now || this.mode === null) return;
        this.deadAt = 0;
        this.dead += 1;
        this.custom('vk.dead_click', { selector: describe(element) });
      }, DEAD_MS);
    } catch {
      // Click counting is a nicety; the page's click goes on regardless.
    }
  }

  /** A route change: the page it names, and whether recording pauses there. */
  private navigated(to: string): void {
    this.deadAt = 0;
    const was = this.excluded;
    this.excluded = this.excludes(natives.window?.location.pathname ?? '/');
    if (this.excluded) return;
    this.url(to);
    // Back from a page that is never recorded: start again from a fresh picture.
    if (was && this.stopRecording !== undefined) {
      try {
        record.takeFullSnapshot(true);
      } catch {
        // The next checkout brings a fresh picture anyway.
      }
    }
  }

  private excludes(path: string): boolean {
    const lower = path.toLowerCase();

    return this.excludedPages.some((pattern) => pattern.test(lower));
  }

  /** The previous page's buffer, when it belongs to this tab's recording. */
  private unpark(session: string): void {
    try {
      const raw = natives.window?.sessionStorage.getItem(PARKED_KEY) ?? null;
      natives.window?.sessionStorage.removeItem(PARKED_KEY);
      const parked = raw === null ? null : (JSON.parse(raw) as { s?: unknown; id?: unknown; lines?: unknown; n?: unknown; u?: unknown });
      if (parked?.s !== session || parked.id !== this.id || !Array.isArray(parked.lines)) return;
      this.lines = parked.lines.filter((line): line is string => typeof line === 'string');
      this.bytes = this.lines.reduce((n, line) => n + line.length, 0);
      // The previous page's counts and pages belong to the same segment 0.
      const n = Array.isArray(parked.n) ? parked.n.map((v) => (typeof v === 'number' && v > 0 ? v : 0)) : [];
      const at = (i: number): number => n[i] ?? 0;
      [this.clicks, this.keys, this.errors, this.rage, this.dead] = [at(0), at(1), at(2), at(3), at(4)];
      this.active.add(at(5));
      const pages = Array.isArray(parked.u) ? parked.u.filter((url): url is string => typeof url === 'string') : [];
      const here = this.urls;
      this.urls = [];
      for (const url of [...pages, ...here]) this.url(url);
    } catch {
      // A buffer that cannot be read is a buffer that starts empty.
    }
  }

  private custom(tag: string, payload: Record<string, unknown>): void {
    if (this.mode === null || this.paused || this.stopRecording === undefined) return;
    try {
      record.addCustomEvent(tag, payload);
    } catch {
      // A custom event is a nicety; the recording goes on without it.
    }
  }

  /** Send what is buffered as the next segment. `force` skips the minimum duration, for an error. */
  private flush(force = false): Promise<void> {
    if (this.mode !== 'session' || this.lines.length === 0) return this.sending;
    const context = this.host.context();
    if (!context.persistent) {
      this.drop();

      return this.sending;
    }
    const first = timestampOf(this.lines[0]!);
    const last = timestampOf(this.lines[this.lines.length - 1]!);
    if (this.seq === 0 && !force && last - this.startedAt < this.minimumMs) return this.sending;
    const ended = Math.max(first, last);

    const meta = {
      replay_id: this.id,
      seq: this.seq,
      session_id: this.context.sessionId,
      device_id: this.context.deviceId,
      ...(context.userId !== null ? { user_id: context.userId } : {}),
      replay_started_at: this.startedAt,
      started_at: first,
      ended_at: ended,
      ...(this.context.release !== '' ? { release: this.context.release } : {}),
      environment: this.context.environment,
      urls: this.urls,
      clicks: this.clicks,
      keypresses: this.keys,
      errors: this.errors,
      // An input's window that runs past this segment's end is the next segment's.
      active_ms: this.active.take(ended),
      rage_clicks: this.rage,
      dead_clicks: this.dead,
      lib: 'vinktar-browser',
      lib_version: VERSION,
    };
    const text = this.lines.join('\n');
    const size = this.bytes;
    this.reset();
    this.seq += 1;
    this.save();

    // One in flight at a time, so segments arrive in order.
    this.sending = this.sending.then(async () => {
      try {
        const gzip = await new Response(new Blob([text]).stream().pipeThrough(new natives.CompressionStream!('gzip'))).blob();
        const status = await this.host.upload('/v1/replay', new Blob([JSON.stringify(meta), '\n', gzip], { type: 'text/plain' }));
        this.unsent = Math.max(0, this.unsent - size);
        if (status === 403 || status === 409 || status === 429) this.stop(`the server answered ${status}`);
      } catch {
        this.unsent = Math.max(0, this.unsent - size);
      }
    });

    // A new session is a new recording: what was buffered went out under the old one.
    if (context.sessionId !== this.context.sessionId && !this.stopped) {
      void this.sending.then(() => {
        clearState();
        this.halt();
        this.mode = null;
        this.begin();
      });
    }

    return this.sending;
  }

  private reset(): void {
    this.lines = [];
    this.bytes = 0;
    this.clicks = this.keys = this.errors = this.rage = this.dead = 0;
    this.urls = [];
  }

  /** A buffer dropped unsent takes its active time with it. */
  private discard(): void {
    this.reset();
    this.active = new ActiveTime(ACTIVE_WINDOW_MS);
  }

  private url(href: string): void {
    const url = withoutQuery(href).slice(0, MAX_URL_BYTES);
    if (this.urls[this.urls.length - 1] !== url && this.urls.length < MAX_URLS) this.urls.push(url);
  }

  private stop(why: string): void {
    this.host.logger.debug(`replay stopped: ${why}`);
    this.stopped = true;
    this.mode = null;
    this.halt();
    this.reset();
  }

  /** Opt-out or a lost consent: nothing recorded is kept or sent. */
  private drop(): void {
    this.mode = null;
    this.halt();
    this.reset();
    clearState();
  }

  private save(): void {
    try {
      const state: Stored = { s: this.context.sessionId, id: this.id, seq: this.seq, t: this.startedAt, m: this.mode ?? 'buffer' };
      natives.window?.sessionStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch {
      // Without sessionStorage a reload starts a new recording, which is all it costs.
    }
  }
}

function readState(): Stored | null {
  try {
    const parsed = JSON.parse(natives.window?.sessionStorage.getItem(STATE_KEY) ?? 'null') as Stored | null;

    return parsed !== null && typeof parsed.id === 'string' && typeof parsed.seq === 'number' ? parsed : null;
  } catch {
    return null;
  }
}

function clearState(): void {
  try {
    natives.window?.sessionStorage.removeItem(STATE_KEY);
  } catch {
    // Nothing stored, nothing to clear.
  }
}

function unmasked(element: Element | null): boolean {
  return element?.closest?.('.vk-unmask,[data-vk-unmask]') != null;
}

/** `/v1/config`, or null when it cannot be read in time: the options given in code then decide alone. */
async function loadConfig(host: string, writeKey: string): Promise<Remote | null> {
  const fetch = natives.fetch;
  if (fetch === undefined) return null;
  const abort = natives.AbortController === undefined ? undefined : new natives.AbortController();
  const timer = natives.setTimeout(() => abort?.abort(), CONFIG_TIMEOUT_MS);
  try {
    const response = await fetch(`${host}/v1/config?_k=${encodeURIComponent(writeKey)}`, { credentials: 'omit', ...(abort === undefined ? {} : { signal: abort.signal }) });
    if (!response.ok) return null;
    const body = (await response.json()) as { replay?: unknown };

    return isObject(body) && isObject(body.replay) ? (body.replay as Remote) : null;
  } catch {
    return null;
  } finally {
    natives.clearTimeout(timer);
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v !== '') : [];
}

/** A page pattern as web analytics' excluded pages match it: `*` is anything, `/` included. */
function glob(pattern: string): RegExp {
  return new RegExp(`^${pattern.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
}

/** A short handle for an element, without its text: `button#pay`, `a.nav-link`. */
function describe(target: EventTarget | null): string {
  const element = target as Element | null;
  if (element?.tagName === undefined) return '';
  const id = element.id !== '' ? `#${element.id}` : '';
  const cls = typeof element.className === 'string' && element.className.trim() !== '' ? `.${element.className.trim().split(/\s+/)[0]}` : '';

  return `${element.tagName.toLowerCase()}${id || cls}`.slice(0, 100);
}

function rate(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

function timestampOf(line: string): number {
  const match = /"timestamp":(\d+)/.exec(line);

  return match === null ? Date.now() : Number(match[1]);
}
