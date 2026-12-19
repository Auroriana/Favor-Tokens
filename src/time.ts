import { ECONOMY } from './config.js';

export interface Clock {
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

export class FakeClock implements Clock {
  private currentMs: number;

  constructor(initialMs: number) {
    this.currentMs = initialMs;
  }

  now(): number {
    return this.currentMs;
  }

  advance(deltaMs: number): number {
    this.currentMs += deltaMs;
    return this.currentMs;
  }

  set(ms: number): void {
    this.currentMs = ms;
  }
}

interface ManilaDateParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  weekday: number; // 1 (Mon) - 7 (Sun)
}

const manilaFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: ECONOMY.TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
});

const WEEKDAY_MAP: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

export function getManilaParts(ms: number): ManilaDateParts {
  const parts = manilaFormatter.formatToParts(new Date(ms));
  let year = 0;
  let month = 0;
  let day = 0;
  let weekday = 1;
  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'weekday') weekday = WEEKDAY_MAP[part.value] ?? 1;
  }
  return { year, month, day, weekday };
}

/**
 * Asia/Manila is UTC+08:00 year-round (no DST).
 * Convert a Manila calendar midnight (YYYY-MM-DD 00:00:00+08:00) to UTC ms.
 */
const MANILA_OFFSET_MS = 8 * 60 * 60 * 1000;

export function manilaMidnightToUtcMs(year: number, month: number, day: number): number {
  return Date.UTC(year, month - 1, day, 0, 0, 0, 0) - MANILA_OFFSET_MS;
}

export function getManilaDateKey(ms: number): string {
  const { year, month, day } = getManilaParts(ms);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function getManilaMonthKey(ms: number): string {
  const { year, month } = getManilaParts(ms);
  return `${year}-${String(month).padStart(2, '0')}`;
}

/**
 * ISO week key (YYYY-Www) using Manila calendar date (weeks start Monday 00:00 Asia/Manila).
 */
export function getManilaWeekKey(ms: number): string {
  const { year, month, day } = getManilaParts(ms);
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  const dayNum = utcDate.getUTCDay() || 7; // 1..7 (Mon..Sun)
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - dayNum);
  const isoYear = utcDate.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil(((utcDate.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, '0')}`;
}

export function getManilaPeriodBounds(
  period: 'day' | 'week' | 'month',
  ms: number,
): { startMs: number; endMs: number } {
  const { year, month, day, weekday } = getManilaParts(ms);
  if (period === 'day') {
    const startMs = manilaMidnightToUtcMs(year, month, day);
    return { startMs, endMs: startMs + 24 * 60 * 60 * 1000 };
  }
  if (period === 'week') {
    const mondayStart = manilaMidnightToUtcMs(year, month, day - (weekday - 1));
    return { startMs: mondayStart, endMs: mondayStart + 7 * 24 * 60 * 60 * 1000 };
  }
  const startMs = manilaMidnightToUtcMs(year, month, 1);
  const nextMonthYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const endMs = manilaMidnightToUtcMs(nextMonthYear, nextMonth, 1);
  return { startMs, endMs };
}

export function formatDiscordTimestamp(ms: number, style: 'R' | 'f' | 'F' | 'D' = 'R'): string {
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}
