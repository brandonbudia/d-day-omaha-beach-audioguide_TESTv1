import type { SupportedLanguage } from '../i18n/translations';

export type NetworkObservation = 'online' | 'offline' | 'unknown';
type Context = { at: number; network: NetworkObservation; language: SupportedLanguage };
type StationEvent = Context & { station: string };
export type VisitEvent =
  | (Context & { kind: 'session' | 'pack' })
  | (StationEvent & { kind: 'station' | 'play' })
  | (StationEvent & { kind: 'listen'; milliseconds: number })
  | (StationEvent & { kind: 'complete'; startedAt: number; startedNetwork: NetworkObservation });
export type QueuedEvent = VisitEvent & { id: string; epoch: number };
export const MAX_QUEUE_AGE = 7 * 24 * 60 * 60 * 1000;
export const SESSION_GAP = 30 * 60 * 1000;
export const MAX_PENDING = 600;
export const MAX_BATCH = 32;
export const STATISTICS_ENDPOINT = '/api/statistics';
export const STATISTICS_SYNC = 'dday-statistics-sync';
export const STATISTICS_WITHDRAW = 'dday-statistics-withdraw';
