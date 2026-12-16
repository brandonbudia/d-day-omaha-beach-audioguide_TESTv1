import { MAX_BATCH, STATISTICS_SYNC, STATISTICS_WITHDRAW } from '../src/statistics/events';
import { createStatisticsQueue } from '../src/statistics/queue';
import { transmitStatistics } from '../src/statistics/transport';

type SyncEvent = ExtendableEvent & { tag: string };
type ExtendableEvent = Event & { waitUntil(task: Promise<unknown>): void };
const worker = self as unknown as {
  addEventListener(type: 'sync', callback: (event: SyncEvent) => void): void;
  addEventListener(type: 'message', callback: (event: MessageEvent) => void): void;
  registration: { sync?: { register(tag: string): Promise<void> } };
};
const queue = typeof indexedDB === 'undefined' ? undefined : createStatisticsQueue(indexedDB);
let sending: AbortController | undefined;

async function sync() {
  if (!queue || sending) return;
  const attempt = new AbortController();
  sending = attempt;
  try {
    const epoch = await queue.permittedEpoch(Date.now());
    if (epoch === undefined) return;
    const batch = await queue.batch(epoch, Date.now());
    if (!batch.length || attempt.signal.aborted || await queue.permittedEpoch(Date.now()) !== epoch) return;
    const result = await transmitStatistics(batch, epoch, attempt.signal);
    if (attempt.signal.aborted) return;
    if (result.state === 'changed') await queue.clear(epoch);
    if (result.state === 'received') {
      await queue.acknowledge(result.ids);
      if (batch.length === MAX_BATCH && !result.partial) await worker.registration.sync?.register(STATISTICS_SYNC);
    }
  } catch (error) {
    if (!attempt.signal.aborted) throw error;
  } finally { sending = undefined; }
}

worker.addEventListener('sync', (event) => {
  if (event.tag === STATISTICS_SYNC) event.waitUntil(sync());
});
worker.addEventListener('message', (event) => {
  if (event.data?.type === STATISTICS_WITHDRAW) sending?.abort();
});
