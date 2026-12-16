import { MAX_BATCH, MAX_PENDING, MAX_QUEUE_AGE, SESSION_GAP, type QueuedEvent, type VisitEvent } from './events';

type Session = { key: 'activity'; epoch: number; at: number };
type Permit = { key: 'consent'; epoch: number; expires: number };
type Transaction<T> = (events: IDBObjectStore, activity: IDBObjectStore, result: (value: T) => void) => void;

export function createStatisticsQueue(factory: IDBFactory, name = 'dday-visit-statistics-v1') {
  let connection: Promise<IDBDatabase> | undefined;
  const open = () => connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(name, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('events', { keyPath: 'id' }).createIndex('at', 'at');
      request.result.createObjectStore('session', { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { connection = undefined; reject(request.error); };
  });

  async function transaction<T>(work: Transaction<T>) {
    const database = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = database.transaction(['events', 'session'], 'readwrite');
      let value: T;
      tx.oncomplete = () => resolve(value);
      tx.onabort = () => reject(tx.error);
      work(tx.objectStore('events'), tx.objectStore('session'), (result) => { value = result; });
    });
  }

  return {
    permit(epoch: number, expires: number) {
      return transaction<void>((_events, state) => { state.put({ key: 'consent', epoch, expires } satisfies Permit); });
    },
    permittedEpoch(now: number) {
      return transaction<number | undefined>((_events, state, finish) => {
        const request = state.get('consent');
        request.onsuccess = () => {
          const permit: Permit | undefined = request.result;
          finish(permit && permit.expires > now ? permit.epoch : undefined);
        };
      });
    },
    append(event: VisitEvent, epoch: number, stillAllowed: () => boolean) {
      return transaction<void>((events, activity) => {
        const request = activity.get('activity');
        request.onsuccess = () => {
          if (!stillAllowed()) return;
          const previous = request.result as Session | undefined;
          const newSession = previous?.epoch !== epoch || event.at - previous.at >= SESSION_GAP;
          const rows: QueuedEvent[] = [];
          if (newSession) {
            rows.push({ id: crypto.randomUUID(), epoch, kind: 'session', at: event.at, language: event.language, network: event.network });
          }
          if (event.kind !== 'session') rows.push({ ...event, id: crypto.randomUUID(), epoch });
          if (newSession || event.at > (previous?.at ?? 0)) {
            activity.put({ key: 'activity', at: event.at, epoch } satisfies Session);
          }
          const count = events.count();
          count.onsuccess = () => {
            let excess = count.result + rows.length - MAX_PENDING;
            if (excess > 0) {
              const oldest = events.index('at').openCursor();
              oldest.onsuccess = () => {
                if (!oldest.result || excess-- <= 0) return;
                oldest.result.delete();
                oldest.result.continue();
              };
            }
            for (const row of rows) events.add(row);
          };
        };
      });
    },
    batch(epoch: number, now: number) {
      return transaction<QueuedEvent[]>((events, _activity, finish) => {
        const found: QueuedEvent[] = [];
        const request = events.index('at').openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor || found.length === MAX_BATCH) { finish(found); return; }
          const item = cursor.value as QueuedEvent;
          if (item.epoch !== epoch || item.at < now - MAX_QUEUE_AGE) cursor.delete();
          else found.push(item);
          cursor.continue();
        };
      });
    },
    acknowledge(ids: readonly string[]) {
      return transaction<void>((events) => { for (const id of ids) events.delete(id); });
    },
    expire(now: number) {
      return transaction<void>((events) => {
        const request = events.index('at').openCursor(IDBKeyRange.upperBound(now - MAX_QUEUE_AGE, true));
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor) { cursor.delete(); cursor.continue(); }
        };
      });
    },
    clear(epoch?: number) {
      return transaction<void>((events, state) => {
        const wipe = () => { events.clear(); state.clear(); };
        if (epoch === undefined) { wipe(); return; }
        const request = state.get('consent');
        request.onsuccess = () => { if (request.result?.epoch === epoch) wipe(); };
      });
    },
  };
}
