import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { pruneStatistics, serveStatisticsAdmin, serveStatisticsPrivacy, serveStatisticsPublic, statisticsPrivacyApproved, type StatisticsDatabase, type StatisticsRow } from '../tools/editorial/statistics';

const publicOrigin = 'https://guide.test';
const adminOrigin = 'https://atelier.test';
const now = Date.parse('2026-12-16T08:00:00Z');
const beforeParisMidnight = Date.parse('2026-12-15T22:58:00Z');
const afterParisMidnight = Date.parse('2026-12-15T23:05:00Z');
const localDay = '2026-12-16';
const msPerDay = 86_400_000;

function fixture(context: TestContext) {
  const sqlite = new DatabaseSync(':memory:');
  context.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL('../tools/editorial/d1-statistics/0001_statistics.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('../tools/editorial/d1-statistics/0002_privacy_approval.sql', import.meta.url), 'utf8'));
  function prepare(sql: string, values: SQLInputValue[] = []) {
    const statement = sqlite.prepare(sql);
    return {
      bind: (...parameters: SQLInputValue[]) => prepare(sql, parameters),
      first: async <Row>() => (statement.get(...values) ?? null) as Row | null,
      all: <Row>() => statement.all(...values) as Row[],
    };
  }
  const db: StatisticsDatabase = {
    prepare,
    async batch<Row>(statements: ReturnType<typeof prepare>[]) {
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        const rows = statements.map((statement) => ({ success: true, results: statement.all<Row>() }));
        sqlite.exec('COMMIT');
        return rows;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const publicGet = () => serveStatisticsPublic(new Request(publicOrigin + '/api/statistics'), db, now);
  const operation = (method: string, origin: string, body: unknown, from = origin) => new Request(origin + '/api/statistics', {
    method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Origin: from },
  });
  const settings = (enabled: boolean, retentionDays = 90, allowEnable = true, time = now) => serveStatisticsAdmin(
    operation('PUT', adminOrigin, { enabled, retentionDays }), db, { allowEnable, now: time });
  const upload = (body: { epoch: number; events: object[] }, time = now, from = publicOrigin) =>
    serveStatisticsPublic(operation('POST', publicOrigin, body, from), db, time);
  const report = async (filters = '', time = now) => {
    const response = await serveStatisticsAdmin(new Request(adminOrigin + '/api/statistics?' + filters), db, { now: time, allowEnable: true });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { db, sqlite, publicGet, settings, upload, report };
}

const event = (kind = 'play', overrides = {}) => ({
  id: randomUUID(), at: beforeParisMidnight, language: 'fr', network: 'online', kind, station: '05', ...overrides,
});

test('human privacy approval is durable, separate from activation and revocable', async context => {
  const { db, sqlite, publicGet, upload } = fixture(context);
  sqlite.exec('DROP TABLE statistics_privacy');
  const admin = (body: object) => serveStatisticsAdmin(new Request(adminOrigin + '/api/statistics', {
    method: 'PUT', headers: { Origin: adminOrigin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }), db, { requirePrivacy: true, now });
  const privacy = (method: string, body?: object, origin = adminOrigin) => serveStatisticsPrivacy(new Request(adminOrigin + '/api/statistics/privacy', {
    method, headers: { Origin: origin, 'Content-Type': 'application/json' }, ...(body && { body: JSON.stringify(body) }),
  }), db, 'admin@test.example', publicOrigin, now);
  const approval = { controller: 'Musée de recette', contact: 'contact@test.example', noticeUrl: publicOrigin + '/',
    retentionDays: 90, noticePublished: true, rightsReviewed: true, processorsReviewed: true, authorized: true };
  assert.equal(await statisticsPrivacyApproved(db), false);
  assert.equal((await admin({ enabled: true, retentionDays: 90 })).status, 409);
  assert.equal((await privacy('POST', { ...approval, authorized: false })).status, 400);
  assert.equal((await privacy('POST', approval, publicOrigin)).status, 403);
  assert.equal((await privacy('POST', { ...approval, noticeUrl: 'https://other.example/' })).status, 400);
  assert.equal((await privacy('POST', approval)).status, 200);
  assert.equal(await statisticsPrivacyApproved(db), true);
  assert.equal((await (await publicGet()).json()).enabled, false);
  assert.equal((await admin({ enabled: true, retentionDays: 30 })).status, 409);
  assert.equal((await admin({ enabled: true, retentionDays: 90 })).status, 200);
  assert.equal((await upload({ epoch: 2, events: [event()] })).status, 200);
  assert.equal((await privacy('DELETE')).status, 200);
  assert.equal(await statisticsPrivacyApproved(db), false);
  assert.equal((await (await publicGet()).json()).enabled, false);
  assert.equal((await upload({ epoch: 2, events: [event()] })).status, 409);
});

test('statistics default to disabled, prohibit foreign origins, validate events and forget the old epoch', async (context) => {
  const api = fixture(context);
  assert.deepEqual(await (await api.publicGet()).json(), { enabled: false, epoch: 1 });
  assert.equal((await api.settings(true, 90, false)).status, 409);
  assert.equal((await api.upload({ epoch: 1, events: [event()] })).status, 409);
  assert.equal((await api.settings(true)).status, 200);
  assert.deepEqual(await (await api.publicGet()).json(), { enabled: true, epoch: 2 });
  assert.equal((await api.upload({ epoch: 2, events: [event()] }, now, adminOrigin)).status, 403);
  assert.equal((await api.upload({ epoch: 2, events: [event('play', { visitorId: 'private' })] })).status, 400);
  assert.equal((await api.upload({ epoch: 2, events: [event('listen', { milliseconds: 60_001 })] })).status, 400);
  assert.equal((await api.upload({ epoch: 2, events: [event('complete', { startedAt: now, startedNetwork: 'online' })] })).status, 400);
  assert.equal((await api.settings(false)).status, 200);
  assert.equal((await api.settings(true)).status, 200);
  assert.deepEqual(await (await api.upload({ epoch: 2, events: [event()] })).json(), { enabled: true, epoch: 4, accepted: [] });
  assert.equal((await api.report()).coverage.storageRows, 0);
});

test('retries and concurrent receipts count the same offline listen once on its original Paris day', async (context) => {
  const api = fixture(context);
  await api.settings(true);
  const play = event();
  const listen = event('listen', { network: 'offline', at: afterParisMidnight, milliseconds: 2500 });
  const finish = event('complete', { network: 'offline', at: afterParisMidnight, startedAt: beforeParisMidnight, startedNetwork: 'online' });
  const session = event('session', { station: undefined, language: 'en', network: 'unknown' });
  const results = await Promise.all([
    api.upload({ epoch: 2, events: [session, play, listen] }),
    api.upload({ epoch: 2, events: [listen, finish] }),
  ]);
  for (const result of results) assert.equal(result.status, 200);
  assert.deepEqual(await (await api.upload({ epoch: 2, events: [listen] })).json(), { accepted: [listen.id], discarded: [] });
  const report = await api.report('start=2026-12-15&end=2026-12-16');
  assert.equal(report.coverage.todayReceived, 4);
  assert.equal(report.coverage.firstDay, '2026-12-15');
  assert.equal(report.coverage.lastDay, localDay);
  assert.deepEqual(report.timeline.map((row: StatisticsRow) =>
    [row.day, row.network, row.sessions, row.starts, row.completions, row.cohortCompletions, row.listenMs, row.late]),
  [
    ['2026-12-15', 'online', 0, 1, 0, 1, 0, 1],
    ['2026-12-15', 'unknown', 1, 0, 0, 0, 0, 1],
    [localDay, 'offline', 0, 0, 1, 0, 2500, 2],
  ]);
  const filtered = await api.report('station=05&language=fr&network=offline');
  assert.equal(filtered.timeline.length, 1);
  assert.equal(filtered.stations[0].station, '05');
  assert.equal(filtered.languages[0].language, 'fr');
  assert.equal(filtered.timeline[0].listenMs, 2500);
});

test('the daily limit keeps excess events unconfirmed while acknowledging duplicate receipts', async (context) => {
  const api = fixture(context);
  await api.settings(true);
  api.sqlite.prepare('INSERT INTO statistics_budget (utc_day, received) VALUES (?, 5999)').run(Math.floor(now / msPerDay));
  const first = event();
  const second = event('station');
  const upload = await api.upload({ epoch: 2, events: [first, second] });
  assert.equal(upload.status, 200);
  assert(upload.headers.has('Retry-After'));
  assert.deepEqual(await upload.json(), { accepted: [first.id], discarded: [] });
  assert.equal((await api.upload({ epoch: 2, events: [second] })).status, 429);
  assert.deepEqual(await (await api.upload({ epoch: 2, events: [first] })).json(), { accepted: [first.id], discarded: [] });
  const rolledOver = await api.upload({ epoch: 2, events: [second] }, now + msPerDay);
  assert.deepEqual(await rolledOver.json(), { accepted: [second.id], discarded: [] });
});

test('a hard storage ceiling remains effective if scheduled pruning is delayed', async (context) => {
  const api = fixture(context);
  await api.settings(true);
  api.sqlite.prepare('UPDATE statistics_storage SET receipts = 49999 WHERE slot = 1').run();
  const fitting = event();
  const excess = event();
  const upload = await api.upload({ epoch: 2, events: [fitting, excess] });
  assert.deepEqual(await upload.json(), { accepted: [fitting.id], discarded: [] });
  assert.equal((await api.upload({ epoch: 2, events: [excess] })).status, 429);
  assert.equal((await api.report()).coverage.retainedReceipts, 50_000);
});

test('retention trims old data and extending the period cannot revive it', async (context) => {
  const api = fixture(context);
  const past = now - 60 * msPerDay;
  await api.settings(true, 90, true, past);
  const old = event('play', { at: past - 500 });
  assert.equal((await api.upload({ epoch: 2, events: [old] }, past)).status, 200);
  assert.equal((await api.report('start=2026-09-01&end=2026-12-16')).timeline.length, 1);
  await api.settings(true, 30);
  await api.settings(true, 365);
  assert.equal((await api.report('start=2026-09-01&end=2026-12-16')).timeline.length, 0);
  await pruneStatistics(api.db, now);
  await pruneStatistics(api.db, now);
  assert.equal(api.sqlite.prepare('SELECT COUNT(*) AS count FROM statistics_daily').get()?.count, 0);
  assert.equal(api.sqlite.prepare('SELECT COUNT(*) AS count FROM statistics_receipt').get()?.count, 0);
  assert.deepEqual({ ...api.sqlite.prepare('SELECT receipts, rollups FROM statistics_storage').get() }, { receipts: 0, rollups: 0 });
  assert.deepEqual(await (await api.upload({ epoch: 2, events: [old] })).json(), { accepted: [], discarded: [old.id] });
});

test('scheduled pruning keeps the oldest valid Paris day for every configured retention while collection is disabled', async (context) => {
  const scheduledAt = Date.parse('2026-12-17T04:00:00Z');
  const day = (offset: number) => new Date(scheduledAt - offset * msPerDay).toISOString().slice(0, 10);
  for (const retention of [30, 90, 365]) {
    const api = fixture(context);
    assert.equal((await api.settings(false, retention, false, scheduledAt)).status, 200);
    const add = api.sqlite.prepare(`INSERT INTO statistics_daily
      (day, station, language, network, sessions, consultations, starts, completions, listen_ms, downloads, late, events)
      VALUES (?, '05', 'fr', 'online', 0, 1, 0, 0, 0, 0, 0, 1)`);
    for (const offset of [retention, retention - 1, 0]) add.run(day(offset));
    await pruneStatistics(api.db, scheduledAt);
    const remaining = api.sqlite.prepare('SELECT day FROM statistics_daily ORDER BY day').all();
    assert.deepEqual(remaining.map(({ day }) => day), [day(retention - 1), day(0)]);
    assert.equal(api.sqlite.prepare('SELECT enabled FROM statistics_settings WHERE slot=1').get()?.enabled, 0);
  }
});
