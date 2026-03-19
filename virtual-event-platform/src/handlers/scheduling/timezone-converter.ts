// src/handlers/scheduling/timezone-converter.ts

import { TimeSlot } from './sessions';

// IANA timezone validation

// Returns true if the given string is a valid IANA timezone identifier.
// Uses Intl.DateTimeFormat — available in all Node.js 18+ Lambda runtimes.
export function isValidTimezone(tz: string): boolean {
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// Core: convert a TimeSlot to a different timezone


export function toTimezone(slot: TimeSlot, targetTz: string): TimeSlot {
  if (!isValidTimezone(targetTz)) {
    throw new Error(`Invalid timezone: ${targetTz}`);
  }

  // Intl.DateTimeFormat with timeZone converts a UTC instant to a wall-clock string.
  // We use 'sv-SE' locale to get ISO-ish output (YYYY-MM-DD HH:MM:SS) which we then
  // reformat into a full ISO 8601 string with offset.
  const start = convertInstantToIso(new Date(slot.startTime), targetTz);
  const end = convertInstantToIso(new Date(slot.endTime), targetTz);

  return {
    startTime: start,
    endTime: end,
    timezone: targetTz,
  };
}

// Converts a UTC Date object to a full ISO 8601 string in the given IANA timezone.
// Output example: '2024-07-17T22:00:00+08:00'
function convertInstantToIso(date: Date, tz: string): string {
  // Step 1: Get the wall-clock parts in the target timezone
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = Object.fromEntries(
    fmt.formatToParts(date).map(({ type, value }) => [type, value])
  );

  // Guard against Intl implementations that emit '24' instead of '00' for midnight
  // when hour12: false is set. Normalise to '00' to produce valid ISO strings.
  const hour = parts.hour === '24' ? '00' : parts.hour;

  // Step 2: Build a naive local datetime string
  const localIso = `${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}:${parts.second}`;

  // Step 3: Compute the UTC offset for this instant in this timezone.
  // We do this by comparing what the UTC time "looks like" when parsed as the target tz.
  const offsetMinutes = getUtcOffsetMinutes(date, tz);
  const offsetStr = formatOffsetString(offsetMinutes);

  return `${localIso}${offsetStr}`;
}

// Returns the UTC offset in minutes for the given instant in the given timezone.
// Positive = ahead of UTC (e.g. Manila = +480), negative = behind (e.g. New York = -300 in EST).
function getUtcOffsetMinutes(date: Date, tz: string): number {
  // Parse the same instant in UTC and in the target tz, then diff them
  const utcStr = date.toLocaleString('sv-SE', { timeZone: 'UTC' });       // 'YYYY-MM-DD HH:MM:SS'
  const tzStr  = date.toLocaleString('sv-SE', { timeZone: tz });          // 'YYYY-MM-DD HH:MM:SS'

  const utcMs = new Date(utcStr.replace(' ', 'T') + 'Z').getTime();
  const tzMs  = new Date(tzStr.replace(' ', 'T') + 'Z').getTime();

  return Math.round((tzMs - utcMs) / 60_000);
}

// Converts an offset in minutes to ±HH:MM string (e.g. +08:00, -05:00, +00:00).
function formatOffsetString(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs  = Math.abs(offsetMinutes);
  const hh   = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm   = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

// Overlap detection


export function overlaps(a: TimeSlot, b: TimeSlot): boolean {
  const startA = new Date(a.startTime).getTime();
  const endA   = new Date(a.endTime).getTime();
  const startB = new Date(b.startTime).getTime();
  const endB   = new Date(b.endTime).getTime();

  // Standard interval overlap: A starts before B ends AND B starts before A ends
  return startA < endB && startB < endA;
}

// Returns the duration of a TimeSlot in minutes.
export function durationMinutes(slot: TimeSlot): number {
  const start = new Date(slot.startTime).getTime();
  const end   = new Date(slot.endTime).getTime();
  return Math.round((end - start) / 60_000);
}

// Human-readable formatting

// Formatting options passed to format()
export interface FormatOptions {
  locale?: string;           // BCP 47 locale tag, e.g. 'en-PH', 'ja-JP', 'en-US'. Defaults to 'en-US'.
  showTimezone?: boolean;    // Whether to append the timezone abbreviation. Defaults to true.
  dateStyle?: 'full' | 'long' | 'medium' | 'short';  // Defaults to 'medium'
  timeStyle?: 'full' | 'long' | 'medium' | 'short';  // Defaults to 'short'
}


export function format(slot: TimeSlot, options: FormatOptions = {}): string {
  const {
    locale       = 'en-US',
    showTimezone = true,
    dateStyle    = 'medium',
    timeStyle    = 'short',
  } = options;

  const tz = slot.timezone || 'UTC';

  const dateFmt = new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    dateStyle,
  });

  const timeFmt = new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    timeStyle,
  });

  const tzNameFmt = new Intl.DateTimeFormat(locale, {
    timeZone: tz,
    timeZoneName: 'short',
  });

  const start  = new Date(slot.startTime);
  const end    = new Date(slot.endTime);
  const dateStart = dateFmt.format(start);
  const dateEnd   = dateFmt.format(end);
  const tStart = timeFmt.format(start);
  const tEnd   = timeFmt.format(end);

  // Extract the timezone abbreviation (e.g. "PST", "PHT", "JST") from the formatted parts
  let tzAbbr = '';
  if (showTimezone) {
    const parts = tzNameFmt.formatToParts(start);
    tzAbbr = ' ' + (parts.find(p => p.type === 'timeZoneName')?.value ?? tz);
  }

  // If the slot crosses midnight in its stored timezone, show both dates to avoid ambiguity
  if (dateStart !== dateEnd) {
    return `${dateStart}, ${tStart} – ${dateEnd}, ${tEnd}${tzAbbr}`;
  }

  return `${dateStart}, ${tStart} – ${tEnd}${tzAbbr}`;
}

// Returns a short duration string, e.g. "1h 30m" or "45m".
export function formatDuration(slot: TimeSlot): string {
  const mins = durationMinutes(slot);
  const h    = Math.floor(mins / 60);
  const m    = mins % 60;
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}


export function shiftSlot(slot: TimeSlot, newStartIso: string): TimeSlot {
  const durationMs = new Date(slot.endTime).getTime() - new Date(slot.startTime).getTime();
  const newStart   = new Date(newStartIso);
  const newEnd     = new Date(newStart.getTime() + durationMs);

  return {
    startTime: newStart.toISOString(),
    endTime:   newEnd.toISOString(),
    timezone:  slot.timezone,
  };
}


export function buildDayGrid(
  dateStr: string,       // e.g. '2024-07-17'
  timezone: string,
  startHour: number = 8,
  endHour: number   = 20,
  slotMinutes: number = 30,
): TimeSlot[] {
  if (!isValidTimezone(timezone)) throw new Error(`Invalid timezone: ${timezone}`);
  if (startHour < 0 || endHour > 24 || startHour >= endHour) throw new Error('Invalid hour range');
  if (slotMinutes < 5 || slotMinutes > 120) throw new Error('slotMinutes must be 5–120');

  const slots: TimeSlot[] = [];

  
  const wallClockStartUtc = new Date(
    `${dateStr}T${String(startHour).padStart(2, '0')}:00:00Z`
  );
  const tzOffset = getUtcOffsetMinutes(wallClockStartUtc, timezone);
  let current = new Date(wallClockStartUtc.getTime() - tzOffset * 60_000);

  const endMs = current.getTime() + (endHour - startHour) * 3_600_000;

  while (current.getTime() < endMs) {
    const slotStart = current.toISOString();
    const slotEnd   = new Date(current.getTime() + slotMinutes * 60_000).toISOString();
    slots.push({ startTime: slotStart, endTime: slotEnd, timezone });
    current = new Date(current.getTime() + slotMinutes * 60_000);
  }

  return slots;
}