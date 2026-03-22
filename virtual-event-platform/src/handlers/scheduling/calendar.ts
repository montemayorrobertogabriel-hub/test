// src/handlers/scheduling/calendar.ts
// Responsible for returning the full event schedule grouped by day,
// and for exporting the schedule as an iCal (.ics) file.
// C4 diagram: "Calendar views, iCal export, timezone conversion"

import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { listSessions, Session, SessionStatus } from './sessions';
import { toTimezone } from './timezone-converter';

// Returns the full schedule for an event, grouped by day.
// Cancelled sessions are excluded from the calendar.
// Sessions are grouped by date in the requested timezone (defaults to UTC).
export async function getCalendar(
  docClient: DynamoDBDocumentClient,
  eventId: string,
  timezone?: string
): Promise<any> {
  const tz = timezone || 'UTC';
  const sessions = await listSessions(docClient, eventId);
  const calendar: Record<string, Session[]> = {};

  for (const session of sessions) {
    if (session.status === SessionStatus.CANCELLED) continue;
    // Convert the session's start time to the display timezone before extracting the date.
    // Previously this used toISOString() which always returns UTC, so a session starting
    // at 2024-07-17T23:00:00+08:00 (Manila) would be grouped under 2024-07-17 in UTC
    // instead of the correct local date 2024-07-18.
    const converted = toTimezone(session.timeSlot, tz);
    const date = converted.startTime.split('T')[0];
    if (!calendar[date]) calendar[date] = [];
    calendar[date].push(session);
  }

  return {
    eventId,
    timezone: tz,
    days: Object.entries(calendar)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, daySessions]) => ({
        date,
        sessions: daySessions,
        sessionCount: daySessions.length,
      })),
    totalSessions: sessions.filter((s) => s.status !== SessionStatus.CANCELLED).length,
  };
}

// ─── iCal export ─────────────────────────────────────────────────────────────

// Escapes special characters in iCal text fields per RFC 5545.
function escapeIcal(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/;/g,  '\\;')
    .replace(/,/g,  '\\,')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '');
}

// Formats a Date as an iCal UTC datetime string: YYYYMMDDTHHmmssZ
function toIcalDate(iso: string): string {
  return new Date(iso)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

// Folds long iCal lines at 75 octets per RFC 5545 §3.1.
function foldLine(line: string): string {
  if (line.length <= 75) return line;
  const chunks: string[] = [];
  let offset = 0;
  while (offset < line.length) {
    const limit = offset === 0 ? 75 : 74;
    chunks.push(line.slice(offset, offset + limit));
    offset += limit;
  }
  return chunks.join('\r\n ');
}

export interface IcalExportOptions {
  calendarName?: string;
  timezone?: string;
  // Only export specific sessions (omit for all)
  sessionIds?: string[];
}

// Generates a valid iCal (.ics) string for all non-cancelled sessions in an event.
// Returns a string ready to send with Content-Type: text/calendar.
export async function exportIcal(
  docClient: DynamoDBDocumentClient,
  eventId: string,
  options: IcalExportOptions = {}
): Promise<string> {
  const allSessions = await listSessions(docClient, eventId);

  let sessions = allSessions.filter((s) => s.status !== SessionStatus.CANCELLED);

  if (options.sessionIds && options.sessionIds.length > 0) {
    const ids = new Set(options.sessionIds);
    sessions = sessions.filter((s) => ids.has(s.sessionId));
  }

  const calName = escapeIcal(options.calendarName || `Event ${eventId}`);
  const now     = toIcalDate(new Date().toISOString());

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//VEM Scheduling//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${calName}`,
    'X-WR-TIMEZONE:UTC',
  ];

  for (const session of sessions) {
    const uid     = `${session.sessionId}@vem.scheduling`;
    const dtstart = toIcalDate(session.timeSlot.startTime);
    const dtend   = toIcalDate(session.timeSlot.endTime);
    const summary = escapeIcal(session.title);
    const desc    = escapeIcal(session.description || '');
    const status  = session.status === SessionStatus.LIVE ? 'CONFIRMED' : 'TENTATIVE';

    lines.push('BEGIN:VEVENT');
    lines.push(foldLine(`UID:${uid}`));
    lines.push(`DTSTAMP:${now}`);
    lines.push(`DTSTART:${dtstart}`);
    lines.push(`DTEND:${dtend}`);
    lines.push(foldLine(`SUMMARY:${summary}`));
    if (desc)              lines.push(foldLine(`DESCRIPTION:${desc}`));
    lines.push(`STATUS:${status}`);
    lines.push(`X-SESSION-TYPE:${session.sessionType}`);
    if (session.trackId)   lines.push(`X-TRACK-ID:${session.trackId}`);
    if (session.streamConfig?.streamUrl) {
      lines.push(foldLine(`URL:${session.streamConfig.streamUrl}`));
    }
    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');

  // iCal requires CRLF line endings (RFC 5545 §3.1)
  return lines.join('\r\n') + '\r\n';
}