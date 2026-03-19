// src/handlers/scheduling/schedule-builder.ts

import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { z } from 'zod';

import { Session, TimeSlot, SessionStatus, listSessions, updateSession } from './sessions';
import { Track } from './tracks';
import { validateSessionSlot, Conflict } from './conflict-detector';
import { toTimezone, overlaps, format, formatDuration, shiftSlot, buildDayGrid, isValidTimezone } from './timezone-converter';

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;

// Types

// One cell in the schedule grid: a time slot that may or may not have a session assigned.
export interface GridCell {
  timeSlot: TimeSlot;                   // The slot in the requested display timezone
  timeSlotFormatted: string;            // Human-readable label, e.g. "Jul 17, 2024, 10:00 – 10:30 AM PHT"
  duration: string;                     // e.g. "30m"
  session: Session | null;              // Assigned session, or null if the slot is empty
  hasConflict: boolean;                 // True if this cell has a detected overlap with another session
  conflicts: Conflict[];                // Details of any detected conflicts
}

// One column in the schedule grid — all slots for a single track.
export interface TrackColumn {
  track: Track;
  cells: GridCell[];
}

// The full grid for a single day.
export interface DaySchedule {
  date: string;                         // YYYY-MM-DD in the display timezone
  timezone: string;
  tracks: TrackColumn[];
  unscheduledSessions: Session[];       // Sessions with no trackId or outside the displayed hours
}

// A result from moveSession or bulkSchedule — includes what changed and any conflicts found.
export interface ScheduleResult {
  success: boolean;
  session?: Session;
  conflicts: Conflict[];
  message: string;
}

// Validation schemas

// Used by the PATCH /sessions/:id/move endpoint
export const MoveSessionSchema = z.object({
  newStartTime: z.string().datetime({ message: 'newStartTime must be an ISO 8601 datetime' }),
  newEndTime:   z.string().datetime({ message: 'newEndTime must be an ISO 8601 datetime' }).optional(),
  newTrackId:   z.string().optional(),
  timezone:     z.string().optional(),
});

// Used by the POST /events/:id/schedule/bulk endpoint
export const BulkScheduleSchema = z.object({
  assignments: z.array(z.object({
    sessionId:    z.string().min(1),
    newStartTime: z.string().datetime(),
    newEndTime:   z.string().datetime().optional(),
    newTrackId:   z.string().optional(),
  })).min(1).max(100),
  timezone: z.string().optional(),
});

// Used by GET /events/:id/schedule endpoint query params
export const ScheduleQuerySchema = z.object({
  date:           z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD').optional(),
  timezone:       z.string().default('UTC'),
  startHour:      z.coerce.number().int().min(0).max(23).default(8),
  endHour:        z.coerce.number().int().min(1).max(24).default(20),
  slotMinutes:    z.coerce.number().int().min(5).max(120).default(30),
});

// Build schedule grid

// Returns the complete schedule grid for a single day of an event.
// The grid has one column per track and one row per time slot.
// Sessions that span multiple slots are placed in the first matching slot.
//
// Pass a date string (YYYY-MM-DD in the display timezone) and a display timezone.
// If no date is given, defaults to today in the given timezone.
export async function buildScheduleGrid(
  docClient: DynamoDBDocumentClient,
  eventId: string,
  tracks: Track[],
  options: z.infer<typeof ScheduleQuerySchema>,
): Promise<DaySchedule> {
  const { timezone, startHour, endHour, slotMinutes } = options;

  if (!isValidTimezone(timezone)) throw new Error(`Invalid timezone: ${timezone}`);

  // Default to today in the display timezone if no date provided
  const date = options.date ?? getTodayInTimezone(timezone);

  // Fetch all non-cancelled sessions for the event
  const allSessions = await listSessions(docClient, eventId);
  const activeSessions = allSessions.filter(s => s.status !== SessionStatus.CANCELLED);

  // Build the time-slot grid for the day
  const gridSlots = buildDayGrid(date, timezone, startHour, endHour, slotMinutes);

  // Map each track to its column of cells
  const trackColumns: TrackColumn[] = tracks.map(track => {
    const trackSessions = activeSessions.filter(s => s.trackId === track.trackId);

    const cells: GridCell[] = gridSlots.map(gridSlot => {
      // Find the session assigned to this track whose start falls within this grid slot
      const session = trackSessions.find(s =>
        sessionFallsInSlot(s.timeSlot, gridSlot)
      ) ?? null;

      // Convert the grid slot into the display timezone for the label
      const displaySlot  = toTimezone(gridSlot, timezone);
      const conflicts: Conflict[] = [];

      // Check for track-level conflicts (two sessions in the same track overlapping)
      if (session) {
        for (const other of trackSessions) {
          if (other.sessionId === session.sessionId) continue;
          if (overlaps(session.timeSlot, other.timeSlot)) {
            conflicts.push({
              type: 'TRACK',
              conflictingSessionId: other.sessionId,
              conflictingSessionTitle: other.title,
              message: `"${session.title}" overlaps with "${other.title}" in track ${track.name}`,
            });
          }
        }
      }

      return {
        timeSlot: displaySlot,
        timeSlotFormatted: format(displaySlot, { locale: 'en-US', showTimezone: true }),
        duration: formatDuration(gridSlot),
        session,
        hasConflict: conflicts.length > 0,
        conflicts,
      };
    });

    return { track, cells };
  });

  // Sessions without a track, or outside the displayed hour range, go in the unscheduled list
  const unscheduledSessions = activeSessions.filter(s =>
    !s.trackId || !sessionIsOnDay(s.timeSlot, date, timezone)
  );

  return { date, timezone, tracks: trackColumns, unscheduledSessions };
}

// Move a single session


// Moves a session to a new start time (and optionally a new track), with conflict detection.
// If newEndTime is omitted the original duration is preserved.
// Returns success: false and a conflicts array if moving would cause a conflict.
export async function moveSession(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string,
  input: z.infer<typeof MoveSessionSchema>,
): Promise<ScheduleResult> {
  // Validate the move target
  const start = new Date(input.newStartTime);
  const originalSession = await fetchSessionById(docClient, sessionId);
  if (!originalSession) {
    return { success: false, conflicts: [], message: 'Session not found' };
  }

  // Compute new end time: use provided value or preserve duration
  let newEndIso: string;
  if (input.newEndTime) {
    newEndIso = input.newEndTime;
  } else {
    const newSlot = shiftSlot(originalSession.timeSlot, input.newStartTime);
    newEndIso = newSlot.endTime;
  }

  if (new Date(newEndIso).getTime() <= start.getTime()) {
    return { success: false, conflicts: [], message: 'newEndTime must be after newStartTime' };
  }

  const newTimeSlot: TimeSlot = {
    startTime: input.newStartTime,
    endTime:   newEndIso,
    timezone:  input.timezone ?? originalSession.timeSlot.timezone,
  };

  const newTrackId = input.newTrackId ?? originalSession.trackId;

  // Run conflict detection before saving
  const conflicts = await validateSessionSlot(
    docClient,
    originalSession.speakers,
    newTrackId,
    newTimeSlot,
    sessionId,           // exclude this session from conflict check against itself
  );

  if (conflicts.length > 0) {
    return {
      success: false,
      conflicts,
      message: `Cannot move session — ${conflicts.length} conflict(s) detected`,
    };
  }

  // Apply the move using the existing updateSession function so domain events fire
  const updated = await updateSession(docClient, eventBridgeClient, sessionId, {
    timeSlot:  newTimeSlot,
    trackId:   newTrackId,
  });

  return {
    success: true,
    session: updated,
    conflicts: [],
    message: 'Session moved successfully',
  };
}

// ─────────────────────────────────────────────
// Bulk schedule
// ─────────────────────────────────────────────

// Applies multiple session moves in a single call.
// Processes assignments sequentially so earlier moves are visible to later conflict checks.
// Returns per-assignment results — partial success is possible.
export async function bulkSchedule(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  input: z.infer<typeof BulkScheduleSchema>,
): Promise<{ results: ScheduleResult[]; successCount: number; failureCount: number }> {
  const results: ScheduleResult[] = [];
  let successCount = 0;
  let failureCount = 0;

  for (const assignment of input.assignments) {
    const result = await moveSession(docClient, eventBridgeClient, assignment.sessionId, {
      newStartTime: assignment.newStartTime,
      newEndTime:   assignment.newEndTime,
      newTrackId:   assignment.newTrackId,
      timezone:     input.timezone,
    });

    results.push(result);
    if (result.success) successCount++;
    else failureCount++;
  }

  return { results, successCount, failureCount };
}

// ─────────────────────────────────────────────
// Auto-schedule proposal
// ─────────────────────────────────────────────

// Given a list of unscheduled sessions and a set of tracks, produces a conflict-free
// placement proposal by filling available slots greedily (earliest slot first).
//
// Returns a list of proposed assignments — does NOT write to DynamoDB.
// The caller should review and then pass to bulkSchedule to apply.
export interface ProposedAssignment {
  sessionId:    string;
  sessionTitle: string;
  newStartTime: string;
  newEndTime:   string;
  trackId:      string;
  displaySlot:  string;          // Human-readable, e.g. "Jul 17, 2024, 10:00 – 11:00 AM PHT"
}

export async function proposeSchedule(
  docClient: DynamoDBDocumentClient,
  eventId: string,
  unscheduledSessionIds: string[],
  tracks: Track[],
  options: {
    date: string;           // YYYY-MM-DD in the target timezone
    timezone: string;
    startHour?: number;
    endHour?: number;
  },
): Promise<{ proposals: ProposedAssignment[]; unplaceable: string[] }> {
  const { date, timezone, startHour = 8, endHour = 20 } = options;

  // Fetch all existing sessions so we know what slots are already occupied
  const existing = await listSessions(docClient, eventId);
  const booked   = existing.filter(s => s.status !== SessionStatus.CANCELLED);

  const proposals:   ProposedAssignment[] = [];
  const unplaceable: string[]             = [];

  // Track which slots are already taken (keyed by "trackId|startTimeISO")
  const occupied = new Set<string>(
    booked
      .filter(s => s.trackId)
      .map(s => `${s.trackId}|${new Date(s.timeSlot.startTime).toISOString()}`)
  );

  for (const sessionId of unscheduledSessionIds) {
    const session = booked.find(s => s.sessionId === sessionId)
      ?? (await fetchSessionById(docClient, sessionId));

    if (!session) {
      unplaceable.push(sessionId);
      continue;
    }

    const durationMs =
      new Date(session.timeSlot.endTime).getTime() -
      new Date(session.timeSlot.startTime).getTime();

    let placed = false;

    // Try each track, then each slot within the day
    outer: for (const track of tracks) {
      const daySlots = buildDayGrid(date, timezone, startHour, endHour, Math.round(durationMs / 60_000));

      for (const slot of daySlots) {
        const key = `${track.trackId}|${new Date(slot.startTime).toISOString()}`;
        if (occupied.has(key)) continue;

        // Check speaker conflicts
        const conflicts = await validateSessionSlot(
          docClient,
          session.speakers,
          track.trackId,
          slot,
          sessionId,
        );
        if (conflicts.length > 0) continue;

        // Slot is free — propose this placement
        const displaySlot = toTimezone(slot, timezone);
        proposals.push({
          sessionId,
          sessionTitle: session.title,
          newStartTime: slot.startTime,
          newEndTime:   slot.endTime,
          trackId:      track.trackId,
          displaySlot:  format(displaySlot, { locale: 'en-US', showTimezone: true }),
        });

        occupied.add(key);
        placed = true;
        break outer;
      }
    }

    if (!placed) unplaceable.push(sessionId);
  }

  return { proposals, unplaceable };
}

// ─────────────────────────────────────────────
// Internal helpers
// ─────────────────────────────────────────────

// Fetches a single session by its sessionId using GSI1.
async function fetchSessionById(
  docClient: DynamoDBDocumentClient,
  sessionId: string,
): Promise<Session | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK = :sk',
      ExpressionAttributeValues: {
        ':pk': `SESSION#${sessionId}`,
        ':sk': 'METADATA',
      },
    })
  );
  return (result.Items?.[0] as Session) ?? null;
}

// Returns today's date string (YYYY-MM-DD) in the given IANA timezone.
function getTodayInTimezone(tz: string): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(new Date());
}

// Returns true if the session's start time falls within the grid slot window.
// A session "belongs" to a slot if its start >= slot.start AND its start < slot.end.
function sessionFallsInSlot(sessionSlot: TimeSlot, gridSlot: TimeSlot): boolean {
  const sessionStart = new Date(sessionSlot.startTime).getTime();
  const gridStart    = new Date(gridSlot.startTime).getTime();
  const gridEnd      = new Date(gridSlot.endTime).getTime();
  return sessionStart >= gridStart && sessionStart < gridEnd;
}

// Returns true if the session has any part of its time slot on the given date
// (expressed as YYYY-MM-DD in the given display timezone).
function sessionIsOnDay(sessionSlot: TimeSlot, date: string, tz: string): boolean {
  const displaySlot = toTimezone(sessionSlot, tz);
  const sessionDate = displaySlot.startTime.split('T')[0];
  return sessionDate === date;
}