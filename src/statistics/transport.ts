import { STATISTICS_ENDPOINT, type QueuedEvent } from './events';

export async function transmitStatistics(pending: readonly QueuedEvent[], epoch: number, signal: AbortSignal) {
  const response = await fetch(STATISTICS_ENDPOINT, {
    method: 'POST', credentials: 'omit', cache: 'no-store', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ epoch, events: pending.map(({ epoch: _epoch, ...event }) => event) }),
  });
  if (response.status === 409) {
    return { state: 'changed', config: await response.json() } as const;
  }
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After'));
    return { state: 'limited', seconds: Number.isFinite(seconds) ? Math.min(Math.max(60, seconds), 86_400) : 900 } as const;
  }
  if (response.status !== 200) throw new Error('Batch not confirmed');
  const result = await response.json();
  if (!Array.isArray(result.accepted) || !Array.isArray(result.discarded)) throw new Error('Acknowledgement missing');
  const acknowledged = new Set([...result.accepted, ...result.discarded]);
  const ids = pending.filter(({ id }) => acknowledged.has(id)).map(({ id }) => id);
  return { state: 'received', ids, partial: ids.length < pending.length } as const;
}
