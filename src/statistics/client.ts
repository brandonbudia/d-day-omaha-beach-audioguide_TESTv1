import type { SupportedLanguage } from '../i18n/translations';
import { MAX_BATCH, STATISTICS_ENDPOINT, STATISTICS_SYNC, STATISTICS_WITHDRAW, type NetworkObservation, type VisitEvent } from './events';
import { createStatisticsQueue } from './queue';
import { transmitStatistics } from './transport';

const choiceKey = 'dday-statistics-choice-v1';
const choiceLifetime = 180 * 24 * 60 * 60 * 1000;
const onlineEvidence = 90_000;
const delay = 15_000;
type Config = { enabled: boolean; epoch: number };
type Choice = { accepted: boolean; expires: number; epoch: number };
export type StatisticsPreference = { available: boolean; choice: boolean | undefined };

function isConfig(value: unknown): value is Config {
  const config = value as Config | undefined;
  return !!config && typeof config.enabled === 'boolean' && Number.isSafeInteger(config.epoch) && config.epoch >= 0;
}

function readChoice(includeExpired = false): Choice | undefined {
  if (typeof window === 'undefined') return;
  try {
    const stored = JSON.parse(localStorage.getItem(choiceKey) ?? 'null') as Choice | null;
    if (stored && typeof stored.accepted === 'boolean' && Number.isSafeInteger(stored.epoch) &&
      Number.isFinite(stored.expires) && (stored.expires > Date.now() || includeExpired)) return stored;
  } catch { /* The guide also works with private or unavailable storage. */ }
}

function createVisitStatistics() {
  const subscribers = new Set<() => void>();
  const networkSubscribers = new Set<() => void>();
  let choice = readChoice();
  let config: Config | undefined = choice?.accepted ? { enabled: true, epoch: choice.epoch } : undefined;
  let preference: StatisticsPreference = { available: Boolean(config?.enabled), choice: choice?.accepted };
  let queue: ReturnType<typeof createStatisticsQueue> | undefined;
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = 0;
  let lastContact = 0;
  let previousNetwork: NetworkObservation = 'unknown';
  let retries = 0;
  let retryAfter = 0;
  let initialLanguage: SupportedLanguage = 'fr';
  let started = false;
  let online = false;
  let checking = false;

  const allowed = () => config?.enabled === true && choice?.accepted === true &&
    choice.epoch === config.epoch && choice.expires > Date.now();
  const storage = () => queue ??= createStatisticsQueue(indexedDB);
  const observation = (): NetworkObservation => online === false ? 'offline' :
    Date.now() - lastContact < onlineEvidence ? 'online' : 'unknown';

  function updatePreference() {
    const next = { available: config?.enabled === true || allowed(), choice: choice?.accepted };
    if (next.available === preference.available && next.choice === preference.choice) return;
    preference = next;
    for (const listener of subscribers) listener();
  }

  function updateNetwork() {
    const next = observation();
    if (next === previousNetwork) return;
    for (const listener of networkSubscribers) listener();
    previousNetwork = next;
  }

  function discardLocal() {
    controller?.abort();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (typeof navigator !== 'undefined') navigator.serviceWorker?.controller?.postMessage({ type: STATISTICS_WITHDRAW });
    if (queue) void queue.clear().catch(() => undefined);
  }

  function backgroundSync() {
    if (!allowed() || !navigator.serviceWorker || !('SyncManager' in window)) return;
    void navigator.serviceWorker.getRegistration().then((registration) => {
      const capable = registration as (ServiceWorkerRegistration & { sync?: { register(tag: string): Promise<void> } }) | undefined;
      if (allowed()) return capable?.sync?.register(STATISTICS_SYNC);
    }).catch(() => undefined);
  }

  function applyConfig(next: Config) {
    const old = config;
    config = next;
    if (choice?.accepted && (!next.enabled || next.epoch !== choice.epoch)) {
      choice = undefined;
      try { localStorage.removeItem(choiceKey); } catch { /* No retained opt-in. */ }
      if (!queue && old?.enabled) try { storage(); } catch { /* No local database available. */ }
      discardLocal();
    }
    updatePreference();
  }

  async function checkConfig() {
    if (checking || !online) return;
    checking = true;
    try {
      const response = await fetch(STATISTICS_ENDPOINT, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(6000), redirect: 'error' });
      if (!response.ok || !response.headers.get('Content-Type')?.includes('application/json')) return;
      const result: unknown = await response.json();
      if (isConfig(result)) {
        updateNetwork();
        lastContact = Date.now();
        updateNetwork();
        applyConfig(result);
      }
    } catch { /* Leave offline events available for a later acknowledgement. */ }
    finally { checking = false; }
  }

  function schedule(milliseconds = delay) {
    if (!online || !allowed()) return;
    const when = Math.max(Date.now() + milliseconds, retryAfter);
    if (timer !== undefined && due <= when) return;
    if (timer !== undefined) clearTimeout(timer);
    due = when;
    timer = setTimeout(() => { timer = undefined; void send(); }, Math.max(0, when - Date.now()));
  }

  async function send() {
    const epoch = config?.epoch;
    if (controller || !online || !allowed() || epoch === undefined) return;
    if (Date.now() < retryAfter) { schedule(); return; }
    const signal = new AbortController();
    controller = signal;
    let remaining = false;
    try {
      const pending = await storage().batch(epoch, Date.now());
      if (!pending.length || !allowed() || signal.signal.aborted) return;
      const result = await transmitStatistics(pending, epoch, signal.signal);
      if (signal.signal.aborted) return;
      if (result.state === 'changed') {
        if (isConfig(result.config)) applyConfig(result.config);
        else throw new Error('Unknown statistics configuration');
        return;
      }
      if (result.state === 'limited') {
        retryAfter = Date.now() + result.seconds * 1000;
        throw new Error('Batch limited');
      }
      if (result.ids.length) await storage().acknowledge(result.ids);
      updateNetwork();
      lastContact = Date.now();
      updateNetwork();
      if (result.partial) throw new Error('Batch partially confirmed');
      retries = 0;
      retryAfter = 0;
      remaining = pending.length === MAX_BATCH;
    } catch {
      if (signal.signal.aborted) return;
      updateNetwork();
      lastContact = 0;
      updateNetwork();
      retryAfter = Math.max(retryAfter, Date.now() + Math.min(300_000, 15_000 * 2 ** retries));
      retries = Math.min(5, retries + 1);
      remaining = true;
    } finally { controller = undefined; }
    if (remaining) schedule(2000);
  }

  function record(event: VisitEvent) {
    const epoch = config?.epoch;
    if (!allowed() || epoch === undefined) return;
    try {
      void storage().append(event, epoch, () => allowed() && config?.epoch === epoch)
        .then(() => { if (!online) backgroundSync(); else schedule(); }, () => undefined);
    } catch { /* Measurement must not interrupt a visit. */ }
  }

  function session() {
    record({ kind: 'session', at: Date.now(), language: initialLanguage, network: observation() });
  }

  function connection() {
    updateNetwork();
    online = navigator.onLine;
    lastContact = 0;
    updateNetwork();
    if (online) {
      if (allowed()) schedule(0);
      else void checkConfig();
    }
  }

  return {
    start(language: SupportedLanguage) {
      initialLanguage = language;
      if (started || typeof window === 'undefined' || typeof indexedDB === 'undefined') return;
      started = true;
      online = navigator.onLine;
      updateNetwork();
      if (allowed() && choice) {
        const current = choice;
        void storage().expire(Date.now()).then(() => {
          if (choice === current && allowed()) return storage().permit(current.epoch, current.expires);
        }).catch(() => undefined);
      } else if (readChoice(true)?.accepted) {
        try { storage(); localStorage.removeItem(choiceKey); } catch { /* No retained opt-in. */ }
        discardLocal();
      }
      session();
      void checkConfig();
      window.addEventListener('online', connection);
      window.addEventListener('offline', connection);
      window.addEventListener('pageshow', () => { if (allowed()) schedule(0); });
      window.addEventListener('storage', (event) => {
        if (event.key !== choiceKey) return;
        const previous = choice;
        choice = readChoice();
        if (!choice?.accepted) {
          if (previous?.accepted) try { storage(); } catch { /* Storage is unavailable. */ }
          discardLocal();
        } else if (choice.epoch !== config?.epoch) void checkConfig();
        updatePreference();
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState !== 'visible') return;
        if (allowed()) schedule(0);
        else void checkConfig();
      });
    },
    choose(accepted: boolean) {
      if (accepted && !config?.enabled) return;
      const wasAllowed = allowed();
      choice = { accepted, expires: Date.now() + choiceLifetime, epoch: config?.epoch ?? 0 };
      try { localStorage.setItem(choiceKey, JSON.stringify(choice)); } catch { /* Choice applies to this page. */ }
      if (!accepted && wasAllowed) {
        try { storage(); } catch { /* Storage is unavailable. */ }
        discardLocal();
      }
      updatePreference();
      if (accepted) {
        const current = choice;
        void storage().permit(current.epoch, current.expires).then(() => {
          if (choice === current) session();
        }).catch(() => undefined);
      }
    },
    getSnapshot: () => preference,
    subscribe(listener: () => void) { subscribers.add(listener); return () => { subscribers.delete(listener); }; },
    onNetworkChange(listener: () => void) { networkSubscribers.add(listener); },
    /** A recent successful network request is required before classifying a connected action as online. */
    observation,
    epoch: () => allowed() ? config?.epoch : undefined,
    record,
  };
}

export const visitStatistics = createVisitStatistics();
