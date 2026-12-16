import { LISTENED_COVERAGE, type HeardRange } from '../visit/visitorStore';
import { MAX_QUEUE_AGE, type NetworkObservation, type VisitEvent } from './events';
import type { SupportedLanguage } from '../i18n/translations';

type Source = { id: string; language: SupportedLanguage; audioIdentity: string; durationSeconds: number };
type Point = { position: number; rate: number; clock: number; at: number; network: NetworkObservation };
type Attempt = { source: Source; at: number; network: NetworkObservation; ranges: HeardRange[]; epoch: number };
type Listening = { source: Source; at: number; network: NetworkObservation; milliseconds: number };
const maxSampleGap = 3500;
const bucketLimit = 30_000;

export function createListeningStatistics({
  record, epoch, network, clock = () => performance.now(), now = () => Date.now(),
}: {
  record(event: VisitEvent): void; epoch(): number | undefined; network(): NetworkObservation;
  clock?(): number; now?(): number;
}) {
  let previous: Point | undefined;
  let attempt: Attempt | undefined;
  let bucket: Listening | undefined;

  function flush() {
    const current = bucket;
    bucket = undefined;
    if (!current || Math.round(current.milliseconds) < 1 || attempt?.epoch !== epoch()) return;
    record({ kind: 'listen', at: current.at, network: current.network, station: current.source.id,
      language: current.source.language, milliseconds: Math.round(current.milliseconds) });
  }

  function boundary() {
    flush();
    previous = undefined;
  }

  function reset() {
    boundary();
    attempt = undefined;
  }

  function sample(source: Source, position: number, rate: number) {
    const currentEpoch = epoch();
    if (currentEpoch === undefined) { if (attempt || previous) reset(); return; }
    const next = { position, rate, at: now(), clock: clock(), network: network() };
    if (attempt && (attempt.source !== source || attempt.epoch !== currentEpoch || next.at - attempt.at >= MAX_QUEUE_AGE)) reset();
    const start = previous;
    previous = next;
    if (!start || !Number.isFinite(rate) || rate <= 0 || start.rate !== rate) return;
    const elapsed = next.clock - start.clock;
    const content = position - start.position;
    const playing = content * 1000 / rate;
    if (elapsed <= 0 || elapsed > maxSampleGap || playing <= 0 || playing > elapsed + 200) return;
    if (!attempt) {
      attempt = { source, at: start.at, network: start.network, ranges: [], epoch: currentEpoch };
      record({ kind: 'play', at: start.at, network: start.network, station: source.id, language: source.language });
    }

    // Keep a union of positions heard within this playback, even across pauses and seeks.
    const heardEnd = Math.min(position, source.durationSeconds);
    let heardStart = Math.max(0, heardEnd - Math.min(content, elapsed * rate / 1000));
    if (heardEnd > heardStart) {
      const ranges = attempt.ranges;
      let end = heardEnd;
      let first = ranges.findIndex(([, tail]) => tail >= heardStart);
      if (first < 0) first = ranges.length;
      let last = first;
      while (last < ranges.length && ranges[last][0] <= end) {
        heardStart = Math.min(heardStart, ranges[last][0]);
        end = Math.max(end, ranges[last][1]);
        last++;
      }
      ranges.splice(first, last - first, [heardStart, end]);
    }

    // Paris midnight falls on a UTC minute boundary. Split at minute boundaries
    // so the server can assign even short intervals that straddle midnight.
    const add = (at: number, milliseconds: number) => {
      if (bucket && (bucket.network !== start.network || Math.floor(bucket.at / 60000) !== Math.floor(at / 60000) ||
        bucket.milliseconds + milliseconds > bucketLimit)) flush();
      bucket ??= { source, at, network: start.network, milliseconds: 0 };
      bucket.milliseconds += milliseconds;
    };
    const milliseconds = Math.min(playing, elapsed);
    const minute = (Math.floor(start.at / 60000) + 1) * 60000;
    if (minute < next.at) {
      const firstPart = milliseconds * (minute - start.at) / (next.at - start.at);
      add(start.at, firstPart);
      add(minute, milliseconds - firstPart);
    } else add(start.at, milliseconds);
  }

  function finish(source: Source, eligible: boolean) {
    const completed = attempt;
    reset();
    if (!eligible || !completed || completed.source !== source || completed.epoch !== epoch()) return;
    const duration = source.durationSeconds;
    const total = completed.ranges.reduce((sum, [from, to]) => sum + to - from, 0);
    const tail = completed.ranges.at(-1);
    if (!tail || tail[1] < duration - 0.15 || tail[1] - tail[0] < Math.min(0.5, duration) ||
        total < duration * LISTENED_COVERAGE) return;
    record({ kind: 'complete', at: now(), network: network(), station: source.id, language: source.language,
      startedAt: completed.at, startedNetwork: completed.network });
  }

  return { sample, boundary, reset, finish };
}
