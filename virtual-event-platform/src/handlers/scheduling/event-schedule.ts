// src/handlers/scheduling/event-schedule.ts
// Implements the EventSchedule entity from the domain model (doc3 p.5).
//
// The domain model shows EventSchedule as an entity owned by the Event aggregate.
// It holds:
//   - sessions[]      (queried from their own SESSION items, not stored here)
//   - breaks[]        (stored on this record)
//   - milestones[]    (stored on this record)
//   - getSessionsForDay(date)
//   - getSessionsByTrack(trackId)
//   - checkConflicts()
//
// DynamoDB key: PK = EVENT#<eventId>  SK = SCHEDULE
// Breaks and milestones are embedded arrays on that single item.
// Sessions live in their own items and are queried on demand.

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { ulid } from 'ulid';
import { z } from 'zod';
import { publishDomainEvent } from './event-publisher';
import { listSessions, Session, SessionStatus, TimeSlot } from './sessions';
import { toTimezone, overlaps } from './timezone-converter';

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;

// ─── Types ────────────────────────────────────────────────────────────────────

// A break is a scheduled pause in the programme (e.g. lunch, coffee)
export interface Break {
  breakId:      string;
  title:        string;
  description?: string;
  timeSlot:     TimeSlot;
}

// A milestone marks a key moment in the event (e.g. "Doors open", "Award ceremony")
export interface Milestone {
  milestoneId:  string;
  title:        string;
  description?: string;
  time:         string;   // ISO-8601 datetime
}

// The EventSchedule entity — one per event
export interface EventSchedule {
  eventId:    string;
  breaks:     Break[];
  milestones: Milestone[];
  createdAt:  string;
  updatedAt:  string;
}

// A conflict detected across the full schedule
export interface ScheduleConflict {
  type:                    'SPEAKER' | 'TRACK';
  sessionId:               string;
  sessionTitle:            string;
  conflictingSessionId:    string;
  conflictingSessionTitle: string;
  message:                 string;
}

// ─── Validation schemas ───────────────────────────────────────────────────────

const TimeSlotSchema = z.object({
  startTime: z.string().datetime(),
  endTime:   z.string().datetime(),
  timezone:  z.string().min(1),
});

export const AddBreakSchema = z.object({
  title:       z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  timeSlot:    TimeSlotSchema,
});

export const AddMilestoneSchema = z.object({
  title:       z.string().min(1).max(200),
  description: z.string().max(1000).optional(),
  time:        z.string().datetime(),
});

// ─── Get or create ────────────────────────────────────────────────────────────

// Returns the EventSchedule for an event, creating an empty one if it doesn't exist.
export async function getOrCreateEventSchedule(
  docClient: DynamoDBDocumentClient,
  eventId: string
): Promise<EventSchedule> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: `EVENT#${eventId}`, SK: 'SCHEDULE' },
    })
  );

  if (result.Item) return result.Item as EventSchedule;

  const now: string = new Date().toISOString();
  const schedule: EventSchedule = {
    eventId,
    breaks:     [],
    milestones: [],
    createdAt:  now,
    updatedAt:  now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK:         `EVENT#${eventId}`,
        SK:         'SCHEDULE',
        entityType: 'EVENTSCHEDULE',
        ...schedule,
      },
      // Guard against a race if two Lambda instances bootstrap simultaneously
      ConditionExpression: 'attribute_not_exists(PK)',
    })
  );

  return schedule;
}

// ─── Breaks ───────────────────────────────────────────────────────────────────

// Adds a break (e.g. lunch, coffee) to the event schedule.
export async function addBreak(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  eventId: string,
  input: z.infer<typeof AddBreakSchema>
): Promise<Break> {
  const now     = new Date().toISOString();
  const breakId = ulid();

  const start = new Date(input.timeSlot.startTime).getTime();
  const end   = new Date(input.timeSlot.endTime).getTime();
  if (end <= start) throw new Error('endTime must be after startTime');

  const newBreak: Break = {
    breakId,
    title:       input.title,
    description: input.description,
    timeSlot:    input.timeSlot,
  };

  await getOrCreateEventSchedule(docClient, eventId);

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `EVENT#${eventId}`, SK: 'SCHEDULE' },
      UpdateExpression:
        'SET #breaks = list_append(if_not_exists(#breaks, :empty), :newBreak), updatedAt = :updatedAt',
      ExpressionAttributeNames:  { '#breaks': 'breaks' },
      ExpressionAttributeValues: {
        ':newBreak':  [newBreak],
        ':empty':     [],
        ':updatedAt': now,
      },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'BreakAdded', {
    breakId, eventId, title: input.title, timeSlot: input.timeSlot, addedAt: now,
  });

  return newBreak;
}

// Removes a break from the event schedule by breakId.
export async function removeBreak(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  eventId: string,
  breakId: string
): Promise<void> {
  const now      = new Date().toISOString();
  const schedule = await getOrCreateEventSchedule(docClient, eventId);

  if (!schedule.breaks.find((b) => b.breakId === breakId)) {
    throw new Error(`Break not found: ${breakId}`);
  }

  const updatedBreaks = schedule.breaks.filter((b) => b.breakId !== breakId);

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `EVENT#${eventId}`, SK: 'SCHEDULE' },
      UpdateExpression:
        'SET #breaks = :breaks, updatedAt = :updatedAt',
      ExpressionAttributeNames:  { '#breaks': 'breaks' },
      ExpressionAttributeValues: { ':breaks': updatedBreaks, ':updatedAt': now },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'BreakRemoved', {
    breakId, eventId, removedAt: now,
  });
}

// ─── Milestones ───────────────────────────────────────────────────────────────

// Adds a milestone to the event schedule (e.g. "Doors open", "Keynote starts").
export async function addMilestone(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  eventId: string,
  input: z.infer<typeof AddMilestoneSchema>
): Promise<Milestone> {
  const now         = new Date().toISOString();
  const milestoneId = ulid();

  const milestone: Milestone = {
    milestoneId,
    title:       input.title,
    description: input.description,
    time:        input.time,
  };

  await getOrCreateEventSchedule(docClient, eventId);

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `EVENT#${eventId}`, SK: 'SCHEDULE' },
      UpdateExpression:
        'SET milestones = list_append(if_not_exists(milestones, :empty), :newMilestone), updatedAt = :updatedAt',
      ExpressionAttributeValues: {
        ':newMilestone': [milestone],
        ':empty':        [],
        ':updatedAt':    now,
      },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'MilestoneAdded', {
    milestoneId, eventId, title: input.title, time: input.time, addedAt: now,
  });

  return milestone;
}

// Removes a milestone from the event schedule by milestoneId.
export async function removeMilestone(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  eventId: string,
  milestoneId: string
): Promise<void> {
  const now      = new Date().toISOString();
  const schedule = await getOrCreateEventSchedule(docClient, eventId);

  if (!schedule.milestones.find((m) => m.milestoneId === milestoneId)) {
    throw new Error(`Milestone not found: ${milestoneId}`);
  }

  const updated = schedule.milestones.filter((m) => m.milestoneId !== milestoneId);

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `EVENT#${eventId}`, SK: 'SCHEDULE' },
      UpdateExpression:
        'SET milestones = :milestones, updatedAt = :updatedAt',
      ExpressionAttributeValues: { ':milestones': updated, ':updatedAt': now },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'MilestoneRemoved', {
    milestoneId, eventId, removedAt: now,
  });
}

// ─── getSessionsForDay ────────────────────────────────────────────────────────

// Returns all sessions for an event that fall on the given calendar date.
// The date is matched in the requested timezone so sessions crossing midnight
// are grouped correctly (e.g. 23:00 UTC = next day in Asia/Manila).
export async function getSessionsForDay(
  docClient: DynamoDBDocumentClient,
  eventId: string,
  date: string,            // 'YYYY-MM-DD'
  timezone: string = 'UTC'
): Promise<Session[]> {
  const allSessions = await listSessions(docClient, eventId);

  return allSessions.filter((session) => {
    const converted   = toTimezone(session.timeSlot, timezone);
    const sessionDate = converted.startTime.split('T')[0];
    return sessionDate === date;
  });
}

// ─── getSessionsByTrack ───────────────────────────────────────────────────────

// Returns all sessions assigned to a specific track, sorted by start time.
export async function getSessionsByTrack(
  docClient: DynamoDBDocumentClient,
  eventId: string,
  trackId: string
): Promise<Session[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `TRACK#${trackId}`,
        ':sk': 'SESSION#',
      },
    })
  );

  const sessions = (result.Items || []) as Session[];
  sessions.sort(
    (a, b) =>
      new Date(a.timeSlot.startTime).getTime() -
      new Date(b.timeSlot.startTime).getTime()
  );
  return sessions;
}

// ─── checkConflicts ───────────────────────────────────────────────────────────

// Scans every session pair in the event for speaker and track double-bookings.
// Returns all conflicts found across the entire schedule.
// O(n²) — intended for admin/validation use, not hot paths.
export async function checkConflicts(
  docClient: DynamoDBDocumentClient,
  eventId: string
): Promise<ScheduleConflict[]> {
  const sessions  = await listSessions(docClient, eventId);
  const conflicts: ScheduleConflict[] = [];

  for (let i = 0; i < sessions.length; i++) {
    const a = sessions[i];
    for (let j = i + 1; j < sessions.length; j++) {
      const b = sessions[j];

      // Cancelled sessions never cause conflicts
      if (a.status === SessionStatus.CANCELLED || b.status === SessionStatus.CANCELLED) continue;

      // Only compare pairs that actually overlap in time
      if (!overlaps(a.timeSlot, b.timeSlot)) continue;

      // Speaker conflicts
      const sharedSpeakers = a.speakers.filter((s) => b.speakers.includes(s));
      for (const speakerId of sharedSpeakers) {
        conflicts.push({
          type:                    'SPEAKER',
          sessionId:               a.sessionId,
          sessionTitle:            a.title,
          conflictingSessionId:    b.sessionId,
          conflictingSessionTitle: b.title,
          message: `Speaker ${speakerId} is double-booked between "${a.title}" and "${b.title}"`,
        });
      }

      // Track conflict
      if (a.trackId && a.trackId === b.trackId) {
        conflicts.push({
          type:                    'TRACK',
          sessionId:               a.sessionId,
          sessionTitle:            a.title,
          conflictingSessionId:    b.sessionId,
          conflictingSessionTitle: b.title,
          message: `Track ${a.trackId} has overlapping sessions "${a.title}" and "${b.title}"`,
        });
      }
    }
  }

  return conflicts;
}