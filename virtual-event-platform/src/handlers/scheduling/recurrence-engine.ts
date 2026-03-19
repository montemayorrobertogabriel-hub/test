// src/handlers/scheduling/recurrence-engine.ts
// Implements the Recurrence Engine component from the C4 architecture.
//
// Responsibility: given a "template" session with a recurrence rule,
// generate all concrete recurring session instances and persist them to DynamoDB.
//
// Supported frequencies match the domain model (doc3 p.5): DAILY | WEEKLY | MONTHLY
// interval: number — how many frequency-units between each occurrence (e.g. interval 2 + WEEKLY = every 2 weeks)
// byDay: DayOfWeek[] — when frequency is WEEKLY, restrict occurrences to these days of the week
// Each generated instance is an independent SESSION record so every other part
// of the system (conflict-detector, calendar, reminders) works with them normally.

import { DynamoDBDocumentClient, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { ulid } from 'ulid';
import { z } from 'zod';
import { publishDomainEvent } from './event-publisher';
import { validateSessionSlot } from './conflict-detector';
import { SessionStatus, SessionType, Session, TimeSlot } from './sessions';

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;

// ─── Types ────────────────────────────────────────────────────────────────────

// Frequencies exactly as listed in the domain model (doc3 p.5)
export type RecurrenceFrequency = 'DAILY' | 'WEEKLY' | 'MONTHLY';

// Days of the week — used with byDay when frequency is WEEKLY
export type DayOfWeek = 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN';

// A recurrence rule matches the RecurrenceRule value object in the domain model (doc3 p.5):
//   frequency: DAILY | WEEKLY | MONTHLY
//   interval:  how many frequency-units between occurrences (default 1)
//              e.g. frequency=WEEKLY + interval=2 → every 2 weeks
//   endDate:   hard calendar stop (no instances after this date)
//   count:     max number of instances to generate
//   byDay:     only generate occurrences on these days of the week (WEEKLY only)
export interface RecurrenceRule {
  frequency: RecurrenceFrequency;
  interval?: number;       // defaults to 1
  endDate?: string;        // ISO-8601 date string — aligns with domain model field name
  count?: number;          // optional cap; if omitted, only endDate limits generation
  byDay?: DayOfWeek[];     // e.g. ['MON', 'WED', 'FRI'] for a MWF series
}

// Everything needed to generate a series of recurring sessions
export interface RecurringSessionInput {
  eventId: string;
  trackId?: string;
  title: string;
  description?: string;
  sessionType: SessionType;
  // The first occurrence's time slot — subsequent slots are derived from this
  baseTimeSlot: TimeSlot;
  speakerIds?: string[];
  moderatorIds?: string[];
  capacity?: number;
  streamConfig?: { recordingEnabled: boolean; chatEnabled: boolean };
  recurrenceRule: RecurrenceRule;
}

// Summary returned after generating a series
export interface RecurrenceResult {
  seriesId: string;
  generated: number;
  skipped: number;
  instances: Session[];
  conflicts: { occurrence: number; startTime: string; reason: string }[];
}

// ─── Validation schema ────────────────────────────────────────────────────────

const RecurrenceRuleSchema = z.object({
  frequency: z.enum(['DAILY', 'WEEKLY', 'MONTHLY']),
  interval:  z.number().int().min(1).max(52).optional(),
  endDate:   z.string().datetime().optional(),
  count:     z.number().int().min(1).max(365).optional(),
  byDay:     z.array(z.enum(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'])).optional(),
}).refine(
  (r) => r.count !== undefined || r.endDate !== undefined,
  { message: 'RecurrenceRule must specify either count or endDate (or both)' }
);

export const RecurringSessionSchema = z.object({
  eventId: z.string().min(1),
  trackId: z.string().optional(),
  title: z.string().min(1).max(300),
  description: z.string().max(3000).optional(),
  sessionType: z.nativeEnum(SessionType),
  baseTimeSlot: z.object({
    startTime: z.string().datetime(),
    endTime: z.string().datetime(),
    timezone: z.string().min(1),
  }),
  speakerIds: z.array(z.string()).optional(),
  moderatorIds: z.array(z.string()).optional(),
  capacity: z.number().int().positive().optional(),
  streamConfig: z.object({
    recordingEnabled: z.boolean().default(false),
    chatEnabled: z.boolean().default(true),
  }).optional(),
  recurrenceRule: RecurrenceRuleSchema,
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Base step in ms for one unit of the given frequency
function baseStepMs(frequency: RecurrenceFrequency): number {
  const DAY = 24 * 60 * 60 * 1000;
  switch (frequency) {
    case 'DAILY':   return DAY;
    case 'WEEKLY':  return 7 * DAY;
    case 'MONTHLY': return 30 * DAY; // approximate — good enough for scheduling
  }
}

// Maps a 3-letter day code to the JS getUTCDay() value (0 = Sunday)
const DAY_CODE_TO_UTC: Record<DayOfWeek, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

// Returns true if the given ISO date string falls on one of the allowed days
function isAllowedDay(isoDate: string, byDay: DayOfWeek[]): boolean {
  const dow = new Date(isoDate).getUTCDay();
  return byDay.some((d) => DAY_CODE_TO_UTC[d] === dow);
}

// Shifts a TimeSlot forward by the given number of milliseconds
export function shiftTimeSlot(slot: TimeSlot, ms: number): TimeSlot {
  return {
    startTime: new Date(new Date(slot.startTime).getTime() + ms).toISOString(),
    endTime:   new Date(new Date(slot.endTime).getTime() + ms).toISOString(),
    timezone:  slot.timezone,
  };
}

// Builds all the time slots for a recurrence rule starting from the base slot.
// Respects interval, count, endDate, and byDay filters.
export function buildOccurrenceSlots(
  base: TimeSlot,
  rule: RecurrenceRule
): TimeSlot[] {
  const slots: TimeSlot[] = [];
  const interval  = rule.interval ?? 1;
  const step      = baseStepMs(rule.frequency) * interval;
  const hardStop  = rule.endDate ? new Date(rule.endDate).getTime() : Infinity;
  const maxCount  = rule.count ?? Infinity;

  let i = 0;          // candidate index (before byDay filtering)
  let generated = 0;  // accepted slots

  while (generated < maxCount) {
    const slot = shiftTimeSlot(base, i * step);
    i++;

    if (new Date(slot.startTime).getTime() > hardStop) break;

    // byDay filter: skip occurrences that don't fall on an allowed weekday
    if (rule.byDay && rule.byDay.length > 0) {
      if (!isAllowedDay(slot.startTime, rule.byDay)) continue;
    }

    slots.push(slot);
    generated++;

    // Safety valve — never loop forever if byDay filters everything out
    if (i > 1000) break;
  }

  return slots;
}

// ─── Core function ────────────────────────────────────────────────────────────

// Generates all recurring session instances for a given template.
// Instances that have scheduling conflicts are skipped and reported separately.
// All valid instances are written to DynamoDB and a RecurringSeriesCreated
// domain event is published so downstream services can react.
export async function generateRecurringSessions(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  input: z.infer<typeof RecurringSessionSchema>
): Promise<RecurrenceResult> {
  const now = new Date().toISOString();
  // A shared ID that ties all instances of this series together
  const seriesId = ulid();

  const slots = buildOccurrenceSlots(input.baseTimeSlot, input.recurrenceRule);

  const instances: Session[] = [];
  const conflictReport: RecurrenceResult['conflicts'] = [];
  let skipped = 0;

  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];

    // Skip this occurrence if it would cause a conflict
    const conflicts = await validateSessionSlot(
      docClient,
      input.speakerIds || [],
      input.trackId,
      slot
    );

    if (conflicts.length > 0) {
      skipped++;
      conflictReport.push({
        occurrence: i + 1,
        startTime: slot.startTime,
        reason: conflicts.map((c) => c.message).join('; '),
      });
      continue;
    }

    const sessionId = ulid();
    const session: Session = {
      sessionId,
      eventId: input.eventId,
      trackId: input.trackId,
      title: input.title,
      description: input.description,
      sessionType: input.sessionType,
      timeSlot: slot,
      speakers: input.speakerIds || [],
      moderators: input.moderatorIds || [],
      capacity: input.capacity,
      streamConfig: input.streamConfig || { recordingEnabled: false, chatEnabled: true },
      status: SessionStatus.DRAFT,
      createdAt: now,
      updatedAt: now,
    };

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `EVENT#${input.eventId}`,
          SK: `SESSION#${sessionId}`,
          GSI1PK: `SESSION#${sessionId}`,
          GSI1SK: 'METADATA',
          GSI2PK: input.trackId ? `TRACK#${input.trackId}` : `EVENT#${input.eventId}`,
          GSI2SK: `SESSION#${slot.startTime}#${sessionId}`,
          GSI3PK: `STATUS#${SessionStatus.DRAFT}`,
          GSI3SK: `EVENT#${input.eventId}#SESSION#${sessionId}`,
          entityType: 'SESSION',
          // Tag each instance with the series ID so they can be found / bulk-cancelled later
          seriesId,
          occurrenceIndex: i + 1,
          isRecurring: true,
          ...session,
        },
        // Guard against accidental double-writes if the Lambda retries
        ConditionExpression: 'attribute_not_exists(PK)',
      })
    );

    instances.push(session);
  }

  // Publish a single summary event for the whole series
  await publishDomainEvent(eventBridgeClient, 'RecurringSeriesCreated', {
    seriesId,
    eventId: input.eventId,
    title: input.title,
    frequency: input.recurrenceRule.frequency,
    generated: instances.length,
    skipped,
    instanceIds: instances.map((s) => s.sessionId),
    createdAt: now,
  });

  return {
    seriesId,
    generated: instances.length,
    skipped,
    instances,
    conflicts: conflictReport,
  };
}

// ─── Fetch all sessions that belong to a series ───────────────────────────────

// Returns every session instance that shares the given seriesId.
// Useful for bulk-cancel or bulk-reschedule of a recurring series.
export async function getSeriesInstances(
  docClient: DynamoDBDocumentClient,
  eventId: string,
  seriesId: string
): Promise<Session[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      FilterExpression: 'seriesId = :seriesId',
      ExpressionAttributeValues: {
        ':pk': `EVENT#${eventId}`,
        ':sk': 'SESSION#',
        ':seriesId': seriesId,
      },
    })
  );

  const sessions = (result.Items || []) as Session[];
  sessions.sort(
    (a, b) =>
      new Date(a.timeSlot.startTime).getTime() - new Date(b.timeSlot.startTime).getTime()
  );
  return sessions;
}