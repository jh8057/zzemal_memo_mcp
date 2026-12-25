import { FSRS, generatorParameters, type Grade as FsrsGrade, Rating } from 'ts-fsrs';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Seoul has no daylight saving time. */
const SEOUL_OFFSET_MS = 9 * 60 * 60 * 1000;
/** Even a card that is known very well comes back once a year. */
const MAX_INTERVAL_DAYS = 365;

/** good: knew it. hard: unsure or incomplete. again: did not know it. */
export const GRADES = ['good', 'hard', 'again'] as const;
export type Grade = (typeof GRADES)[number];

/** How well a card is known so far. Not secret. */
export interface Progress {
  /** When the card has to be reviewed next. */
  due: string;
  /** Null until the first review. */
  memory: {
    /** Day in Seoul, like 2026-01-31. */
    lastReview: string;
    /** Days until the chance of remembering drops to 90%. */
    stability: number;
    /** 1 (easy) to 10. */
    difficulty: number;
  } | null;
  reviews: number;
  /** How many of the reviews were graded good. */
  correct: number;
}

// Without short-term steps, FSRS counts in whole days, and a card comes up at most once a day.
const fsrs = new FSRS(
  generatorParameters({
    request_retention: 0.9,
    maximum_interval: MAX_INTERVAL_DAYS,
    enable_short_term: false,
    enable_fuzz: false,
  }),
);

const RATINGS: Record<Grade, FsrsGrade> = {
  good: Rating.Good,
  hard: Rating.Hard,
  again: Rating.Again,
};

/** A new card is due right away. */
export function newProgress(now: Date): Progress {
  return { due: now.toISOString(), memory: null, reviews: 0, correct: 0 };
}

/** The progress after a review. The next one starts at midnight in Seoul, at the earliest tomorrow. */
export function review({ memory, reviews, correct }: Progress, grade: Grade, now: Date): Progress {
  const today = seoulDay(now);
  // Never negative, even when the clock was set back.
  const elapsed = memory === null ? 0 : Math.max(0, daysBetween(memory.lastReview, today));
  const { stability, difficulty } = fsrs.next_state(memory, elapsed, RATINGS[grade]);
  const interval = grade === 'again' ? 1 : fsrs.next_interval(stability, elapsed);
  return {
    due: new Date(Date.parse(today) - SEOUL_OFFSET_MS + interval * DAY_MS).toISOString(),
    memory: { lastReview: today, stability, difficulty },
    reviews: reviews + 1,
    correct: correct + (grade === 'good' ? 1 : 0),
  };
}

/** The calendar day in Seoul, like 2026-01-31. */
export function seoulDay(time: Date): string {
  return new Date(time.getTime() + SEOUL_OFFSET_MS).toISOString().slice(0, 10);
}

/** Between two days like 2026-01-31. */
export function daysBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / DAY_MS;
}
