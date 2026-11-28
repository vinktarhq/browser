import { natives } from './browser/natives.js';
import type { Vinktar } from './client.js';
import { replay, type ReplayOptions } from './replay.js';

/**
 * The CDN replay bundle, loaded by the core tag when it has `data-replay`. Options come from the
 * same tag: `data-replay-sample-rate`, `data-replay-on-error-sample-rate`, `data-replay-mask-all-text`
 * and `data-replay-mask-all-inputs`.
 */
const win = natives.window as (Window & { __vinktar_client__?: Vinktar }) | undefined;
try {
  const tag = natives.document?.querySelector('script[data-replay]');
  const read = (name: string): string | null => tag?.getAttribute(`data-replay-${name}`) ?? null;
  const number = (name: string): number | undefined => (read(name) === null ? undefined : Number(read(name)));
  const flag = (name: string): boolean | undefined => (read(name) === null ? undefined : !['false', '0', 'off'].includes(read(name)!));
  const options = Object.fromEntries(
    Object.entries({
      sampleRate: number('sample-rate'),
      onErrorSampleRate: number('on-error-sample-rate'),
      maskAllText: flag('mask-all-text'),
      maskAllInputs: flag('mask-all-inputs'),
    }).filter(([, value]) => value !== undefined),
  ) as ReplayOptions;
  win?.__vinktar_client__?.addIntegration(replay(options));
} catch (error) {
  natives.console.error(`[vinktar] replay failed to start: ${String(error)}`);
}
