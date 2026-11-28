import { installAutocapture, installDomEvents } from './browser/autocapture.js';
import { currentUrl, initialAttribution, isLikelyBot, pageContext } from './browser/context.js';
import { installCrumbSources } from './browser/crumbs.js';
import { DOM_COERCERS, installGlobalHandlers, isExtensionError, stampDebugIds, unwrapBrowserValue, type GlobalMechanism } from './browser/errors.js';
import { Identity, namespaceFor } from './browser/identity.js';
import { Instrumentation } from './browser/instrument.js';
import { hasDom, natives } from './browser/natives.js';
import { locationKey, Navigation } from './browser/navigation.js';
import { QueuePersistence } from './browser/persist.js';
import { createStores, peekStored, type Persistence, type Stores } from './browser/storage.js';
import { BrowserTransport } from './browser/transport.js';
import { Breadcrumbs, toBreadcrumb, type Breadcrumb } from './core/breadcrumbs.js';
import { validUserId } from './core/blocked.js';
import { Dedupe, KeyedValve, Valve } from './core/dedupe.js';
import { Dispatcher, type Outbound } from './core/dispatcher.js';
import { coerce, CORE_COERCERS, exceptionKey, fromMessage, isMeaningless, issueKey, type WireException } from './core/exception.js';
import { crashFile, DEFAULT_IGNORE, isServerSuppressed, matches } from './core/filters.js';
import { attempt, isObject, safeString, show } from './core/guard.js';
import { runHooks } from './core/hooks.js';
import { hexId, uuidv7 } from './core/ids.js';
import { MAX_FINGERPRINT_PART_BYTES, MAX_FINGERPRINT_PARTS, MAX_PROPERTIES_PER_EVENT, MAX_TAG_KEY_BYTES, MAX_TAG_VALUE_BYTES, MAX_TAGS, type Level } from './core/limits.js';
import type { Logger } from './core/logger.js';
import { capCombined, normalize, normalizeTags, parseJson, type NormalizeOptions, type Props } from './core/normalize.js';
import { isOwn } from './core/own.js';
import type { Entry } from './core/queue.js';
import type { Category, DropReason } from './core/reports.js';
import { sampled } from './core/sampling.js';
import { parseStack, syntheticFrame } from './core/stack.js';
import { describeTraitDrop, parseTraits, type Traits } from './core/traits.js';
import { truncateToBytes } from './core/bytes.js';
import { isLevel, makeLogger, readOptions, resolve, type Resolved, type VinktarOptions } from './options.js';
import type { CaptureContext, IdentifyOptions, Integration, IntegrationHost, Scope, User } from './types.js';
import { VERSION } from './version.js';

/**
 * The client. One per page, normally reached through the facade in `index.ts`.
 *
 * Everything public is wrapped so a failure inside the SDK never reaches the application, and
 * every drop or refusal is said out loud through the logger. The four things this class has to
 * get right, in order of how expensive they are to get wrong:
 *
 *   1. **Never lose an accepted event.** Capture persists before it sends; the unload path sends
 *      what it can and leaves the persisted copy for the next page to adopt.
 *   2. **Never attribute one person's events to another.** `reset()` mints a new device id, and a
 *      rebind is warned about, because the server keeps the first link forever.
 *   3. **Never let the SDK become the noise.** Own requests, own console lines and own failures are
 *      invisible to breadcrumbs and error capture.
 *   4. **Never throw.** Not from the constructor, whatever it is handed; not from a public method,
 *      whatever its arguments; not from a handler, and not from a hook. A key that is missing, or
 *      one the browser must not hold, leaves an inert client and one line at error level. The one
 *      thing that passes through untouched is what the page's own callback throws in `withScope`.
 */
const PENDING_ERRORS = 50;
// The persisted queue shares the origin's localStorage quota (about five million characters) with
// the application, so the SDK keeps well under it.
const QUEUE_BYTES = 2 * 1024 * 1024;
/** How soon the counts of what was dropped are sent when nothing else is going out to carry them. */
const REPORT_INTERVAL_MS = 60_000;
const ERROR_QUEUE_BYTES = 512 * 1024;
/** The most one `$engagement` may claim; a tab left visible overnight is not eight hours of reading. */
const MAX_ENGAGED_MS = 30 * 60_000;

/** The pageview engagement is being measured for. `since` is when it last became visible, 0 while hidden. */
interface View {
  readonly id: string;
  readonly href: string;
  readonly url: string;
  since: number;
  engaged: number;
  scroll: number;
}

export class Vinktar {
  readonly version = VERSION;

  private readonly o: Resolved;
  private readonly logger: Logger;
  // Replaced when an on_reject visitor answers: the cookie on a yes, memory on a no.
  private stores!: Stores;
  private identity!: Identity;
  /** on_reject before the visitor answers: nothing is sent and nothing is stored. */
  private pending = false;
  private readonly dispatcher: Dispatcher;
  private readonly transport: BrowserTransport;
  private persistence: QueuePersistence | null = null;
  private readonly crumbs: Breadcrumbs;
  private readonly instrumentation: Instrumentation;
  private readonly navigation: Navigation;
  private readonly dedupe = new Dedupe();
  private readonly errorValve: Valve;
  private readonly eventValve: Valve;
  private readonly typeValve: KeyedValve;
  private readonly normalizeOptions: NormalizeOptions;
  private readonly keys: { sup: string; attr: string };
  private readonly teardowns: Array<() => void> = [];
  private host: IntegrationHost | null = null;
  private readonly listeners: Array<[string, (value: Record<string, unknown>) => unknown]> = [];

  private tags: Record<string, string>;
  private context: Props;
  private supers: Props = {};
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private closing: Promise<boolean> | null = null;
  private inert: string | null;
  private pageKey = '';
  private waitingForVisible = false;
  private view: View | null = null;
  private views: Array<[href: string, id: string]> = [];
  private docHeight = 0;
  /** Entries an unload send put in a keepalive request that has not answered yet: not sent twice. */
  private readonly handedOff = new Set<Entry>();

  constructor(options: VinktarOptions = {}) {
    const read = readOptions(options);
    this.logger = makeLogger(read.options);
    for (const problem of read.problems) this.logger.warn(problem);
    this.o =
      attempt<Resolved | null>(() => resolve(read.options, this.logger), null, (error) =>
        this.logger.error('the options could not be used, so nothing will be sent', { error: safeString(error) }),
      ) ?? resolve({}, this.logger, 'the options could not be used');
    this.instrumentation = new Instrumentation((what) =>
      this.logger.warn(`${what} cannot be patched here (it is frozen or read-only), so the SDK does not observe it`),
    );
    this.navigation = new Navigation(this.instrumentation);
    this.inert = this.o.inert;
    if (!hasDom) this.inert ??= 'no window: nothing to observe here';
    this.tags = { ...this.o.initialScope.tags };
    this.context = { ...this.o.initialScope.context };
    this.normalizeOptions = {
      maxStringBytes: this.o.maxValueBytes,
      maxDepth: this.o.normalizeDepth,
      maxProperties: 255,
      redactedKeys: this.o.redactedKeys,
      propertyDenylist: this.o.propertyDenylist,
    };

    const ns = namespaceFor(this.o.writeKey);
    this.keys = { sup: `${ns}_sup`, attr: `${ns}_attr` };
    this.useStores(this.initialPersistence(ns));
    this.errorValve = new Valve(this.o.maxErrorsPerMinute);
    this.eventValve = new Valve(this.o.maxEventsPerMinute);
    this.typeValve = new KeyedValve(Math.max(1, Math.floor(this.o.maxErrorsPerMinute / 2)));
    this.crumbs = new Breadcrumbs(this.o.maxBreadcrumbs);

    this.transport = new BrowserTransport({
      host: this.o.host,
      writeKey: this.o.writeKey,
      timeoutMs: this.o.requestTimeoutMs,
      logger: this.logger,
      useBeacon: this.o.useBeacon,
    });
    this.dispatcher = new Dispatcher({
      transport: this.transport,
      logger: this.logger,
      maxQueueSize: this.o.maxQueueSize,
      maxPendingErrors: PENDING_ERRORS,
      maxQueueBytes: QUEUE_BYTES,
      maxPendingErrorBytes: ERROR_QUEUE_BYTES,
      gzip: this.o.gzip,
      // The transport has its own deadline; this one only catches a patched fetch that ignores it.
      sendTimeoutMs: this.o.requestTimeoutMs + 1_000,
      timers: { set: (fn, ms) => natives.setTimeout(fn, ms), clear: (handle) => natives.clearTimeout(handle as ReturnType<typeof setTimeout>) },
      isOnline: () => natives.window?.navigator.onLine !== false,
      // A refused key's queue is gone; a redirect's stays persisted for when the host is fixed.
      onShutdown: (code) => {
        if (code !== 'redirect') this.persistence?.clear();
      },
      onBilling: () => this.o.onError?.(new Error('vinktar: the monthly cap was reached; events are paused')),
    });

    this.useQueuePersistence();

    if (this.inert !== null) return;

    // Everything below reaches into the page: storage, globals, listeners. A page that refuses one
    // of them costs that feature, never the constructor.
    this.guarded(() => this.start());
  }

  /** Where the ids live on this page: cookieless when asked, and for on_reject until a yes is stored. */
  private initialPersistence(ns: string): Persistence {
    if (this.inert !== null || this.o.cookielessMode === 'always') return 'memory';
    if (this.o.cookielessMode === 'on_reject') {
      const answer = peekStored(`${ns}_opt`);
      this.pending = answer === null && !this.o.declinedByDefault;

      return answer === '1' ? this.o.persistence : 'memory';
    }

    return this.o.persistence;
  }

  private useStores(persistence: Persistence): void {
    this.stores = createStores({
      persistence,
      crossSubdomainCookie: this.o.crossSubdomainCookie,
      onLarge: (key, bytes) => this.logger.warn(`the ${key} cookie is ${bytes} bytes; browsers drop cookies near 4 KiB`),
    });
    this.identity = new Identity(
      this.stores,
      this.o.writeKey,
      {
        sessionTimeoutMs: this.o.sessionTimeoutMs,
        sessionMaxMs: this.o.sessionMaxMs,
        // With a cookieless mode the client decides what may be sent; consent only records the answer.
        optOutByDefault: this.o.cookielessMode === null ? this.o.optOutByDefault : false,
      },
      this.logger,
    );
  }

  private useQueuePersistence(): void {
    this.persistence =
      this.o.persistQueue && this.inert === null && this.stores.data.kind !== 'memory'
        ? new QueuePersistence(this.stores.data, this.stores.tab, namespaceFor(this.o.writeKey), this.logger, Date.now, natives.setTimeout, natives.clearTimeout)
        : null;
  }

  /** The pageview held back while an on_reject visitor had not answered, sent once they do. */
  private answeredPageview(): void {
    if (!this.o.analytics || !this.o.autoPageviews.enabled || this.view === null) return;
    // The view nobody was told about has no engagement to send and is no one's referrer.
    this.view = null;
    this.pageview(undefined, { $navigation_type: loadType() });
  }

  /** Whether anything may leave the page right now. */
  private get sending(): boolean {
    if (this.o.cookielessMode === 'always') return true;
    if (this.o.cookielessMode === 'on_reject') return !this.pending;

    return this.identity.allowed;
  }

  private start(): void {
    this.supers = (parseJson(this.stores.data.get(this.keys.sup)) as Props | undefined) ?? {};
    // First-touch attribution needs storage to mean anything; cookieless, the server has the first pageview.
    if (this.stores.persistent) {
      const attribution = initialAttribution(this.stores.data, this.keys.attr, this.o.sendDefaultPii);
      for (const [key, value] of Object.entries(attribution)) this.supers[key] ??= value;
    }

    const restored = this.persistence?.restore();
    if (restored !== undefined) {
      for (const entry of restored.events) this.dispatcher.events.push(entry.category, entry.item);
      for (const entry of restored.errors) this.dispatcher.errors.push(entry.category, entry.item);
    }

    this.install();

    if (this.dispatcher.pending > 0) this.scheduleFlush(0);
  }

  // Installation --------------------------------------------------------------------------------

  private install(): void {
    const win = natives.window!;
    const doc = natives.document!;

    if (this.o.errors) {
      installGlobalHandlers(this.instrumentation, (error) => this.captureGlobal(error.value, error.mechanism, error.location));
    }

    const anyCrumb = Object.values(this.o.breadcrumbs).some(Boolean);
    const propagateTo = this.stores.persistent ? this.o.propagateIdentity : [];
    if ((this.o.errors && anyCrumb) || propagateTo.length > 0) {
      installCrumbSources(this.instrumentation, {
        sources: this.o.errors ? this.o.breadcrumbs : { console: false, network: false, navigation: false, click: false },
        sendDefaultPii: this.o.sendDefaultPii,
        ingestHost: this.o.host,
        propagateTo,
        identity: () => ({ deviceId: this.identity.deviceId, sessionId: this.identity.peekSessionId() }),
        add: (crumb) => this.addBreadcrumb(crumb),
        logger: this.logger,
        navigation: this.navigation,
      });
    }

    if (this.o.analytics && this.o.autoPageviews.enabled) {
      const parts = this.o.autoPageviews;
      const unsubscribe = this.navigation.subscribe((change) => {
        // Nothing to change from before the first pageview, which takes the URL as it is by then.
        if (this.pageKey === '') return;
        const key = locationKey(change.to, parts);
        // A framework can call replaceState a dozen times per transition with only state moving;
        // a pageview is a change in the part of the URL the application said matters.
        if (key === this.pageKey) return;
        this.pageKey = key;
        this.guarded(() => this.pageview(undefined, { $navigation_type: change.type }));
      });
      this.teardowns.push(unsubscribe);

      // On the next tick, so an `identify()` in the same script runs first and the first pageview
      // already carries the user. A prerendered or background tab waits until someone sees it.
      natives.setTimeout(() => {
        if (this.closed) return;
        if (doc.visibilityState === 'visible') this.guarded(() => this.firstPageview());
        else this.waitingForVisible = true;
      }, 0);
    }

    if (this.o.analytics && this.o.engagement) {
      this.instrumentation.listen(win, 'scroll', () => this.noteScroll(), { passive: true });
      // The height is cached here so the scroll handler only compares numbers and never forces layout.
      attempt(() => {
        const observer = new ResizeObserver(() => this.measure());
        observer.observe(doc.documentElement);
        this.teardowns.push(() => observer.disconnect());
      }, undefined);
    }

    if (this.o.analytics) {
      installDomEvents(this.instrumentation, { auto: this.o.autoEvents, sendDefaultPii: this.o.sendDefaultPii, track: (name, props) => this.track(name, props) });
    }

    if (this.o.analytics && (this.o.autocapture.clicks || this.o.autocapture.forms)) {
      installAutocapture(this.instrumentation, {
        clicks: this.o.autocapture.clicks,
        forms: this.o.autocapture.forms,
        sendDefaultPii: this.o.sendDefaultPii,
        track: (name, props) => this.track(name, props),
      });
    }

    // Unload: `visibilitychange` → hidden, the last event a mobile tab or a closed one reliably
    // gets, and `pagehide` for what was captured after it. Never `unload`, which disables the
    // back/forward cache and does not fire on mobile.
    this.instrumentation.listen(win, 'pagehide', () => this.onUnload());
    this.instrumentation.listen(doc, 'visibilitychange', () => {
      if (doc.visibilityState === 'hidden') return this.onUnload();
      if (this.view !== null && this.view.since === 0) this.view.since = Date.now();
      if (this.waitingForVisible) this.guarded(() => this.firstPageview());
      // A tab coming back may have missed a logout elsewhere (a cookie store fires no event).
      this.adoptSharedIdentity();
    });
    this.instrumentation.listen(win, 'pageshow', (event) => {
      if ((event as PageTransitionEvent).persisted) {
        // Restored from the back/forward cache: the visitor is looking at the page again. Not
        // deduplicated by URL, because the URL is the same by definition.
        if (this.pageKey !== '') this.guarded(() => this.pageview(undefined, { $navigation_type: 'back_forward_cache' }, true));
      }
      if (this.dispatcher.pending > 0) this.scheduleFlush(this.o.flushIntervalMs);
    });
    this.instrumentation.listen(win, 'online', () => {
      this.dispatcher.backoff.clear();
      // Not at once: the first requests after a network change often fail (ERR_NETWORK_CHANGED),
      // and every tab on the page's network would otherwise retry at the same instant.
      this.rescheduleFlush(1_000 + Math.floor(Math.random() * 4_000));
    });
    // Another tab logged out or identified: this tab must stop sending the previous person's ids.
    this.instrumentation.listen(win, 'storage', (event) => {
      const key = (event as Partial<StorageEvent>).key;
      // A null key is storage being cleared; anything that is not a string is not worth trusting.
      if (typeof key !== 'string' || key.startsWith(namespaceFor(this.o.writeKey))) this.adoptSharedIdentity();
    });

    const host: IntegrationHost = {
      track: (name, properties) => this.track(name, properties),
      captureException: (error, hint) => this.captureException(error, hint),
      addBreadcrumb: (crumb) => this.addBreadcrumb(crumb),
      logger: { warn: (m) => this.logger.warn(m), debug: (m) => this.logger.debug(m) },
      pageviewId: (url) => {
        for (let i = this.views.length - 1; i >= 0; i -= 1) if (this.views[i]![0] === url) return this.views[i]![1];

        return this.view?.id;
      },
      context: () => ({
        sessionId: this.getSessionId(),
        deviceId: this.getDeviceId(),
        userId: this.identity.userId,
        release: this.o.release,
        environment: this.o.environment,
        persistent: this.stores.persistent && this.sending,
        host: this.o.host,
        writeKey: this.o.writeKey,
      }),
      on: (name, listener) => void this.listeners.push([name, listener]),
      upload: (path, body) => this.transport.post(path, body),
    };
    this.host = host;
    for (const integration of this.o.integrations) this.setupIntegration(integration);
  }

  /** Add an integration after `init()`, as a script tag loaded later does. */
  addIntegration(integration: Integration): void {
    if (this.host !== null) this.setupIntegration(integration);
  }

  /** Tell the listeners for `name`; what each returns comes back, a throw as undefined. */
  private fire(name: string, value: Record<string, unknown>): unknown[] {
    return this.listeners.filter(([n]) => n === name).map(([, listener]) => attempt(() => listener(value), undefined));
  }

  private setupIntegration(integration: Integration): void {
    const host = this.host!;
    try {
      const teardown = integration.setup(host);
      if (typeof teardown === 'function') this.teardowns.push(teardown);
    } catch (error) {
      this.logger.warn(`integration ${show(attempt(() => integration.name, undefined))} failed to set up and was skipped`, { error: safeString(error) });
    }
  }

  // Analytics -----------------------------------------------------------------------------------

  track(name: string, properties?: Props): void {
    this.guarded(() => this.record(name, properties));
  }

  private record(name: string, properties: Props | undefined, id = uuidv7(), extraContext: Props = {}): void {
    if (!this.ready('track')) return;
    if (typeof name !== 'string' || name.trim() === '') {
      this.logger.warn('track() needs an event name; nothing was sent');

      return;
    }
    if (!this.o.analytics) {
      this.logger.debug(`analytics is off; "${name}" was not sent`);

      return;
    }
    if (this.o.filterBots && isLikelyBot()) {
      this.logger.debug('automated traffic; analytics are not sent');

      return;
    }
    if (ignoredBrowser()) {
      this.logger.debug('localStorage.vinktar_ignore is set in this browser; analytics are not sent');

      return;
    }
    if (!this.eventValve.take()) {
      this.drop('ratelimit', 'event');
      this.logger.warn(`more than ${this.o.maxEventsPerMinute} events in a minute; dropping until the valve refills`);

      return;
    }
    if (!sampled(this.identity.deviceId, this.o.sampleRate)) {
      this.drop('sample_rate', 'event');

      return;
    }

    const context = normalize({ ...pageContext(this.o), ...extraContext }, this.normalizeOptions);
    const payload = normalize(
      { ...this.o.superProperties, ...this.supers, ...(isObject(properties) ? properties : {}) },
      this.normalizeOptions,
      (key, reason) => this.logger.warn(`property "${key}" on "${name}" was ${reason === 'truncated' ? 'truncated' : reason === 'depth' ? 'flattened past depth ' + this.o.normalizeDepth : 'dropped: too many properties'}`),
    );
    const event: Record<string, unknown> = {
      name: truncateToBytes(name.trim(), 255),
      event_id: id,
      timestamp: new Date().toISOString(),
      ...(this.stores.persistent ? { device_id: this.identity.deviceId, session_id: this.identity.sessionId() } : {}),
      payload: this.capProperties(name, payload, context),
      context,
    };
    if (this.identity.userId !== null) event['user_id'] = this.identity.userId;

    const hooked = runHooks(this.o.beforeTrack, event);
    if (hooked.value === null) {
      this.drop('before_send', 'event');
      if (hooked.threw !== undefined) this.logger.warn('beforeTrack threw; the event was dropped', { error: safeString(hooked.threw) });

      return;
    }

    const final = this.o.beforeTrack.length > 0 ? this.renormalizeEvent(name, hooked.value) : hooked.value;
    if (!this.dispatcher.events.push('event', final)) {
      this.drop('before_send', 'event');
      this.logger.warn(`"${name}" was dropped: beforeTrack returned something that cannot be sent (a BigInt, a cycle, or a promise)`);

      return;
    }
    this.fire('event', { name });
    this.afterCapture();
  }

  page(name?: string, properties?: Props): void {
    this.guarded(() => this.pageview(name, properties));
  }

  private firstPageview(): void {
    this.waitingForVisible = false;
    this.pageKey = locationKey(natives.window!.location.href, this.o.autoPageviews);
    this.pageview(undefined, { $navigation_type: loadType() });
    // Sent at once rather than at the interval, so an install screen sees its first event now.
    void this.flush();
  }

  /** `restored`: back from the back/forward cache, where the referrer is still the document's own. */
  private pageview(name: string | undefined, properties: Props | undefined, restored = false): void {
    const props: Props = { ...(isObject(properties) ? properties : {}) };
    if (typeof name === 'string' && name !== '') props['$page_name'] = name;
    const previous = this.view;
    this.engage();

    const id = uuidv7();
    props['$pageview_id'] = id;
    const context: Props = {};
    // After the first pageview, the visitor came from the page before, not from the landing referrer.
    if (previous !== null && !restored) {
      context['$referrer'] = previous.url;
      context['$referring_domain'] = natives.window?.location.hostname ?? '';
    }
    this.record('$pageview', props, id, context);

    const href = natives.window?.location.href ?? '';
    this.view = { id, href, url: currentUrl(this.o.sendDefaultPii), since: natives.document?.visibilityState === 'visible' ? Date.now() : 0, engaged: 0, scroll: 0 };
    this.views = [...this.views.slice(-9), [href, id]];
    this.measure();
    this.checkNotFound();
  }

  private checkNotFound(): void {
    const doc = natives.document;
    if (doc === undefined) return;
    const check = (): void => {
      if (doc.querySelector('[data-vinktar-404]') !== null || (this.o.notFound.length > 0 && matches(this.o.notFound, doc.title))) this.track('page_not_found');
    };
    if (doc.readyState === 'loading') this.instrumentation.listen(doc, 'DOMContentLoaded', check, { once: true });
    else check();
  }

  identify(userId: string, traits?: Traits, traitsOnce?: Traits, options?: IdentifyOptions): void {
    this.guarded(() => {
      if (!this.ready('identify')) return;
      const id = validUserId(userId);
      if (id === null) {
        this.logger.warn(`identify(${show(userId)}) was ignored: not a usable user id`);

        return;
      }
      if (options?.deviceId !== undefined) {
        this.logger.warn('identify(): deviceId is ignored in the browser, which mints and persists its own');
      }

      const parsed = parseTraits({ $set: traits, $set_once: traitsOnce, $unset: options?.unset });
      for (const drop of parsed.drops) this.logger.warn(describeTraitDrop(drop));

      const link = this.identity.setUser(id);
      if (link === 'rebind' && this.stores.persistent) {
        this.logger.warn(
          `identify("${id}"): this device is already linked to another user and the server keeps the first link. Call reset() on logout so the next person gets a new device id.`,
        );
      }

      const hasOps = Object.keys(parsed.set).length + Object.keys(parsed.setOnce).length + parsed.unset.length > 0;
      // Cookieless there is no device to link: the user id rides on every event from this page.
      if ((link === 'known' || !this.stores.persistent) && !hasOps) {
        this.logger.debug(`identify("${id}"): no link to send and no traits given; nothing to send`);

        return;
      }

      const entry: Record<string, unknown> = { user_id: id };
      if (this.stores.persistent) entry['device_id'] = this.identity.deviceId;
      if (Object.keys(parsed.set).length > 0) entry['$set'] = parsed.set;
      if (Object.keys(parsed.setOnce).length > 0) entry['$set_once'] = parsed.setOnce;
      if (parsed.unset.length > 0) entry['$unset'] = parsed.unset;

      this.dispatcher.events.push('identify', entry);
      this.persist();
      // An identify never waits for the batch valve: it is what makes everything else resolvable.
      void this.flush();
    });
  }

  setTraits(traits: Traits, traitsOnce?: Traits): void {
    this.withUser('setTraits', (id) => this.identify(id, traits, traitsOnce));
  }

  setTraitsOnce(traits: Traits): void {
    this.withUser('setTraitsOnce', (id) => this.identify(id, undefined, traits));
  }

  unsetTraits(keys: string[]): void {
    this.withUser('unsetTraits', (id) => this.identify(id, undefined, undefined, { unset: keys }));
  }

  private withUser(method: string, fn: (id: string) => void): void {
    this.guarded(() => {
      const id = this.identity.userId;
      if (id === null) {
        this.logger.warn(`${method}() was called before identify(); traits need a user, so nothing was sent`);

        return;
      }
      fn(id);
    });
  }

  setUser(user: User | null): void {
    this.guarded(() => {
      if (user === null) {
        this.reset();

        return;
      }
      if (!isObject(user) || typeof user.id !== 'string') {
        this.logger.warn('setUser() needs { id } or null');

        return;
      }
      const { id, ...rest } = user;
      this.identify(id, rest as Traits);
    });
  }

  reset(): void {
    this.guarded(() => {
      if (this.closed) return;
      // Best effort, and safe: queued records already carry the identity they were captured with.
      void this.flush();
      this.identity.reset();
      this.crumbs.clear();
      this.tags = { ...this.o.initialScope.tags };
      this.context = { ...this.o.initialScope.context };
      this.supers = {};
      this.stores.data.remove(this.keys.sup);
      // First-touch attribution belonged to the person who just left. Deriving it again from the
      // logout page would hand the next person a referrer of "/logout", so it is simply gone.
      this.stores.data.remove(this.keys.attr);
      this.logger.debug('reset: new device id', { deviceId: this.identity.deviceId });
    });
  }

  register(properties: Props): void {
    this.guarded(() => {
      if (!isObject(properties)) return;
      Object.assign(this.supers, properties);
      this.saveSupers();
    });
  }

  registerOnce(properties: Props): void {
    this.guarded(() => {
      if (!isObject(properties)) return;
      for (const [key, value] of Object.entries(properties)) this.supers[key] ??= value;
      this.saveSupers();
    });
  }

  unregister(key: string): void {
    this.guarded(() => {
      if (typeof key !== 'string') return;
      delete this.supers[key];
      this.saveSupers();
    });
  }

  private saveSupers(): void {
    const persisted = normalize(this.supers, this.normalizeOptions);
    this.stores.data.set(this.keys.sup, JSON.stringify(persisted));
  }

  // Errors --------------------------------------------------------------------------------------

  captureException(error: unknown, hint?: CaptureContext): string {
    return this.guarded(() => this.capture(error, 'manual', hint?.handled ?? true, hint), '');
  }

  captureMessage(message: string, hint?: CaptureContext): string {
    return this.guarded(() => {
      if (!this.ready('captureMessage')) return '';
      const text = typeof message === 'string' ? message : safeString(message);
      let frames = this.o.attachStacktrace ? parseStack(new Error().stack) : [];
      // Crash-last: the last two frames are this method and its caller inside the facade.
      if (frames.length > 2) frames = frames.slice(0, -2);
      const exceptions = fromMessage(text, frames);

      // Synthetic: the stack, if any, is the SDK's own call site, not where anything failed.
      return this.emit(exceptions, true, 'manual', hint?.handled ?? true, hint ?? {}, hint?.level ?? 'info');
    }, '');
  }

  private captureGlobal(value: unknown, mechanism: GlobalMechanism, location?: { file: string; line: number; col: number }): void {
    this.guarded(() => {
      if (isMeaningless(value)) return;
      // The SDK's own request failing inside somebody else's `fetch` wrapper: not the page's error.
      if (isOwn(value)) {
        this.logger.debug('not reported: a failure of the SDK\'s own request', { mechanism });

        return;
      }
      this.capture(value, mechanism, false, undefined, location);
    });
  }

  private capture(
    error: unknown,
    mechanism: GlobalMechanism | 'manual',
    handled: boolean,
    hint: CaptureContext | undefined,
    location?: { file: string; line: number; col: number },
  ): string {
    if (!this.ready('captureException')) return '';
    if (isMeaningless(error)) {
      this.logger.warn('captureException() was given nothing to report');

      return '';
    }

    const value = unwrapBrowserValue(error);
    const coerced = coerce(value, [...DOM_COERCERS, ...CORE_COERCERS], {
      includeRawStack: this.o.includeRawStack,
      fallbackType: mechanism === 'onunhandledrejection' ? 'UnhandledRejection' : 'Error',
    });
    if (coerced.exceptions.length === 0) return '';

    // A cross-origin script gives the browser a location and no Error; fabricate the one frame.
    const first = coerced.exceptions[0]!;
    if (first.stack.length === 0 && location !== undefined) {
      first.stack = syntheticFrame(location.file, location.line, location.col);
    }

    return this.emit(coerced.exceptions, coerced.synthetic, mechanism, handled, hint ?? {}, hint?.level ?? 'error');
  }

  private emit(
    exceptions: WireException[],
    synthetic: boolean,
    mechanism: GlobalMechanism | 'manual',
    handled: boolean,
    hint: CaptureContext,
    level: Level,
  ): string {
    if (!this.o.errors) {
      this.logger.debug('errors is off; nothing was sent');

      return '';
    }
    const first = exceptions[0]!;
    const message = first.value;
    const headline = `${first.type}: ${message}`;

    if (isServerSuppressed(message, first.stack) || isExtensionError(first.stack)) {
      this.logger.debug('known noise; not sent', { message });

      return '';
    }
    if (!this.o.disableErrorDefaults && matches(DEFAULT_IGNORE, message)) return '';
    if (this.o.ignoreErrors.length > 0 && (matches(this.o.ignoreErrors, message) || matches(this.o.ignoreErrors, headline))) {
      this.logger.debug('ignored by ignoreErrors', { message });

      return '';
    }
    const file = crashFile(first.stack);
    if (file !== '') {
      if (this.o.denyUrls.length > 0 && matches(this.o.denyUrls, file)) {
        this.logger.debug('ignored by denyUrls', { file });

        return '';
      }
      if (this.o.allowUrls.length > 0 && !matches(this.o.allowUrls, file)) {
        this.logger.debug('not in allowUrls', { file });

        return '';
      }
    }
    if (this.o.dedupe && this.dedupe.isDuplicate(exceptionKey(exceptions))) {
      this.drop('deduplicated', 'error');
      this.logger.debug('repeat of an error sent moments ago; counted, not sent', { message });

      return '';
    }
    if (!this.errorValve.take() || !this.typeValve.take(first.type)) {
      this.drop('ratelimit', 'error');
      this.logger.warn(`more than ${this.o.maxErrorsPerMinute} errors in a minute; dropping until the valve refills`);

      return '';
    }
    if (!sampled(issueKey(exceptions), this.o.errorSampleRate)) {
      this.drop('sample_rate', 'error');

      return '';
    }

    for (const exception of exceptions) stampDebugIds(exception.stack);

    const id = hexId();
    const event: Record<string, unknown> = {
      event_id: id,
      timestamp: new Date().toISOString(),
      level: isLevel(level) ? level : 'error',
      exceptions,
      mechanism: { type: mechanism, handled, synthetic },
      ...(this.stores.persistent ? { device_id: this.identity.deviceId, session_id: this.identity.peekSessionId() } : {}),
      environment: this.o.environment,
      context: normalize({ ...pageContext(this.o), ...this.context, ...(hint.context ?? {}) }, this.normalizeOptions),
    };
    if (this.identity.userId !== null) event['user_id'] = this.identity.userId;
    if (this.o.release !== '') event['release'] = this.o.release;
    const tags = normalizeTags({ ...this.tags, ...(hint.tags ?? {}) }, MAX_TAGS, MAX_TAG_KEY_BYTES, MAX_TAG_VALUE_BYTES, (key) =>
      this.logger.warn(`tag "${key}" dropped: at most ${MAX_TAGS} tags`),
    );
    if (Object.keys(tags).length > 0) event['tags'] = tags;
    const crumbs = this.crumbs.list();
    if (crumbs.length > 0) event['breadcrumbs'] = crumbs;
    if (Array.isArray(hint.fingerprint) && hint.fingerprint.length > 0) {
      event['fingerprint'] = hint.fingerprint.slice(0, MAX_FINGERPRINT_PARTS).map((part) => truncateToBytes(safeString(part), MAX_FINGERPRINT_PART_BYTES));
    }

    const hooked = runHooks(this.o.beforeSend, event);
    if (hooked.value === null) {
      this.drop('before_send', 'error');
      if (hooked.threw !== undefined) this.logger.warn('beforeSend threw; the error was dropped', { error: safeString(hooked.threw) });

      return '';
    }

    const final = this.o.beforeSend.length > 0 ? this.renormalizeError(hooked.value) : hooked.value;
    const after = this.fire('error', final);
    if (!this.dispatcher.errors.push('error', final)) {
      this.drop('before_send', 'error');
      this.logger.warn('an error was dropped: beforeSend returned something that cannot be sent (a BigInt, a cycle, or a promise)');

      return '';
    }
    this.persist();
    for (const then of after) if (typeof then === 'function') attempt(then as () => void, undefined);
    // Errors go now: the page that produced one may be about to go away.
    void this.flush();

    return id;
  }

  addBreadcrumb(crumb: Partial<Breadcrumb>): void {
    this.guarded(() => {
      if (this.closed || this.inert !== null) return;
      const shaped = toBreadcrumb(crumb, Date.now);
      if (shaped === null) return;
      const hooked = runHooks(this.o.beforeBreadcrumb, shaped);
      if (hooked.value === null) return;
      this.crumbs.add(hooked.value);
      this.fire('crumb', hooked.value as unknown as Record<string, unknown>);
    });
  }

  setTag(key: string, value: string): void {
    this.guarded(() => {
      if (typeof key !== 'string' || key === '') return;
      this.tags[key] = safeString(value);
    });
  }

  setTags(tags: Record<string, string>): void {
    this.guarded(() => {
      if (!isObject(tags)) return;
      for (const [key, value] of Object.entries(tags)) this.setTag(key, value);
    });
  }

  setContext(context: Props | null): void {
    this.guarded(() => {
      if (context === null) this.context = {};
      else if (isObject(context)) Object.assign(this.context, context);
    });
  }

  scope(): Scope {
    return {
      setTag: (key, value) => this.setTag(key, value),
      setTags: (tags) => this.setTags(tags),
      setContext: (context) => this.setContext(context),
    };
  }

  /**
   * Run `work` with tags and context that are discarded afterwards, and return what it returns.
   *
   * Synchronous: the scope is restored when `work` returns, so tags set after an `await` inside it
   * are not isolated. A page has one person at a time and no async context to hang a scope on.
   * An exception from `work` is the application's and goes straight back to it, unreported: the
   * SDK changing control flow, or reporting an error the application is about to handle, would be
   * worse than useless. Anything but a function is refused with a warning, and the call returns
   * `undefined`.
   */
  withScope<T>(work: (scope: Scope) => T): T {
    if (typeof work !== 'function') {
      this.logger.warn(`withScope() needs a function to run, not ${show(work)}; nothing was run`);

      return undefined as T;
    }
    const tags = { ...this.tags };
    const context = { ...this.context };
    try {
      return work(this.scope());
    } finally {
      this.tags = tags;
      this.context = context;
    }
  }

  // Consent -------------------------------------------------------------------------------------

  optOut(): void {
    this.guarded(() => {
      if (this.o.cookielessMode === 'always') return void this.logger.debug('optOut() changes nothing: cookielessMode is always');
      // The visitor's own instruction, not a failure: nothing to report, and nowhere to report it.
      this.dispatcher.events.discardAll(null);
      this.dispatcher.errors.discardAll(null);
      this.persistence?.clear();
      if (this.o.cookielessMode === 'on_reject') {
        // A no removes what was stored and goes on counting cookieless; only the answer is kept.
        const waited = this.pending;
        this.pending = false;
        if (this.stores.persistent) {
          this.identity.erase();
          this.stores.data.remove(this.keys.sup);
          this.stores.data.remove(this.keys.attr);
          this.useStores('memory');
          this.useQueuePersistence();
        }
        this.identity.setConsent(false);
        if (waited) this.answeredPageview();
        this.logger.debug('declined: counting cookieless');

        return;
      }
      this.identity.setConsent(false);
      this.logger.debug('opted out');
    });
    this.fire('consent', {});
  }

  optIn(): void {
    this.guarded(() => {
      if (this.o.cookielessMode === 'always') return void this.logger.debug('optIn() changes nothing: cookielessMode is always');
      if (this.o.cookielessMode === 'on_reject') {
        const waited = this.pending;
        this.pending = false;
        const user = this.identity.userId;
        if (!this.stores.persistent && this.o.persistence !== 'memory' && this.inert === null) {
          this.stores.consent.remove(`${namespaceFor(this.o.writeKey)}_opt`);
          this.useStores(this.o.persistence);
          this.useQueuePersistence();
          const stored = (parseJson(this.stores.data.get(this.keys.sup)) as Props | undefined) ?? {};
          this.supers = { ...stored, ...this.supers };
          const attribution = initialAttribution(this.stores.data, this.keys.attr, this.o.sendDefaultPii);
          for (const [key, value] of Object.entries(attribution)) this.supers[key] ??= value;
        }
        this.identity.setConsent(true);
        // A user identified before the answer is linked to the new device, so what follows joins them.
        if (user !== null && this.stores.persistent) this.identify(user);
        if (waited) this.answeredPageview();
        this.scheduleFlush(0);
        this.logger.debug('accepted: storing ids');

        return;
      }
      this.identity.setConsent(true);
      this.logger.debug('opted in');
    });
    this.fire('consent', {});
  }

  hasOptedOut(): boolean {
    if (this.o.cookielessMode !== null) return this.identity.consent === 'denied';

    return !this.identity.allowed;
  }

  // Ids -----------------------------------------------------------------------------------------

  /** Empty when cookieless: there is no device id, and none is sent. */
  getDeviceId(): string {
    return this.stores.persistent ? this.identity.deviceId : '';
  }

  getSessionId(): string {
    return this.inert !== null || !this.stores.persistent ? '' : this.identity.peekSessionId();
  }

  getUserId(): string | null {
    return this.identity.userId;
  }

  // Lifecycle -----------------------------------------------------------------------------------

  /**
   * Send what is queued. True only when everything that was queued when the call started was
   * accepted; false while any of it is still held, retrying, or was refused. Reusable: a false
   * flush can be called again.
   */
  flush(): Promise<boolean> {
    if (this.inert !== null) return Promise.resolve(true);
    if (this.closing !== null) return this.closing;
    if (!this.sending) return Promise.resolve(true);

    return this.flushNow().catch((error: unknown) => {
      this.failed(error);

      return false;
    });
  }

  /**
   * Stop, and make one last bounded attempt to deliver. New captures are refused from the moment
   * it is called. Every call, including one made while the first is still running, gets the same
   * answer. Records it could not deliver stay in the persisted queue for the next page.
   */
  close(): Promise<boolean> {
    if (this.closing === null) {
      this.closed = true;
      this.closing = this.shutdown().catch((error: unknown) => {
        this.failed(error);

        return false;
      });
    }

    return this.closing;
  }

  private async flushNow(): Promise<boolean> {
    if (this.flushTimer !== null) {
      natives.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const ok = await this.dispatcher.flush();
    this.persist();
    if (this.closing === null && !this.dispatcher.isStopped) {
      if (this.dispatcher.pending > 0) this.scheduleFlush(Math.max(this.dispatcher.nextRetryIn(), this.o.flushIntervalMs));
      else if (!this.dispatcher.reports.isEmpty) this.scheduleFlush(REPORT_INTERVAL_MS);
    }

    return ok;
  }

  private async shutdown(): Promise<boolean> {
    if (this.flushTimer !== null) natives.clearTimeout(this.flushTimer);
    this.flushTimer = null;

    let ok = true;
    try {
      if (this.inert === null && this.sending) ok = await this.bounded(this.flushNow(), this.o.shutdownTimeout);
      if (!ok && this.dispatcher.pending > 0) {
        this.logger.warn(`close(): ${this.dispatcher.pending} record(s) were not delivered${this.persistence !== null ? '; they stay queued for the next page' : ''}`);
      }
    } catch {
      ok = false;
    } finally {
      for (const teardown of this.teardowns.splice(0)) {
        try {
          teardown();
        } catch {
          // Keep tearing down.
        }
      }
      this.instrumentation.teardown();
      this.dispatcher.stop();
      this.persist(true);
    }

    return ok;
  }

  /** The promise's answer, or false once `ms` has passed. */
  private bounded(work: Promise<boolean>, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = natives.setTimeout(() => resolve(false), ms);
      work.then(
        (value) => {
          natives.clearTimeout(timer);
          resolve(value);
        },
        () => {
          natives.clearTimeout(timer);
          resolve(false);
        },
      );
    });
  }

  // Internals -----------------------------------------------------------------------------------

  private ready(method: string): boolean {
    if (this.closed) {
      this.logger.warn(`${method}() after close() does nothing`);

      return false;
    }
    if (this.inert !== null) {
      this.logger.debug(`${method}(): inert (${this.inert})`);

      return false;
    }
    if (this.dispatcher.isStopped) {
      // Already said once, loudly, when the server refused the key or redirected.
      this.logger.debug(`${method}(): sending has stopped`);

      return false;
    }
    if (!this.sending) {
      this.logger.debug(`${method}(): opted out`);

      return false;
    }

    return true;
  }

  private afterCapture(): void {
    this.persist();
    if (this.dispatcher.events.length >= this.o.flushAt) void this.flush();
    else this.scheduleFlush(this.o.flushIntervalMs);
  }

  /** Count a record the SDK did not send, and make sure the count itself goes out. */
  private drop(reason: DropReason, category: Category): void {
    this.dispatcher.reports.record(reason, category);
    this.scheduleFlush(REPORT_INTERVAL_MS);
  }

  private rescheduleFlush(ms: number): void {
    if (this.flushTimer !== null) natives.clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.scheduleFlush(ms);
  }

  private scheduleFlush(ms: number): void {
    if (this.closed || this.flushTimer !== null) return;
    this.flushTimer = natives.setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, ms);
  }

  private persist(immediate = false): void {
    // A getter, not the arrays: a throttled write runs later, and must write the queue as it is then.
    this.persistence?.save(() => ({ events: this.dispatcher.events.peek(), errors: this.dispatcher.errors.peek() }), immediate);
  }

  /**
   * `visibilitychange` to hidden, then `pagehide` if the page is really going.
   *
   * The persisted copy is written FIRST: it is what survives if the send does not. A beacon's
   * records leave the queue at once, because a beacon never answers; its persisted copy stays for
   * the next page, which the server deduplicates by event id. A keepalive request's records leave
   * the queue on its 2xx, and until then a `pagehide` does not send them a second time.
   */
  private onUnload(): void {
    this.guarded(() => {
      if (this.closed || this.inert !== null) return;
      if (this.stores.persistent) this.identity.flushSession();
      this.engage();
      if (!this.sending || this.dispatcher.isStopped) return;
      this.persist(true);
      const requests = this.dispatcher.buildAll(this.handedOff);
      for (const { out, entries } of requests) this.sendUnload(out, entries);
      // Nothing queued, but drops counted: the last chance to send those counts from this page.
      if (requests.length === 0 && !this.dispatcher.reports.isEmpty) this.sendUnload(this.dispatcher.buildRequest('/v1/batch', [], true), []);
    });
  }

  /** Beacon or keepalive what fits; halve what does not; give up under the floor. */
  private sendUnload(out: Outbound, entries: readonly Entry[]): void {
    const queue = out.endpoint === '/v1/errors' ? this.dispatcher.errors : this.dispatcher.events;
    const result = this.transport.sendOnUnload(out, (accepted) => {
      for (const entry of entries) this.handedOff.delete(entry);
      if (!accepted) return;
      // Answered while the page was still here: exactly these records, wherever they are now.
      queue.remove(entries);
      this.dispatcher.commitReport(out);
      this.persist();
    });
    if (result === 'sent') {
      for (const entry of entries) this.handedOff.add(entry);

      return;
    }
    if (result === 'beacon') {
      queue.remove(entries);
      this.dispatcher.commitReport(out);

      return;
    }
    if (result === 'too_large' && entries.length > 1) {
      const half = Math.ceil(entries.length / 2);
      this.sendUnload(this.dispatcher.buildRequest(out.endpoint, entries.slice(0, half), out.reportTaken !== undefined), entries.slice(0, half));
      this.sendUnload(this.dispatcher.buildRequest(out.endpoint, entries.slice(half)), entries.slice(half));
    }
    // 'refused': the browser's quota is spent. The persisted copy goes out with the next page.
  }

  /** Payload keys past what the server allows alongside this event's context, dropped with a warning. */
  private capProperties(name: string, payload: Props, context: Props): Props {
    return capCombined(payload, context, MAX_PROPERTIES_PER_EVENT, (key) =>
      this.logger.warn(`property "${key}" on "${name}" was dropped: an event carries at most ${MAX_PROPERTIES_PER_EVENT} properties and context together`),
    );
  }

  /** A hook may have added anything. Its output meets the same limits the SDK's own did. */
  private renormalizeEvent(name: string, event: Record<string, unknown>): Record<string, unknown> {
    if (typeof event !== 'object' || event === null) return event;
    const out = { ...event };
    const context = isRecord(out['context']) ? normalize(out['context'], this.normalizeOptions) : {};
    if (isRecord(out['context'])) out['context'] = context;
    if (isRecord(out['payload'])) out['payload'] = this.capProperties(name, normalize(out['payload'], this.normalizeOptions), context);

    return out;
  }

  private renormalizeError(event: Record<string, unknown>): Record<string, unknown> {
    if (typeof event !== 'object' || event === null) return event;
    const out = { ...event };
    if (isRecord(out['context'])) out['context'] = normalize(out['context'], this.normalizeOptions);
    if (isRecord(out['tags'])) out['tags'] = normalizeTags(out['tags'], MAX_TAGS, MAX_TAG_KEY_BYTES, MAX_TAG_VALUE_BYTES);

    return out;
  }

  /** Take on the identity another tab wrote, together with the properties it registered. */
  private adoptSharedIdentity(): void {
    this.guarded(() => {
      if (this.closed || this.inert !== null) return;
      if (!this.identity.reload()) return;
      this.supers = (parseJson(this.stores.data.get(this.keys.sup)) as Props | undefined) ?? {};
      this.logger.debug('identity changed in another tab; adopted', { deviceId: this.identity.deviceId });
    });
  }

  /**
   * Bank the visible time since the last send and send it as an increment, with the deepest scroll
   * so far. Called on every hide, before every pageview, and on `pagehide`. A zero is never sent:
   * a second hide with nothing visible in between has nothing to say.
   */
  private engage(): void {
    const view = this.view;
    if (view === null || !this.o.engagement) return;
    const now = Date.now();
    if (view.since > 0) view.engaged += Math.max(0, now - view.since);
    view.since = natives.document?.visibilityState === 'visible' ? now : 0;
    const ms = Math.min(Math.round(view.engaged), MAX_ENGAGED_MS);
    if (ms <= 0) return;
    view.engaged = 0;
    this.measure();
    this.noteScroll();
    // The URL of the page it measured: on a route change the location has already moved on.
    this.record('$engagement', { $pageview_id: view.id, $engaged_ms: ms, $scroll_depth: view.scroll }, undefined, { $current_url: view.url });
  }

  /** How much of the page has been on screen, in percent: 100 for a page that fits the viewport. */
  private noteScroll(): void {
    const view = this.view;
    const win = natives.window;
    if (view === null || win === undefined) return;
    const depth = this.docHeight <= win.innerHeight ? 100 : Math.min(100, Math.round(((win.scrollY + win.innerHeight) / this.docHeight) * 100));
    if (depth > view.scroll) view.scroll = depth;
  }

  private measure(): void {
    const body = natives.document?.body;
    const root = natives.document?.documentElement;
    this.docHeight = Math.max(body?.scrollHeight ?? 0, body?.offsetHeight ?? 0, body?.clientHeight ?? 0, root?.scrollHeight ?? 0, root?.offsetHeight ?? 0, root?.clientHeight ?? 0);
  }

  /** Every public method's body runs in here. Whatever it throws is reported and the caller gets `fallback`. */
  private guarded<T>(fn: () => T, fallback?: T): T {
    return attempt(fn, fallback as T, (error) => this.failed(error));
  }

  private failed(error: unknown): void {
    this.logger.error('internal failure', { error: safeString(error) });
    try {
      this.o.onError?.(error instanceof Error ? error : new Error(safeString(error)));
    } catch {
      // The customer's handler threw. Nothing more can be done about that here.
    }
  }
}

/** How this document was reached: `navigate`, `reload`, `back_forward` or `prerender`. */
function loadType(): string {
  try {
    const nav = performance.getEntriesByType('navigation')[0] as (PerformanceNavigationTiming & { activationStart?: number }) | undefined;
    if (nav === undefined) return 'navigate';

    return (nav.activationStart ?? 0) > 0 ? 'prerender' : nav.type;
  } catch {
    return 'navigate';
  }
}

/** The owner's own browser, excluded without code: `localStorage.vinktar_ignore = 'true'`. */
function ignoredBrowser(): boolean {
  try {
    return natives.window?.localStorage.getItem('vinktar_ignore') === 'true';
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
