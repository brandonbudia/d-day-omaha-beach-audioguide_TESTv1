import assert from 'node:assert/strict';
import test from 'node:test';
import { createListeningStatistics } from '../src/statistics/listening';
import type { NetworkObservation, VisitEvent } from '../src/statistics/events';

const source = { id: '10', language: 'fr', audioIdentity: 'fixture', durationSeconds: 8 } as const;

function fixture() {
  const events: VisitEvent[] = [];
  let monotonic = 0;
  let wall = Date.parse('2026-12-15T22:59:49.000Z');
  let network: NetworkObservation = 'online';
  let epoch: number | undefined = 1;
  const listening = createListeningStatistics({
    clock: () => monotonic, now: () => wall, epoch: () => epoch, network: () => network, record: (event) => events.push(event),
  });
  return {
    events, listening,
    sample: (position: number, elapsed = 0, rate = 1) => {
      wall += elapsed; monotonic += elapsed; listening.sample(source, position, rate);
    },
    network: (value: NetworkObservation) => { listening.boundary(); network = value; },
    consent: (value: number | undefined) => { epoch = value; },
    time: (value: number) => { wall = value; },
  };
}

test('one playback splits by observed connection and counts wall time at 2× and after pause', () => {
  const f = fixture();
  f.sample(0);
  f.sample(2, 2000);
  f.network('offline');
  f.sample(2, 0, 2);
  f.sample(4, 1000, 2);
  f.listening.boundary();
  f.sample(4, 3000, 2);
  f.sample(6, 1000, 2);
  f.sample(8, 1000, 2);
  f.listening.finish(source, true);
  f.listening.finish(source, true);
  const playback = f.events.find((event) => event.kind === 'play');
  const completion = f.events.find((event) => event.kind === 'complete');
  assert.equal(f.events.filter((event) => event.kind === 'play').length, 1);
  assert.equal(f.events.filter((event) => event.kind === 'complete').length, 1);
  assert.equal(playback?.network, 'online');
  assert.equal(completion?.network, 'offline');
  assert.equal(completion?.startedAt, playback?.at);
  assert.equal(completion?.startedNetwork, 'online');
  assert.deepEqual(f.events.flatMap((event) => event.kind === 'listen' ? [[event.network, event.milliseconds]] : []),
    [['online', 2000], ['offline', 1000], ['offline', 2000]]);
});

test('seeking, buffering gaps and revocation cannot fabricate duration or completion', () => {
  const f = fixture();
  f.sample(0);
  f.sample(1, 1000);
  f.sample(7, 10);
  f.sample(7.5, 5500);
  f.sample(8, 500);
  f.listening.finish(source, true);
  assert.equal(f.events.some((event) => event.kind === 'complete'), false);
  assert.equal(f.events.reduce((sum, event) => sum + (event.kind === 'listen' ? event.milliseconds : 0), 0), 1500);
  f.sample(0);
  f.sample(1, 1000);
  f.consent(undefined);
  f.sample(2, 1000);
  f.listening.finish(source, true);
  assert.equal(f.events.reduce((sum, event) => sum + (event.kind === 'listen' ? event.milliseconds : 0), 0), 1500);
});

test('listening across midnight retains the actual Paris dates of both parts', () => {
  const f = fixture();
  f.time(Date.parse('2026-12-15T22:59:59.500Z'));
  f.sample(0);
  f.sample(1, 1000);
  f.listening.boundary();
  const spans = f.events.filter((event) => event.kind === 'listen');
  assert.deepEqual(spans.map(({ at, milliseconds }) => [new Date(at).toISOString(), milliseconds]),
    [['2026-12-15T22:59:59.500Z', 500], ['2026-12-15T23:00:00.000Z', 500]]);
});
