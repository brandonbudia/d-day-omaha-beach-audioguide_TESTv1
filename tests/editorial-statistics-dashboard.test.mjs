import assert from 'node:assert/strict';
import test from 'node:test';
import { previousStatisticsPeriod, statisticsCsv, statisticsPeriod, tallyStatistics } from '../tools/editorial/statistics-dashboard.mjs';

test('statistics periods use Paris calendar days and equal-length previous periods', () => {
  const afterMidnightInFrance = Date.parse('2026-03-29T22:30:00Z');
  assert.deepEqual(statisticsPeriod('today', afterMidnightInFrance), { start: '2026-03-30', end: '2026-03-30' });
  const week = statisticsPeriod('week', afterMidnightInFrance);
  assert.deepEqual(week, { start: '2026-03-24', end: '2026-03-30' });
  assert.deepEqual(previousStatisticsPeriod(week), { start: '2026-03-17', end: '2026-03-23' });
  assert.deepEqual(statisticsPeriod('quarter', Date.parse('2024-05-31T12:00:00Z')), { start: '2024-03-01', end: '2024-05-31' });
  assert.deepEqual(statisticsPeriod('year', Date.parse('2025-12-31T23:30:00Z')), { start: '2026-01-01', end: '2026-01-01' });
});

test('CSV preserves the network split and computes mean and completion from underlying counts', () => {
  const tally = tallyStatistics([
    { network: 'online', starts: 2, completions: 1, listenMs: 30_000, cohortCompletions: 2 },
    { network: 'offline', starts: 1, completions: 1, listenMs: 30_000, late: 1 },
    { network: 'unknown', consultations: 4 },
  ]);
  assert.equal(tally.total.listenMs, 60_000);
  assert.equal(tally.total.consultations, 4);
  assert.equal(tally.offline.late, 1);
  const range = { start: '2026-03-01', end: '2026-03-31' };
  const entries = [{ label: ' =FORMULE("X")', tally }];
  const csv = statisticsCsv(entries, range, 'Station');
  assert(csv.startsWith('\uFEFF'));
  assert.match(csv, /"En ligne";"Hors connexion";"Indéterminé";"Total"\r\n/);
  assert.match(csv, /"' =FORMULE\(""X""\)";/);
  assert.match(csv, /"Consultations de stations";"nombre";0;0;4;4\r\n/);
  assert.match(csv, /"Durée moyenne par lecture commencée";"secondes";15;30;"";20\r\n/);
  assert.match(csv, /"Taux de complétion sur la période";"%";100;0;"";66,667\r\n/);
  const offline = statisticsCsv(entries, range, 'Station', { network: 'offline' });
  assert.match(offline, /"Durée moyenne par lecture commencée";"secondes";"";30;"";30\r\n/);
});
