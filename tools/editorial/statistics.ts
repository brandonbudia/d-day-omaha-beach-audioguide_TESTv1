import { LANGUAGES } from './draft.mjs';

type Value = number | string | null;
interface StatisticsStatement {
  bind(...parameters: Value[]): StatisticsStatement;
  first<Row>(): Promise<Row | null>;
}
export interface StatisticsDatabase {
  prepare(query: string): StatisticsStatement;
  batch<Row = unknown>(statements: StatisticsStatement[]): Promise<{ success: boolean; results: Row[] }[]>;
}

const dayMs = 86_400_000;
const maxQueueAge = 7 * dayMs;
const dailyLimit = 6000;
const receiptCapacity = 50_000;
const rollupCapacity = 100_000;
const reportDays = 366;
const batchLimit = 32;
const maxListenMilliseconds = 60_000;
const bodyLimit = 12 * 1024;
const retentions = new Set([30, 90, 365]);
const networks = new Set(['online', 'offline', 'unknown']);
const stationKinds = new Set(['station', 'play', 'complete', 'listen']);
const kinds = new Set(['session', 'station', 'play', 'complete', 'listen', 'pack']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const stationCode = /^(0[1-9]|[1-9][0-9])$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const parisDate = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });

type SettingsRow = { enabled: number; epoch: number; retentionDays: number; historyFloor: string };
type PrivacyApproval = { controller: string; contact: string; noticeUrl: string; retentionDays: number; approvedAt: number };
const privacyQuery = 'SELECT controller, contact, notice_url AS noticeUrl, retention_days AS retentionDays, approved_at AS approvedAt FROM statistics_privacy WHERE slot = 1';
export async function initializeStatisticsPrivacy(db: StatisticsDatabase | undefined) {
  if (!db) return;
  const exists = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'statistics_privacy'").first();
  if (exists) return;
  const [result] = await db.batch([db.prepare(`CREATE TABLE IF NOT EXISTS statistics_privacy (
    slot INTEGER PRIMARY KEY CHECK (slot = 1),
    controller TEXT NOT NULL, contact TEXT NOT NULL, notice_url TEXT NOT NULL,
    retention_days INTEGER NOT NULL CHECK (retention_days IN (30, 90, 365)),
    approved_at INTEGER NOT NULL, approved_by TEXT NOT NULL
  )`)]);
  if (!result.success) throw new Error('Migration de confidentialité non confirmée.');
}

export async function statisticsPrivacyApproved(db: StatisticsDatabase | undefined) {
  if (!db) return false;
  try {
    return !!await db.prepare('SELECT 1 AS approved FROM statistics_privacy p JOIN statistics_settings s ON s.slot = p.slot AND s.retention_days = p.retention_days WHERE p.slot = 1').first();
  } catch { return false; }
}
type Event = { id: string; at: number; network: string; language: string; kind: string; station: string; milliseconds: number;
  start?: { at: number; network: string } };
type Receipt = Omit<Event, 'at' | 'start'> & {
  day: string;
  late: number;
  expiresAt: number;
  startedDay?: string;
  startedNetwork?: string;
};
export type StatisticsRow = {
  day: string | null;
  station: string | null;
  language: string | null;
  network: string;
  sessions: number;
  consultations: number;
  starts: number;
  completions: number;
  cohortCompletions: number;
  listenMs: number;
  downloads: number;
  late: number;
  events: number;
};

class StatisticsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

const settingsQuery = 'SELECT enabled, epoch, retention_days AS retentionDays, history_floor AS historyFloor FROM statistics_settings WHERE slot = 1';
const response = (value: object, status = 200, headers?: Record<string, string>) =>
  Response.json(value, { status, headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', ...headers } });

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const languageCodes: ReadonlySet<string> = new Set(LANGUAGES);

function dayInParis(at: number) {
  const parts = Object.fromEntries(parisDate.formatToParts(at).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function calendarDate(day: string) {
  const value = Date.parse(day);
  if (!datePattern.test(day) || !Number.isFinite(value) || new Date(value).toISOString().slice(0, 10) !== day) {
    throw new StatisticsError(400, 'Date statistique invalide.');
  }
  return value;
}

function firstRetainedDay(today: string, retentionDays: number) {
  return new Date(calendarDate(today) - (retentionDays - 1) * dayMs).toISOString().slice(0, 10);
}

function retentionCutoff(today: string, settings: SettingsRow) {
  const cutoff = firstRetainedDay(today, settings.retentionDays);
  return cutoff < settings.historyFloor ? settings.historyFloor : cutoff;
}

async function jsonBody(request: Request) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new StatisticsError(415, 'Le format JSON est requis.');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new StatisticsError(400, 'La requête est vide.');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let length = 0;
  let content = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > bodyLimit) throw new StatisticsError(413, 'La taille du lot dépasse la limite autorisée.');
      content += decoder.decode(value, { stream: true });
    }
    return JSON.parse(content + decoder.decode()) as unknown;
  } catch (error) {
    if (error instanceof StatisticsError) throw error;
    throw new StatisticsError(400, 'Le document JSON est invalide.');
  } finally { await reader.cancel().catch(() => undefined); }
}

function checkOrigin(request: Request) {
  if (request.headers.get('Origin') !== new URL(request.url).origin) {
    throw new StatisticsError(403, 'Origine non autorisée.');
  }
}

function parseEvent(value: unknown): Event {
  if (!isRecord(value) || Object.keys(value).some((key) =>
    !['id', 'at', 'network', 'language', 'kind', 'station', 'milliseconds', 'startedAt', 'startedNetwork'].includes(key))) {
    throw new StatisticsError(400, 'Un événement ne respecte pas le schéma statistique.');
  }
  const { id, at, network, language, kind, station, milliseconds, startedAt, startedNetwork } = value;
  if (typeof id !== 'string' || !uuid.test(id) || typeof at !== 'number' || !Number.isSafeInteger(at) ||
      typeof network !== 'string' || !networks.has(network) || typeof language !== 'string' || !languageCodes.has(language) ||
      typeof kind !== 'string' || !kinds.has(kind) ||
      (stationKinds.has(kind) ? typeof station !== 'string' || !stationCode.test(station) : station !== undefined) ||
      (kind === 'listen' ? typeof milliseconds !== 'number' || !Number.isInteger(milliseconds) ||
        milliseconds < 1 || milliseconds > maxListenMilliseconds : milliseconds !== undefined)) {
    throw new StatisticsError(400, 'Un événement contient des valeurs invalides.');
  }
  const started = typeof startedAt === 'number' && Number.isSafeInteger(startedAt) && startedAt <= at &&
    startedAt > at - maxQueueAge && typeof startedNetwork === 'string' && networks.has(startedNetwork);
  if ((startedAt !== undefined || startedNetwork !== undefined) && (!started || kind !== 'complete')) {
    throw new StatisticsError(400, 'Le début déclaré de l’écoute est invalide.');
  }
  return { id, at, network, language, kind, station: typeof station === 'string' ? station : '',
    milliseconds: typeof milliseconds === 'number' ? milliseconds : 0,
    ...(started ? { start: { at: startedAt, network: startedNetwork } } : {}) };
}

const insertReceipts = `
  INSERT INTO statistics_receipt (
    id, expires_at, received_day, day, station, language, network, kind, milliseconds, late, started_day, started_network
  )
  SELECT item.value->>'id', item.value->>'expiresAt', ?2, item.value->>'day', item.value->>'station',
    item.value->>'language', item.value->>'network', item.value->>'kind', item.value->>'milliseconds', item.value->>'late',
    item.value->>'startedDay', item.value->>'startedNetwork'
  FROM json_each(?1) item
  WHERE EXISTS (SELECT 1 FROM statistics_settings WHERE slot = 1 AND enabled = 1 AND epoch = ?3)
    AND NOT EXISTS (SELECT 1 FROM statistics_receipt WHERE id = item.value->>'id')
  LIMIT MAX(0, MIN(
    ?4 - COALESCE((SELECT received FROM statistics_budget WHERE utc_day = ?2), 0),
    (SELECT ?5 - receipts FROM statistics_storage WHERE slot = 1),
    (SELECT (?6 - rollups) / 2 FROM statistics_storage WHERE slot = 1)
  ))
`;

async function receiveBatch(request: Request, db: StatisticsDatabase, now: number) {
  checkOrigin(request);
  const raw = await jsonBody(request);
  if (!isRecord(raw) || Object.keys(raw).length !== 2 || typeof raw.epoch !== 'number' || !Number.isSafeInteger(raw.epoch) ||
      raw.epoch < 1 || !Array.isArray(raw.events) || raw.events.length < 1 || raw.events.length > batchLimit) {
    throw new StatisticsError(400, 'La requête doit contenir au plus 32 événements et une version de collecte.');
  }
  const events = new Map(raw.events.map((item) => {
    const parsed = parseEvent(item);
    return [parsed.id, parsed];
  }));
  const received = dayInParis(now);
  const valid: Receipt[] = [];
  const discarded: string[] = [];
  for (const { at, start, ...event } of events.values()) {
    if (at <= now - maxQueueAge || at > now + 5 * 60_000) {
      discarded.push(event.id);
      continue;
    }
    const day = dayInParis(at);
    valid.push({ ...event, day, late: Number(received > day || now - at >= 30 * 60_000), expiresAt: at + maxQueueAge,
      ...(start ? { startedDay: dayInParis(start.at), startedNetwork: start.network } : {}) });
  }
  // The aggregate trigger runs only for new receipts. Reading acknowledgements in the same
  // transaction also covers a retry after the first response was lost or a concurrent tab sent it.
  const [settings, insertion, acknowledgement] = await db.batch<SettingsRow | { id: string }>([
    db.prepare(settingsQuery),
    db.prepare(insertReceipts).bind(JSON.stringify(valid), Math.floor(now / dayMs), raw.epoch, dailyLimit, receiptCapacity, rollupCapacity),
    db.prepare('SELECT id FROM statistics_receipt WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(valid.map(({ id }) => id))),
  ]);
  if (![settings, insertion, acknowledgement].every((result) => result.success)) throw new Error('D1 did not commit the batch.');
  const config = settings.results[0] as SettingsRow | undefined;
  if (!config) throw new Error('Statistics migration missing.');
  if (!config.enabled || config.epoch !== raw.epoch) {
    return response({ enabled: !!config.enabled, epoch: config.epoch, accepted: [] }, 409);
  }
  const accepted = (acknowledgement.results as { id: string }[]).map(({ id }) => id);
  const limited = accepted.length !== valid.length;
  const waitSeconds = Math.ceil((dayMs - now % dayMs) / 1000);
  return response({ accepted, discarded }, limited && !accepted.length && !discarded.length ? 429 : 200,
    limited ? { 'Retry-After': String(waitSeconds) } : undefined);
}

function errorResponse(error: unknown) {
  if (error instanceof StatisticsError) return response({ error: error.message }, error.status);
  return response({ error: 'Le service de statistiques est temporairement indisponible.' }, 503, { 'Retry-After': '900' });
}

export async function serveStatisticsPublic(request: Request, db: StatisticsDatabase | undefined, now = Date.now()) {
  try {
    if (request.method === 'GET') {
      const settings = await db?.prepare(settingsQuery).first<SettingsRow>();
      return response({ enabled: !!settings?.enabled, epoch: settings?.epoch ?? 0 });
    }
    if (request.method !== 'POST') return response({ error: 'Méthode indisponible.' }, 405, { Allow: 'GET, POST' });
    if (!db) return response({ enabled: false, epoch: 0, accepted: [] }, 409);
    return await receiveBatch(request, db, now);
  } catch (error) { return errorResponse(error); }
}

const measures = `
  SUM(sessions) AS sessions, SUM(consultations) AS consultations, SUM(starts) AS starts,
  SUM(completions) AS completions, SUM(cohort_completions) AS cohortCompletions, SUM(listen_ms) AS listenMs, SUM(downloads) AS downloads,
  SUM(late) AS late, SUM(events) AS events`;
const reportQuery = `
  WITH selected AS MATERIALIZED (
    SELECT * FROM statistics_daily WHERE day BETWEEN ?1 AND ?2
      AND (?3 IS NULL OR station = ?3) AND (?4 IS NULL OR language = ?4) AND (?5 IS NULL OR network = ?5)
  )
  SELECT 'timeline' AS scope, day, NULL AS station, NULL AS language, network, ${measures}
  FROM selected GROUP BY day, network
  UNION ALL
  SELECT 'stations', NULL, station, language, network, ${measures}
  FROM selected WHERE station <> '' GROUP BY station, language, network
  UNION ALL
  SELECT 'languages', NULL, NULL, language, network, ${measures}
  FROM selected GROUP BY language, network
  ORDER BY scope, day, station, language, network
`;

function parseReportPeriod(search: URLSearchParams, today: string) {
  const start = search.get('start') || firstRetainedDay(today, 30);
  const end = search.get('end') || today;
  const days = (calendarDate(end) - calendarDate(start)) / dayMs + 1;
  if (days < 1 || days > reportDays) throw new StatisticsError(400, 'Choisissez une période de 366 jours maximum.');
  const station = search.get('station');
  const language = search.get('language');
  const network = search.get('network');
  if ((station !== null && !stationCode.test(station)) || (language !== null && !languageCodes.has(language)) ||
      (network !== null && !networks.has(network))) throw new StatisticsError(400, 'Le filtre statistique est invalide.');
  return { start, end, station, language, network };
}

function adminSettings(settings: SettingsRow, allowEnable: boolean) {
  return { enabled: !!settings.enabled, retentionDays: settings.retentionDays, canEnable: allowEnable };
}

async function updateSettings(request: Request, db: StatisticsDatabase, allowEnable: boolean, now: number, requirePrivacy: boolean) {
  checkOrigin(request);
  const input = await jsonBody(request);
  if (!isRecord(input) || Object.keys(input).length !== 2 || typeof input.enabled !== 'boolean' ||
      typeof input.retentionDays !== 'number' || !retentions.has(input.retentionDays)) {
    throw new StatisticsError(400, 'Les paramètres statistiques sont invalides.');
  }
  if (input.enabled && !allowEnable) {
    throw new StatisticsError(409, 'L’activation reste bloquée jusqu’à la validation des paramètres de confidentialité.');
  }
  const floor = firstRetainedDay(dayInParis(now), input.retentionDays);
  const next = await db.prepare(`UPDATE statistics_settings
    SET epoch = epoch + (enabled <> ?1), enabled = ?1, retention_days = ?2,
      history_floor = MAX(history_floor, ?3) WHERE slot = 1
      ${requirePrivacy ? 'AND (?1 = 0 OR EXISTS (SELECT 1 FROM statistics_privacy WHERE slot = 1 AND retention_days = ?2))' : ''}
    RETURNING enabled, epoch, retention_days AS retentionDays, history_floor AS historyFloor`)
    .bind(Number(input.enabled), input.retentionDays, floor).first<SettingsRow>();
  if (!next) throw new StatisticsError(409, 'La confidentialité doit être validée pour cette durée de conservation.');
  return response({ settings: adminSettings(next, requirePrivacy ? await statisticsPrivacyApproved(db) : allowEnable) });
}

export async function serveStatisticsPrivacy(request: Request, db: StatisticsDatabase | undefined, actor: string, visitorOrigin: string, now = Date.now()) {
  try {
    if (!db) throw new StatisticsError(503, 'Stockage statistique indisponible.');
    await initializeStatisticsPrivacy(db);
    if (request.method === 'GET') return response({ approval: await db.prepare(privacyQuery).first<PrivacyApproval>() });
    checkOrigin(request);
    if (request.method === 'DELETE') {
      const results = await db.batch([
        db.prepare('UPDATE statistics_settings SET epoch = epoch + enabled, enabled = 0 WHERE slot = 1'),
        db.prepare('DELETE FROM statistics_privacy WHERE slot = 1'),
      ]);
      if (!results.every(result => result.success)) throw new Error('Révocation non confirmée.');
      return response({ approval: null });
    }
    if (request.method !== 'POST') return response({ error: 'Méthode indisponible.' }, 405);
    const input = await jsonBody(request);
    if (!isRecord(input) || typeof input.controller !== 'string' || !input.controller.trim() || input.controller.length > 200 ||
      typeof input.contact !== 'string' || !input.contact.trim() || input.contact.length > 300 ||
      typeof input.noticeUrl !== 'string' || input.noticeUrl.length > 500 || typeof input.retentionDays !== 'number' ||
      !retentions.has(input.retentionDays) || input.noticePublished !== true || input.rightsReviewed !== true ||
      input.processorsReviewed !== true || input.authorized !== true) {
      throw new StatisticsError(400, 'Complétez toutes les informations et confirmations de confidentialité.');
    }
    let notice: URL;
    try { notice = new URL(input.noticeUrl); } catch { throw new StatisticsError(400, 'Adresse HTTPS de la notice invalide.'); }
    if (notice.protocol !== 'https:' || notice.origin !== visitorOrigin || notice.username || notice.password) {
      throw new StatisticsError(400, 'Indiquez la notice publiée sur l’audioguide TESTv1.');
    }
    const approval = await db.prepare(`INSERT INTO statistics_privacy (slot, controller, contact, notice_url, retention_days, approved_at, approved_by)
      SELECT 1, ?, ?, ?, ?, ?, ? FROM statistics_settings WHERE slot = 1 AND enabled = 0 AND retention_days = ?
      ON CONFLICT(slot) DO UPDATE SET controller=excluded.controller, contact=excluded.contact, notice_url=excluded.notice_url,
      retention_days=excluded.retention_days, approved_at=excluded.approved_at, approved_by=excluded.approved_by
      RETURNING controller, contact, notice_url AS noticeUrl, retention_days AS retentionDays, approved_at AS approvedAt`)
      .bind(input.controller.trim(), input.contact.trim(), notice.href, input.retentionDays, now, actor, input.retentionDays).first<PrivacyApproval>();
    if (!approval) throw new StatisticsError(409, 'Désactivez la collecte et vérifiez la durée de conservation avant de valider.');
    return response({ approval });
  } catch (error) { return errorResponse(error); }
}

export async function serveStatisticsAdmin(request: Request, db: StatisticsDatabase | undefined, { allowEnable = false, requirePrivacy = false, now = Date.now() } = {}) {
  try {
    if (request.method !== 'GET' && request.method !== 'PUT') {
      return response({ error: 'Méthode indisponible.' }, 405, { Allow: 'GET, PUT' });
    }
    if (!db) return response({ error: 'Le stockage statistique reste à configurer.' }, 503);
    if (requirePrivacy) {
      await initializeStatisticsPrivacy(db);
      allowEnable = await statisticsPrivacyApproved(db);
    }
    if (request.method === 'PUT') return await updateSettings(request, db, allowEnable, now, requirePrivacy);
    const today = dayInParis(now);
    const { start, end, station, language, network } = parseReportPeriod(new URL(request.url).searchParams, today);
    const config = await db.prepare(settingsQuery).first<SettingsRow>();
    if (!config) throw new Error('Statistics migration missing.');
    const minimum = retentionCutoff(today, config);
    type ScopedRow = StatisticsRow & { scope: 'timeline' | 'stations' | 'languages' };
    type Coverage = { firstDay: string | null; lastDay: string | null; storageRows: number; todayReceived: number; retainedReceipts: number };
    const [report, coverage] = await db.batch<ScopedRow | Coverage>([
      db.prepare(reportQuery).bind(start < minimum ? minimum : start, end > today ? today : end, station, language, network),
      db.prepare(`SELECT
        (SELECT day FROM statistics_daily WHERE day BETWEEN ?2 AND ?3 ORDER BY day LIMIT 1) AS firstDay,
        (SELECT day FROM statistics_daily WHERE day BETWEEN ?2 AND ?3 ORDER BY day DESC LIMIT 1) AS lastDay,
        (SELECT rollups FROM statistics_storage WHERE slot = 1) AS storageRows,
        COALESCE((SELECT received FROM statistics_budget WHERE utc_day = ?1), 0) AS todayReceived,
        (SELECT receipts FROM statistics_storage WHERE slot = 1) AS retainedReceipts`).bind(Math.floor(now / dayMs), minimum, today),
    ]);
    if (!report.success || !coverage.success) throw new Error('D1 did not read the report.');
    const rows: { timeline: StatisticsRow[]; stations: StatisticsRow[]; languages: StatisticsRow[] } = { timeline: [], stations: [], languages: [] };
    for (const { scope, ...row } of report.results as ScopedRow[]) rows[scope].push(row);
    return response({ settings: { ...adminSettings(config, allowEnable), ...(requirePrivacy && { privacy: await db.prepare(privacyQuery).first<PrivacyApproval>() }) },
      coverage: { ...coverage.results[0], dailyLimit, receiptCapacity, rollupCapacity }, ...rows });
  } catch (error) { return errorResponse(error); }
}

export async function pruneStatistics(db: StatisticsDatabase, now = Date.now()) {
  const utcDay = Math.floor(now / dayMs);
  const today = dayInParis(now);
  const config = await db.prepare(settingsQuery).first<SettingsRow>();
  if (!config) throw new Error('Statistics migration missing.');
  const shouldPrune = 'NOT EXISTS (SELECT 1 FROM statistics_budget WHERE utc_day = ?1 AND pruned = 1)';
  const results = await db.batch([
    db.prepare(`DELETE FROM statistics_receipt WHERE id IN (
      SELECT id FROM statistics_receipt WHERE expires_at <= ?2 AND ${shouldPrune} ORDER BY expires_at LIMIT 7000
    )`).bind(utcDay, now),
    db.prepare(`DELETE FROM statistics_daily WHERE (day, station, language, network) IN (
      SELECT day, station, language, network FROM statistics_daily WHERE day < ?2 AND ${shouldPrune}
      ORDER BY day, station, language, network LIMIT 5000
    )`).bind(utcDay, retentionCutoff(today, config)),
    db.prepare(`DELETE FROM statistics_budget WHERE utc_day < ?1 - 1 AND ${shouldPrune}`).bind(utcDay),
    db.prepare(`INSERT INTO statistics_budget (utc_day, pruned) VALUES (?, 1)
      ON CONFLICT (utc_day) DO UPDATE SET pruned = 1 WHERE pruned = 0`).bind(utcDay),
  ]);
  if (results.some((result) => !result.success)) throw new Error('D1 did not complete statistics retention.');
}
