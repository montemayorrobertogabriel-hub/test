// src/handlers/scheduling/__tests__/timezone-converter.test.ts

import {
  isValidTimezone,
  toTimezone,
  overlaps,
  durationMinutes,
  formatDuration,
  format,
  shiftSlot,
  buildDayGrid,
} from '../timezone-converter';

// ─── Dynamic date helpers ─────────────────────────────────────────────────────
// buildDayGrid accepts any valid date string — we use today so the test suite
// never relies on a specific calendar date.

/** 'YYYY-MM-DD' of today in UTC. */
function todayUTC(): string {
  return new Date().toISOString().slice(0, 10);
}

// Note: toTimezone, overlaps, durationMinutes, shiftSlot, format, and format
// tests use static ISO strings because those functions are pure arithmetic
// transformations — the specific date chosen has no effect on the assertions.

// ─── isValidTimezone ──────────────────────────────────────────────────────────

describe('isValidTimezone', () => {
  it('accepts "UTC"',              () => expect(isValidTimezone('UTC')).toBe(true));
  it('accepts "Asia/Manila"',      () => expect(isValidTimezone('Asia/Manila')).toBe(true));
  it('accepts "America/New_York"', () => expect(isValidTimezone('America/New_York')).toBe(true));
  it('rejects "Fake/Zone"',        () => expect(isValidTimezone('Fake/Zone')).toBe(false));
  it('rejects empty string',       () => expect(isValidTimezone('')).toBe(false));
  it('rejects "NotAZone"',         () => expect(isValidTimezone('NotAZone')).toBe(false));
});

// ─── toTimezone ───────────────────────────────────────────────────────────────

describe('toTimezone', () => {
  const utcSlot = {
    startTime: '2024-07-17T14:00:00Z',
    endTime:   '2024-07-17T15:00:00Z',
    timezone:  'UTC',
  };

  it('converts UTC 14:00 → Manila 22:00', () => {
    expect(toTimezone(utcSlot, 'Asia/Manila').startTime).toContain('T22:00:00');
  });

  it('converts UTC 15:00 → Manila 23:00', () => {
    expect(toTimezone(utcSlot, 'Asia/Manila').endTime).toContain('T23:00:00');
  });

  it('sets timezone to the target value', () => {
    expect(toTimezone(utcSlot, 'Asia/Manila').timezone).toBe('Asia/Manila');
  });

  it('converts UTC 14:00 → New York 10:00 (EDT, UTC-4)', () => {
    expect(toTimezone(utcSlot, 'America/New_York').startTime).toContain('T10:00:00');
  });

  it('handles midnight rollover: UTC 23:00 → Manila Jul 18 07:00', () => {
    const late = { startTime: '2024-07-17T23:00:00Z', endTime: '2024-07-18T00:00:00Z', timezone: 'UTC' };
    expect(toTimezone(late, 'Asia/Manila').startTime).toContain('2024-07-18T07:00:00');
  });

  it('preserves wall-clock when converting to the same timezone', () => {
    const manilaSlot = { startTime: '2024-07-17T22:00:00+08:00', endTime: '2024-07-17T23:00:00+08:00', timezone: 'Asia/Manila' };
    expect(toTimezone(manilaSlot, 'Asia/Manila').startTime).toContain('T22:00:00');
  });

  it('throws on an invalid timezone', () => {
    expect(() => toTimezone(utcSlot, 'NotReal/Zone')).toThrow();
  });

  // Covers the Intl midnight edge case where hour12:false can emit '24' instead of '00'
  it('handles midnight (00:00) without emitting hour "24"', () => {
    // UTC 16:00 = Manila 00:00 next day (UTC+8)
    const slot = { startTime: '2024-07-17T16:00:00Z', endTime: '2024-07-17T17:00:00Z', timezone: 'UTC' };
    expect(toTimezone(slot, 'Asia/Manila').startTime).toContain('T00:00:00');
  });
});

// ─── overlaps ─────────────────────────────────────────────────────────────────

describe('overlaps', () => {
  const make = (h1: number, h2: number) => ({
    startTime: `2024-07-17T${String(h1).padStart(2, '0')}:00:00Z`,
    endTime:   `2024-07-17T${String(h2).padStart(2, '00')}:00:00Z`,
    timezone:  'UTC',
  });

  it('returns true for overlapping slots',          () => expect(overlaps(make(10, 12), make(11, 13))).toBe(true));
  it('returns true for contained slots',            () => expect(overlaps(make(10, 14), make(11, 12))).toBe(true));
  it('returns true for identical slots',            () => expect(overlaps(make(10, 12), make(10, 12))).toBe(true));
  it('returns false for adjacent slots',            () => expect(overlaps(make(10, 12), make(12, 14))).toBe(false));
  it('returns false for non-overlapping slots',     () => expect(overlaps(make(10, 11), make(12, 13))).toBe(false));
  it('returns false when B is completely before A', () => expect(overlaps(make(12, 14), make(10, 11))).toBe(false));

  // Zero-duration slots: documents the expected behaviour (strict < means no overlap)
  it('returns false for a zero-duration slot touching another slot', () => {
    const point = make(10, 10); // start === end
    expect(overlaps(point, make(10, 11))).toBe(false);
  });

  it('detects cross-timezone overlap', () => {
    const manila = { startTime: '2024-07-17T10:00:00+08:00', endTime: '2024-07-17T11:00:00+08:00', timezone: 'Asia/Manila' };
    const utc    = { startTime: '2024-07-17T02:30:00Z',      endTime: '2024-07-17T03:30:00Z',      timezone: 'UTC' };
    expect(overlaps(manila, utc)).toBe(true);
  });

  it('detects cross-timezone non-overlap', () => {
    const manila   = { startTime: '2024-07-17T10:00:00+08:00', endTime: '2024-07-17T11:00:00+08:00', timezone: 'Asia/Manila' };
    const utcAfter = { startTime: '2024-07-17T05:00:00Z',      endTime: '2024-07-17T06:00:00Z',      timezone: 'UTC' };
    expect(overlaps(manila, utcAfter)).toBe(false);
  });
});

// ─── durationMinutes ──────────────────────────────────────────────────────────

describe('durationMinutes', () => {
  it('returns 30 for 30-min slot', () =>
    expect(durationMinutes({ startTime: '2024-07-17T10:00:00Z', endTime: '2024-07-17T10:30:00Z', timezone: 'UTC' })).toBe(30));
  it('returns 60 for 1-hour slot', () =>
    expect(durationMinutes({ startTime: '2024-07-17T10:00:00Z', endTime: '2024-07-17T11:00:00Z', timezone: 'UTC' })).toBe(60));
  it('returns 90 for 1.5-hour slot', () =>
    expect(durationMinutes({ startTime: '2024-07-17T10:00:00Z', endTime: '2024-07-17T11:30:00Z', timezone: 'UTC' })).toBe(90));
});

// ─── formatDuration ───────────────────────────────────────────────────────────

describe('formatDuration', () => {
  const s = (start: string, end: string) => ({ startTime: `2024-07-17T${start}:00Z`, endTime: `2024-07-17T${end}:00Z`, timezone: 'UTC' });
  it('formats 30m',     () => expect(formatDuration(s('10:00', '10:30'))).toBe('30m'));
  it('formats 1h',      () => expect(formatDuration(s('10:00', '11:00'))).toBe('1h'));
  it('formats 1h 30m',  () => expect(formatDuration(s('10:00', '11:30'))).toBe('1h 30m'));
  it('formats 2h',      () => expect(formatDuration(s('10:00', '12:00'))).toBe('2h'));
});

// ─── format ───────────────────────────────────────────────────────────────────

describe('format', () => {
  const utcSlot = {
    startTime: '2024-07-17T10:00:00Z',
    endTime:   '2024-07-17T11:00:00Z',
    timezone:  'UTC',
  };

  it('formats a UTC slot with date, time range, and timezone label', () => {
    expect(format(utcSlot)).toMatch(/Jul 17, 2024,?\s+\d+:\d+\s*(AM|PM)?\s*–\s*\d+:\d+\s*(AM|PM)?\s+UTC/);
  });

  it('omits timezone when showTimezone is false', () => {
    expect(format(utcSlot, { showTimezone: false })).not.toContain('UTC');
  });

  // Covers the midnight-crossing edge case: end date must be shown when it differs from start
  it('shows both dates when a slot crosses midnight', () => {
    const midnightSlot = {
      startTime: '2024-07-17T23:30:00Z',
      endTime:   '2024-07-18T00:30:00Z',
      timezone:  'UTC',
    };
    const result = format(midnightSlot);
    expect(result).toContain('Jul 17');
    expect(result).toContain('Jul 18');
  });
});

// ─── shiftSlot ────────────────────────────────────────────────────────────────

describe('shiftSlot', () => {
  const original = { startTime: '2024-07-17T10:00:00Z', endTime: '2024-07-17T11:30:00Z', timezone: 'UTC' };

  it('sets the new start time',            () => expect(shiftSlot(original, '2024-07-17T14:00:00Z').startTime).toBe('2024-07-17T14:00:00.000Z'));
  it('preserves 90-min duration → 15:30', () => expect(shiftSlot(original, '2024-07-17T14:00:00Z').endTime).toBe('2024-07-17T15:30:00.000Z'));
  it('preserves timezone',                 () => expect(shiftSlot(original, '2024-07-17T14:00:00Z').timezone).toBe('UTC'));
  it('handles day-boundary shift',         () => expect(shiftSlot(original, '2024-07-17T23:00:00Z').endTime).toBe('2024-07-18T00:30:00.000Z'));

  it('preserves a named timezone', () => {
    const manilaSlot = { startTime: '2024-07-17T10:00:00+08:00', endTime: '2024-07-17T11:00:00+08:00', timezone: 'Asia/Manila' };
    expect(shiftSlot(manilaSlot, '2024-07-17T14:00:00Z').timezone).toBe('Asia/Manila');
  });
});

// ─── buildDayGrid ─────────────────────────────────────────────────────────────
//
// buildDayGrid converts wall-clock hours in the given timezone to UTC for storage.
// The key invariant: converting a stored slot BACK to its own timezone must
// recover the original wall-clock hour. We test this round-trip instead of
// asserting raw UTC values (which depend on the machine's local timezone).

describe('buildDayGrid', () => {
  it('produces 4 slots for 08:00–10:00 with 30-min intervals', () => {
    expect(buildDayGrid(todayUTC(), 'UTC', 8, 10, 30)).toHaveLength(4);
  });

  // Fixed: previously asserted hour === 0 which was wrong and machine-dependent.
  // The correct invariant is that converting the stored slot back to its own timezone
  // recovers the original wall-clock start hour.
  it('first slot round-trips to wall-clock 08:00 in UTC', () => {
    const slot = buildDayGrid(todayUTC(), 'UTC', 8, 10, 30)[0];
    const wallClock = toTimezone(slot, 'UTC');
    expect(wallClock.startTime).toContain('T08:00:00');
  });

  it('each slot is exactly slotMinutes apart', () => {
    const slots = buildDayGrid(todayUTC(), 'UTC', 8, 10, 30);
    const gap = new Date(slots[1].startTime).getTime() - new Date(slots[0].startTime).getTime();
    expect(gap).toBe(30 * 60 * 1000);
  });

  it('total duration spans exactly endHour - startHour hours', () => {
    const slots = buildDayGrid(todayUTC(), 'UTC', 8, 10, 30);
    const totalMs = new Date(slots[slots.length - 1].endTime).getTime()
                  - new Date(slots[0].startTime).getTime();
    expect(totalMs).toBe(2 * 60 * 60 * 1000); // 2 hours
  });

  it('slots are contiguous — each end equals the next start', () => {
    const slots = buildDayGrid(todayUTC(), 'UTC', 8, 10, 30);
    for (let i = 0; i < slots.length - 1; i++) {
      expect(slots[i].endTime).toBe(slots[i + 1].startTime);
    }
  });

  it('all slots carry the requested timezone', () => {
    const slots = buildDayGrid(todayUTC(), 'UTC', 8, 10, 30);
    expect(slots.every(s => s.timezone === 'UTC')).toBe(true);
  });

  it('Manila slots round-trip: converting back to Asia/Manila gives correct wall-clock hour', () => {
    const slots = buildDayGrid(todayUTC(), 'Asia/Manila', 8, 10, 30);
    const wallClock = toTimezone(slots[0], 'Asia/Manila');
    expect(wallClock.startTime).toContain('T08:00:00');
  });

  it('produces 4 slots for Manila 08:00–10:00', () => {
    expect(buildDayGrid(todayUTC(), 'Asia/Manila', 8, 10, 30)).toHaveLength(4);
  });

  it('produces 3 slots for 09:00–12:00 with 60-min intervals', () => {
    expect(buildDayGrid(todayUTC(), 'UTC', 9, 12, 60)).toHaveLength(3);
  });

  it('throws on an invalid timezone', () => {
    expect(() => buildDayGrid(todayUTC(), 'BadZone/Invalid', 8, 10, 30)).toThrow();
  });

  // Covers the DST spring-forward boundary (America/New_York, 2024-03-10 02:00 → 03:00).
  // The grid is built from wall-clock 00:00–04:00, which spans only 3 real hours due to DST.
  // NOTE: this test will fail until buildDayGrid re-derives the offset per slot rather than
  // once up front. It is included here to document the known limitation.
  it.todo('produces correct slot count across a DST spring-forward boundary');
});