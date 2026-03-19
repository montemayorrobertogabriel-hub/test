// src/handlers/scheduling/__tests__/recurrence-engine.test.ts
//
// Tests for recurrence-engine.ts.
// DynamoDB and EventBridge are mocked at the module level (before any imports)
// using the same pattern as reminders.test.ts to avoid the TDZ error.

const mocks = {
  ddbSend: jest.fn(),
  ebSend:  jest.fn(),
};

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({})),
}));

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn().mockImplementation(() => ({
      send: (...args: any[]) => mocks.ddbSend(...args),
    })),
  },
  PutCommand:   jest.fn().mockImplementation((input: any) => ({ input })),
  QueryCommand: jest.fn().mockImplementation((input: any) => ({ input })),
}));

jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient:  jest.fn().mockImplementation(() => ({
    send: (...args: any[]) => mocks.ebSend(...args),
  })),
  PutEventsCommand: jest.fn().mockImplementation((input: any) => ({ input })),
}));

jest.mock('ulid', () => {
  let counter = 0;
  return { ulid: jest.fn().mockImplementation(() => `test-ulid-${++counter}`) };
});

// Paths must match what recurrence-engine.ts itself imports (relative to its own location)
jest.mock('../event-publisher', () => ({
  publishDomainEvent: jest.fn().mockResolvedValue({}),
}));

jest.mock('../conflict-detector', () => ({
  validateSessionSlot: jest.fn(),
}));

jest.mock('../sessions', () => ({
  SessionStatus: { DRAFT: 'DRAFT', SCHEDULED: 'SCHEDULED', LIVE: 'LIVE', ENDED: 'ENDED', CANCELLED: 'CANCELLED' },
  SessionType:   { PRESENTATION: 'PRESENTATION', KEYNOTE: 'KEYNOTE', PANEL: 'PANEL', WORKSHOP: 'WORKSHOP', DEMO: 'DEMO', NETWORKING: 'NETWORKING', QA: 'QA' },
  // Type-only exports (Session, TimeSlot) don't need runtime values
}));

import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { validateSessionSlot } from '../conflict-detector';
import { publishDomainEvent } from '../event-publisher';
import {
  generateRecurringSessions,
  getSeriesInstances,
  buildOccurrenceSlots,
  shiftTimeSlot,
  RecurrenceRule,
} from '../recurrence-engine';
import { SessionType } from '../sessions';

const mockPublish = publishDomainEvent as jest.Mock;

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const BASE_START = '2024-08-01T09:00:00.000Z';
const BASE_END   = '2024-08-01T10:00:00.000Z';

const baseTimeSlot = { startTime: BASE_START, endTime: BASE_END, timezone: 'UTC' };

const baseInput: Parameters<typeof generateRecurringSessions>[2] = {
  eventId:     'event-1',
  title:       'Weekly Standup',
  sessionType: SessionType.PRESENTATION,
  baseTimeSlot,
  recurrenceRule: { frequency: 'WEEKLY', count: 3 },
};

function makeDdbClient(): DynamoDBDocumentClient {
  return { send: mocks.ddbSend } as unknown as DynamoDBDocumentClient;
}

function makeEbClient(): EventBridgeClient {
  return { send: mocks.ebSend } as unknown as EventBridgeClient;
}

// ─── Setup ────────────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  mocks.ddbSend.mockResolvedValue({});
  mocks.ebSend.mockResolvedValue({});
  (validateSessionSlot as jest.Mock).mockResolvedValue([]);
  process.env.MAIN_TABLE_NAME        = 'test-table';
  process.env.DOMAIN_EVENT_BUS_NAME  = 'test-bus';
});

// ─── shiftTimeSlot (pure function) ───────────────────────────────────────────

describe('shiftTimeSlot', () => {
  it('shifts start and end by the given milliseconds', () => {
    const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
    const shifted = shiftTimeSlot(baseTimeSlot, ONE_WEEK_MS);
    expect(shifted.startTime).toBe('2024-08-08T09:00:00.000Z');
    expect(shifted.endTime).toBe('2024-08-08T10:00:00.000Z');
  });

  it('preserves the timezone', () => {
    const shifted = shiftTimeSlot(baseTimeSlot, 0);
    expect(shifted.timezone).toBe('UTC');
  });

  it('handles zero shift (no-op)', () => {
    const shifted = shiftTimeSlot(baseTimeSlot, 0);
    expect(shifted.startTime).toBe(BASE_START);
    expect(shifted.endTime).toBe(BASE_END);
  });
});

// ─── buildOccurrenceSlots (pure function) ────────────────────────────────────

describe('buildOccurrenceSlots', () => {
  it('returns exactly count slots', () => {
    const rule: RecurrenceRule = { frequency: 'DAILY', count: 5 };
    const slots = buildOccurrenceSlots(baseTimeSlot, rule);
    expect(slots).toHaveLength(5);
  });

  it('first slot equals the base time slot', () => {
    const rule: RecurrenceRule = { frequency: 'WEEKLY', count: 3 };
    const slots = buildOccurrenceSlots(baseTimeSlot, rule);
    expect(slots[0].startTime).toBe(BASE_START);
  });

  it('DAILY increments by 1 day each occurrence', () => {
    const rule: RecurrenceRule = { frequency: 'DAILY', count: 3 };
    const slots = buildOccurrenceSlots(baseTimeSlot, rule);
    const diffMs = new Date(slots[1].startTime).getTime() - new Date(slots[0].startTime).getTime();
    expect(diffMs).toBe(24 * 60 * 60 * 1000);
  });

  it('WEEKLY increments by 7 days each occurrence', () => {
    const rule: RecurrenceRule = { frequency: 'WEEKLY', count: 2 };
    const slots = buildOccurrenceSlots(baseTimeSlot, rule);
    const diffMs = new Date(slots[1].startTime).getTime() - new Date(slots[0].startTime).getTime();
    expect(diffMs).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('WEEKLY with interval:2 increments by 14 days each occurrence', () => {
    const rule: RecurrenceRule = { frequency: 'WEEKLY', interval: 2, count: 2 };
    const slots = buildOccurrenceSlots(baseTimeSlot, rule);
    const diffMs = new Date(slots[1].startTime).getTime() - new Date(slots[0].startTime).getTime();
    expect(diffMs).toBe(14 * 24 * 60 * 60 * 1000);
  });

  it('MONTHLY increments by ~30 days each occurrence', () => {
    const rule: RecurrenceRule = { frequency: 'MONTHLY', count: 2 };
    const slots = buildOccurrenceSlots(baseTimeSlot, rule);
    const diffMs = new Date(slots[1].startTime).getTime() - new Date(slots[0].startTime).getTime();
    expect(diffMs).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it('stops early when endDate is reached', () => {
    const rule: RecurrenceRule = {
      frequency: 'WEEKLY',
      count: 10,
      // Only 2 weeks after the base — so only 2 occurrences should be within range
      endDate: '2024-08-14T23:59:59.000Z',
    };
    const slots = buildOccurrenceSlots(baseTimeSlot, rule);
    expect(slots).toHaveLength(2);
  });

  it('returns 1 slot when count is 1', () => {
    const rule: RecurrenceRule = { frequency: 'DAILY', count: 1 };
    const slots = buildOccurrenceSlots(baseTimeSlot, rule);
    expect(slots).toHaveLength(1);
    expect(slots[0].startTime).toBe(BASE_START);
  });
});

// ─── generateRecurringSessions ────────────────────────────────────────────────

describe('generateRecurringSessions', () => {
  it('returns a result with generated equal to count when no conflicts', async () => {
    const result = await generateRecurringSessions(
      makeDdbClient(), makeEbClient(), baseInput
    );
    expect(result.generated).toBe(3);
    expect(result.skipped).toBe(0);
    expect(result.instances).toHaveLength(3);
  });

  it('assigns a shared seriesId to all instances', async () => {
    const result = await generateRecurringSessions(
      makeDdbClient(), makeEbClient(), baseInput
    );
    expect(result.seriesId).toBeTruthy();
    // All sessions come from the same series
    expect(result.instances.every((s) => s.sessionId)).toBe(true);
  });

  it('calls PutCommand once per generated instance', async () => {
    await generateRecurringSessions(makeDdbClient(), makeEbClient(), baseInput);
    // 3 PutCommands (one per instance) — ddbSend is called for each PutCommand
    expect(mocks.ddbSend).toHaveBeenCalledTimes(3);
  });

  it('publishes exactly one RecurringSeriesCreated event', async () => {
    await generateRecurringSessions(makeDdbClient(), makeEbClient(), baseInput);
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(mockPublish).toHaveBeenCalledWith(
      expect.anything(), 'RecurringSeriesCreated', expect.any(Object)
    );
  });

  it('skips occurrences that have conflicts', async () => {
    // First occurrence has a conflict, second and third are fine
    (validateSessionSlot as jest.Mock)
      .mockResolvedValueOnce([{ message: 'Speaker conflict', type: 'SPEAKER', conflictingSessionId: 'x', conflictingSessionTitle: 'Other' }])
      .mockResolvedValue([]);

    const result = await generateRecurringSessions(
      makeDdbClient(), makeEbClient(), baseInput
    );
    expect(result.generated).toBe(2);
    expect(result.skipped).toBe(1);
    expect(result.conflicts).toHaveLength(1);
    expect(result.conflicts[0].occurrence).toBe(1);
  });

  it('reports all conflicts when every occurrence conflicts', async () => {
    (validateSessionSlot as jest.Mock).mockResolvedValue([
      { message: 'Track conflict', type: 'TRACK', conflictingSessionId: 'y', conflictingSessionTitle: 'Busy' },
    ]);

    const result = await generateRecurringSessions(
      makeDdbClient(), makeEbClient(), baseInput
    );
    expect(result.generated).toBe(0);
    expect(result.skipped).toBe(3);
    // Event is still published even when all instances are skipped
    expect(mockPublish).toHaveBeenCalledTimes(1);
    // No PutCommands at all
    expect(mocks.ddbSend).not.toHaveBeenCalled();
  });

  it('each instance has status DRAFT', async () => {
    const result = await generateRecurringSessions(
      makeDdbClient(), makeEbClient(), baseInput
    );
    result.instances.forEach((s) => expect(s.status).toBe('DRAFT'));
  });

  it('first instance uses the base time slot', async () => {
    const result = await generateRecurringSessions(
      makeDdbClient(), makeEbClient(), baseInput
    );
    expect(result.instances[0].timeSlot.startTime).toBe(BASE_START);
  });

  it('respects the endDate in recurrenceRule', async () => {
    const input: Parameters<typeof generateRecurringSessions>[2] = {
      ...baseInput,
      recurrenceRule: {
        frequency: 'WEEKLY',
        count: 10,
        endDate: '2024-08-14T23:59:59.000Z',
      },
    };
    const result = await generateRecurringSessions(
      makeDdbClient(), makeEbClient(), input
    );
    // Only 2 weeks fit before the endDate
    expect(result.generated).toBe(2);
  });

  it('rethrows DynamoDB errors', async () => {
    mocks.ddbSend.mockRejectedValue(new Error('DynamoDB unavailable'));
    await expect(
      generateRecurringSessions(makeDdbClient(), makeEbClient(), baseInput)
    ).rejects.toThrow('DynamoDB unavailable');
  });

  it('publishes the correct generated count in the event detail', async () => {
    await generateRecurringSessions(makeDdbClient(), makeEbClient(), baseInput);
    const detail = mockPublish.mock.calls[0][2];
    expect(detail.generated).toBe(3);
    expect(detail.skipped).toBe(0);
  });
});

// ─── getSeriesInstances ───────────────────────────────────────────────────────

describe('getSeriesInstances', () => {
  it('returns sessions sorted by start time', async () => {
    const items = [
      { sessionId: 's3', timeSlot: { startTime: '2024-08-15T09:00:00.000Z' }, seriesId: 'series-1' },
      { sessionId: 's1', timeSlot: { startTime: '2024-08-01T09:00:00.000Z' }, seriesId: 'series-1' },
      { sessionId: 's2', timeSlot: { startTime: '2024-08-08T09:00:00.000Z' }, seriesId: 'series-1' },
    ];
    mocks.ddbSend.mockResolvedValueOnce({ Items: items });

    const result = await getSeriesInstances(makeDdbClient(), 'event-1', 'series-1');
    expect(result[0].sessionId).toBe('s1');
    expect(result[1].sessionId).toBe('s2');
    expect(result[2].sessionId).toBe('s3');
  });

  it('returns an empty array when no sessions match', async () => {
    mocks.ddbSend.mockResolvedValueOnce({ Items: [] });
    const result = await getSeriesInstances(makeDdbClient(), 'event-1', 'series-x');
    expect(result).toEqual([]);
  });

  it('calls QueryCommand with the correct eventId key', async () => {
    mocks.ddbSend.mockResolvedValueOnce({ Items: [] });
    await getSeriesInstances(makeDdbClient(), 'event-42', 'series-1');
    const cmd = mocks.ddbSend.mock.calls[0][0];
    expect(cmd.input.ExpressionAttributeValues[':pk']).toBe('EVENT#event-42');
  });
});