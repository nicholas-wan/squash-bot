import { expect, it } from 'vitest';
import { CRITICAL, grade } from '../bench/receipts/grade.mjs';

const startsAt = Date.parse('2026-12-16T07:00:00+08:00');
const booking = { court: '4', startsAt, endsAt: startsAt + 3600000 };
const target = { kind: 'booking', ...booking };
const date = { y: 2026, mo: 12, d: 16 };

it('counts an unfilled field separately from a wrong suggestion using the Singapore date', () => {
  expect(grade(target, 'review', null, { court: null, date, timing: booking })).toBe('partial');
  expect(grade(target, 'review', null, { court: '4', date, timing: null })).toBe('partial');
  expect(grade(target, 'review', booking)).toBe('review');
  expect(grade(target, 'rejected', null)).toBe('missed');
});

it.each([
  [{ ...booking, court: '1' }, null],
  [null, { court: '1', date, timing: null }],
  [null, { court: null, date: { ...date, d: 15 }, timing: booking }],
  [null, { court: null, date, timing: { ...booking, endsAt: booking.endsAt + 1 } }],
])('fails evaluation on incorrect full or partial fields', (value, partial) => {
  const result = grade(target, 'review', value, partial);
  expect(result).toBe('WRONG-REVIEW');
  expect(CRITICAL.has(result)).toBe(true);
});

it('distinguishes another venue from an explicitly invalid receipt', () => {
  expect(grade({ kind: 'not-auto' }, 'review', booking)).toBe('venue-review');
  expect(CRITICAL.has(grade({ kind: 'reject' }, 'review', booking))).toBe(true);
  expect(CRITICAL.has(grade({ kind: 'not-auto' }, 'auto', booking))).toBe(true);
});
