import type { Clock } from '@iaser/contract';

export const fixedClock =
  (at: string): Clock =>
  () =>
    new Date(at);
