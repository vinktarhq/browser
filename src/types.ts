import type { Breadcrumb } from './core/breadcrumbs.js';
import type { Level } from './core/limits.js';
import type { Props } from './core/normalize.js';
import type { Traits } from './core/traits.js';

export type { Breadcrumb, Level, Props, Traits };
export type { Frame } from './core/stack.js';
export type { WireException } from './core/exception.js';
export type { LogLevel, LogSink } from './core/logger.js';

/** Extra detail for one `captureException` / `captureMessage` call. */
export interface CaptureContext {
  readonly level?: Level;
  readonly tags?: Record<string, string>;
  readonly context?: Props;
  /** Group this occurrence under these parts instead of the server's fingerprint. Never per-occurrence. */
  readonly fingerprint?: readonly string[];
  /** `false` for an error the application did not catch. Defaults to `true` for manual captures. */
  readonly handled?: boolean;
}

export interface IdentifyOptions {
  /** Trait keys to remove. */
  readonly unset?: readonly string[];
  /** Ignored in the browser, which mints and persists the device id itself. A warning says so. */
  readonly deviceId?: string;
}

/** What `setUser` accepts: an id plus any traits. */
export type User = { id: string } & Record<string, unknown>;

/** The mutable part of the client's state a caller can annotate. */
export interface Scope {
  setTag(key: string, value: string): void;
  setTags(tags: Record<string, string>): void;
  /** Merge into the error context; `null` clears it. */
  setContext(context: Props | null): void;
}

/** What an integration is given. Enough to emit events and errors; nothing to reconfigure. */
export interface IntegrationHost {
  track(name: string, properties?: Props): void;
  captureException(error: unknown, hint?: CaptureContext): string;
  addBreadcrumb(crumb: Partial<Breadcrumb>): void;
  readonly logger: { warn(message: string): void; debug(message: string): void };
  /** The `$pageview_id` of the latest pageview at `url`, or of the current one. */
  pageviewId(url?: string): string | undefined;
  /** The ids and release to send with, and whether anything may be stored and sent right now. */
  context(): HostContext;
  /**
   * Listen for `error` (an error about to be queued: the listener may set fields on it and return a
   * function to run once it is queued), `crumb` (a breadcrumb kept), `event` (`{ name }` of an event
   * queued) or `consent` (opt-in or opt-out).
   */
  on(name: 'error' | 'crumb' | 'event' | 'consent', listener: (value: Record<string, unknown>) => unknown): void;
  /** POST a body to an ingest path as a CORS-simple request; the status, 0 when it never arrived. */
  upload(path: string, body: Blob): Promise<number>;
}

export interface HostContext {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly userId: string | null;
  readonly release: string;
  readonly environment: string;
  /** False when cookieless, before an on_reject answer, and after an opt-out. */
  readonly persistent: boolean;
  /** The ingest origin and the public write key, for a request of the integration's own. */
  readonly host: string;
  readonly writeKey: string;
}

/** An opt-in capability. `setup` returns its teardown. */
export interface Integration {
  readonly name: string;
  setup(host: IntegrationHost): (() => void) | void;
}

/** Event hooks receive the wire event; return it (rewritten or not) or `null` to drop it. */
export type EventHook = (event: Record<string, unknown>) => Record<string, unknown> | null | undefined;
export type CrumbHook = (crumb: Breadcrumb) => Breadcrumb | null | undefined;
