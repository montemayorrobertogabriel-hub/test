// src/handlers/scheduling/calendar.ts
// Responsible for returning the full event schedule grouped by day.
// Extracted from sessions.ts to keep each file focused on one responsibility.

import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { listSessions, Session, SessionStatus } from './sessions';

// Returns the full schedule for an event, grouped by day.
// Cancelled sessions are excluded from the calendar.
export async function getCalendar(
  docClient: DynamoDBDocumentClient,
  eventId: string,
  timezone?: string
): Promise<any> {
  const sessions = await listSessions(docClient, eventId);
  const calendar: Record<string, Session[]> = {};

  for (const session of sessions) {
    if (session.status === SessionStatus.CANCELLED) continue;
    // Group by date (YYYY-MM-DD)
    const date = new Date(session.timeSlot.startTime).toISOString().split('T')[0];
    if (!calendar[date]) calendar[date] = [];
    calendar[date].push(session);
  }

  return {
    eventId,
    timezone: timezone || 'UTC',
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