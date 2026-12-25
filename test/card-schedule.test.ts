import { expect, test } from 'vitest';
import {
  daysBetween,
  type Grade,
  GRADES,
  newProgress,
  type Progress,
  review,
  seoulDay,
} from '../src/card-schedule.js';

const START = new Date('2026-01-01T03:00:00Z'); // Noon in Seoul.

/** Days until the next review, counted from the day of this one. */
const interval = ({ due, memory }: Progress) =>
  daysBetween(memory!.lastReview, seoulDay(new Date(due)));

/** Reviews a new card with each grade, always on the day it is due. */
function reviewAll(grades: Grade[]) {
  let progress = newProgress(START);
  return grades.map((grade) => {
    progress = review(progress, grade, new Date(Math.max(START.getTime(), Date.parse(progress.due))));
    return progress;
  });
}

test('a new card is due right away', () => {
  expect(newProgress(START)).toEqual({
    due: START.toISOString(),
    memory: null,
    reviews: 0,
    correct: 0,
  });
});

test('knowing a card makes the intervals grow, up to a year', () => {
  const intervals = reviewAll(Array<Grade>(8).fill('good')).map(interval);
  expect(intervals.slice(0, 4)).toEqual([2, 11, 46, 163]);
  expect(intervals.slice(4)).toEqual([365, 365, 365, 365]);
});

test('an unsure answer comes back sooner than a good one, but later than a wrong one', () => {
  const known = reviewAll(['good', 'good'])[1]!;
  const now = new Date(known.due);
  const [good, hard, again] = GRADES.map((grade) => interval(review(known, grade, now)));
  expect(good!).toBeGreaterThan(hard!);
  expect(hard!).toBeGreaterThan(again!);
  expect(again).toBe(1);
});

test('a wrong answer always comes back the next day, however well the card was known', () => {
  expect(interval(reviewAll(['again'])[0]!)).toBe(1);
  expect(reviewAll(Array<Grade>(20).fill('again')).map(interval)).toEqual(Array(20).fill(1));
  const relearned = reviewAll(['good', 'good', 'good', 'good', 'again', 'good']).map(interval);
  expect(relearned[4]).toBe(1);
  // It has to be learned again, not picked up where it was.
  expect(relearned[5]).toBeLessThan(30);
});

test('the next review starts at midnight in Seoul, whatever the time of day', () => {
  const at = (time: string) => review(newProgress(START), 'again', new Date(time));
  // 23:59:59.999 and 00:00 in Seoul.
  expect(at('2026-01-01T14:59:59.999Z').due).toBe('2026-01-01T15:00:00.000Z');
  expect(at('2026-01-01T15:00:00.000Z').due).toBe('2026-01-02T15:00:00.000Z');
  expect(at('2026-01-01T14:59:59.999Z').memory!.lastReview).toBe('2026-01-01');
  expect(at('2026-01-01T15:00:00.000Z').memory!.lastReview).toBe('2026-01-02');
});

test('remembering a card long after it was due counts for more', () => {
  const known = reviewAll(['good'])[0]!;
  const onTime = review(known, 'good', new Date(known.due));
  const late = review(known, 'good', new Date(Date.parse(known.due) + 30 * 24 * 60 * 60 * 1000));
  expect(interval(late)).toBeGreaterThan(interval(onTime));
});

test('counts reviews and correct answers', () => {
  const last = reviewAll(['good', 'hard', 'again', 'good']).at(-1)!;
  expect(last).toMatchObject({ reviews: 4, correct: 2 });
});

test('a clock that was set back still gives a valid date', () => {
  const known = reviewAll(['good'])[0]!;
  const next = review(known, 'good', new Date('2025-12-01T00:00:00Z'));
  expect(interval(next)).toBeGreaterThanOrEqual(1);
});
