// src/handlers/scheduling/__tests__/schedule-builder.test.ts

import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import {
  buildScheduleGrid,
  moveSession,
  bulkSchedule,
  proposeSchedule,
} from '../schedule-builder';
import { buildDayGrid, toTimezone } from '../timezone-converter';
import { SessionStatus, SessionType } from '../sessions';

// ─── Mock helpers ─────────────────────────────────────────────────────────────

function makeDdbClient(sendImpl: jest.Mock): DynamoDBDocumentClient {
  return { send: sendImpl } as unknown as DynamoDBDocumentClient;
}

function makeEbClient(): EventBridgeClient {
  return { send: jest.fn().mockResolvedValue({}) } as unknown as EventBridgeClient;
}

beforeEach(() => {
  process.env.MAIN_TABLE_NAME       = 'test-table';
  process.env.DOMAIN_EVENT_BUS_NAME = 'test-bus';
});

// ─── Dynamic date helpers ─────────────────────────────────────────────────────
// Anchor to "today" so tests never rely on a specific calendar date.

const BASE_MS = (() => {
  const d = new Date();
  d.setUTCHours(10, 0, 0, 0);
  return d.getTime();
})();

/** ISO string offset by whole or fractional hours from BASE_MS. */
function iso(offsetHours: number): string {
  return new Date(BASE_MS + offsetHours * 3_600_000).toISOString();
}

/** 'YYYY-MM-DD' of today in UTC. */
function todayUTC(): string {
  return new Date(BASE_MS).toISOString().slice(0, 10);
}

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeSession(overrides: any = {}) {
  return {
    sessionId:    's1',
    eventId:      'event-1',
    trackId:      'track-1',
    title:        'Test Session',
    sessionType:  SessionType.PRESENTATION,
    status:       SessionStatus.SCHEDULED,
    speakers:     [],
    moderators:   [],
    timeSlot:     {
      startTime: iso(0),   // today 10:00 UTC
      endTime:   iso(1),   // today 11:00 UTC
      timezone:  'UTC',
    },
    streamConfig: { recordingEnabled: false, chatEnabled: true },
    createdAt:    '2000-01-01T00:00:00Z',
    updatedAt:    '2000-01-01T00:00:00Z',
    ...overrides,
  };
}

function makeTrack(overrides: any = {}) {
  return {
    trackId:   'track-1',
    eventId:   'event-1',
    name:      'Main Stage',
    color:     '#FF0000',
    sessions:  [],
    createdAt: '2000-01-01T00:00:00Z',
    updatedAt: '2000-01-01T00:00:00Z',
    ...overrides,
  };
}

// ─── buildScheduleGrid ────────────────────────────────────────────────────────

describe('buildScheduleGrid', () => {
  const gridOptions = { date: todayUTC(), timezone: 'UTC', startHour: 8, endHour: 10, slotMinutes: 30 };

  it('returns the correct date and timezone', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await buildScheduleGrid(makeDdbClient(send), 'event-1', [makeTrack()], gridOptions);
    expect(result.date).toBe(todayUTC());
    expect(result.timezone).toBe('UTC');
  });

  it('creates one TrackColumn per track', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const tracks = [makeTrack(), makeTrack({ trackId: 'track-2', name: 'Workshop' })];
    const result = await buildScheduleGrid(makeDdbClient(send), 'event-1', tracks, gridOptions);
    expect(result.tracks).toHaveLength(2);
  });

  it('creates 4 cells per track for 08:00–10:00 with 30-min slots', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await buildScheduleGrid(makeDdbClient(send), 'event-1', [makeTrack()], gridOptions);
    expect(result.tracks[0].cells).toHaveLength(4);
  });

  it('leaves all cells null when there are no sessions', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await buildScheduleGrid(makeDdbClient(send), 'event-1', [makeTrack()], gridOptions);
    expect(result.tracks[0].cells.every(c => c.session === null)).toBe(true);
  });

  it('places a session in the correct cell when startTime falls in the slot', async () => {
    // Get the actual first grid slot time so sessionFallsInSlot will match
    const gridSlots = buildDayGrid(todayUTC(), 'UTC', 8, 10, 30);
    const firstSlotStart = gridSlots[0].startTime; // actual UTC stored value

    const session = makeSession({
      trackId:  'track-1',
      status:   SessionStatus.SCHEDULED,
      timeSlot: {
        startTime: firstSlotStart, // guaranteed to fall in slot[0]
        endTime:   gridSlots[0].endTime,
        timezone:  'UTC',
      },
    });

    const send = jest.fn().mockResolvedValue({ Items: [session] });
    const result = await buildScheduleGrid(makeDdbClient(send), 'event-1', [makeTrack()], gridOptions);
    expect(result.tracks[0].cells[0].session?.sessionId).toBe('s1');
  });

  it('excludes cancelled sessions from the grid', async () => {
    const gridSlots = buildDayGrid(todayUTC(), 'UTC', 8, 10, 30);
    const cancelled = makeSession({
      status:   SessionStatus.CANCELLED,
      trackId:  'track-1',
      timeSlot: { startTime: gridSlots[0].startTime, endTime: gridSlots[0].endTime, timezone: 'UTC' },
    });
    const send = jest.fn().mockResolvedValue({ Items: [cancelled] });
    const result = await buildScheduleGrid(makeDdbClient(send), 'event-1', [makeTrack()], gridOptions);
    expect(result.tracks[0].cells.every(c => c.session === null)).toBe(true);
  });

  it('throws on an invalid timezone', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await expect(
      buildScheduleGrid(makeDdbClient(send), 'event-1', [], {
        date: todayUTC(), timezone: 'BadZone/Invalid', startHour: 8, endHour: 10, slotMinutes: 30,
      })
    ).rejects.toThrow('Invalid timezone');
  });
});

// ─── moveSession ──────────────────────────────────────────────────────────────

describe('moveSession', () => {
  it('returns success: false when the session does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await moveSession(
      makeDdbClient(send), makeEbClient(), 's1',
      { newStartTime: iso(2) },  // today 12:00 UTC
    );
    expect(result.success).toBe(false);
    expect(result.message).toBe('Session not found');
  });

  it('returns success: false with conflicts when a speaker conflict is detected', async () => {
    const newStart = iso(2);  // today 12:00 UTC
    const newEnd   = iso(3);  // today 13:00 UTC

    const session = makeSession({ speakers: ['speaker-1'], trackId: undefined });

    // The conflicting session overlaps the new time slot
    const conflictingSession = makeSession({
      sessionId: 's2',
      speakers:  ['speaker-1'],
      trackId:   undefined,
      timeSlot:  { startTime: newStart, endTime: newEnd, timezone: 'UTC' },
    });

    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })            // fetchSessionById
      .mockResolvedValue({ Items: [conflictingSession] });    // checkSpeakerConflict GSI2 query

    const result = await moveSession(
      makeDdbClient(send), makeEbClient(), 's1',
      { newStartTime: newStart, newEndTime: newEnd },
    );
    expect(result.success).toBe(false);
    expect(result.conflicts.length).toBeGreaterThan(0);
  });

  it('returns success: true when no conflicts exist', async () => {
    const session = makeSession({ speakers: [], trackId: undefined });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })  // fetchSessionById
      .mockResolvedValueOnce({ Items: [session] })  // updateSession → getSession
      .mockResolvedValue({});                        // UpdateCommand + EB
    const result = await moveSession(
      makeDdbClient(send), makeEbClient(), 's1',
      { newStartTime: iso(2), newEndTime: iso(3) },  // today 12:00–13:00 UTC
    );
    expect(result.success).toBe(true);
  });

  it('preserves the original duration when newEndTime is omitted', async () => {
    // Original: iso(0)–iso(1) = 10:00–11:00 (60 min). Move to iso(2)=12:00. Expected end: iso(3)=13:00.
    const session = makeSession({ speakers: [], trackId: undefined });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValue({});
    const result = await moveSession(
      makeDdbClient(send), makeEbClient(), 's1',
      { newStartTime: iso(2) },  // today 12:00 UTC
    );
    expect(result.success).toBe(true);
    expect(result.session?.timeSlot.endTime).toBe(iso(3));  // today 13:00 UTC
  });

  it('returns success: false when newEndTime is before newStartTime', async () => {
    const session = makeSession({ speakers: [], trackId: undefined });
    const send = jest.fn().mockResolvedValueOnce({ Items: [session] });
    const result = await moveSession(
      makeDdbClient(send), makeEbClient(), 's1',
      { newStartTime: iso(2), newEndTime: iso(1) },  // end before start
    );
    expect(result.success).toBe(false);
  });
});

// ─── bulkSchedule ─────────────────────────────────────────────────────────────

describe('bulkSchedule', () => {
  it('returns successCount 1 and failureCount 0 for a single successful move', async () => {
    const session = makeSession({ speakers: [], trackId: undefined });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValue({});
    const result = await bulkSchedule(makeDdbClient(send), makeEbClient(), {
      assignments: [{ sessionId: 's1', newStartTime: iso(2), newEndTime: iso(3) }],
    });
    expect(result.successCount).toBe(1);
    expect(result.failureCount).toBe(0);
  });

  it('returns failureCount 1 when the session is not found', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await bulkSchedule(makeDdbClient(send), makeEbClient(), {
      assignments: [{ sessionId: 'missing', newStartTime: iso(2), newEndTime: iso(3) }],
    });
    expect(result.failureCount).toBe(1);
    expect(result.successCount).toBe(0);
  });

  it('continues processing after a failure and counts both', async () => {
    const session = makeSession({ speakers: [], trackId: undefined });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [] })          // missing session → fail
      .mockResolvedValueOnce({ Items: [session] })   // fetchSessionById
      .mockResolvedValueOnce({ Items: [session] })   // updateSession → getSession
      .mockResolvedValue({});
    const result = await bulkSchedule(makeDdbClient(send), makeEbClient(), {
      assignments: [
        { sessionId: 'missing', newStartTime: iso(2), newEndTime: iso(3) },
        { sessionId: 's1',      newStartTime: iso(4), newEndTime: iso(5) },
      ],
    });
    expect(result.results).toHaveLength(2);
    expect(result.failureCount).toBe(1);
    expect(result.successCount).toBe(1);
  });

  it('returns a result entry for each assignment', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await bulkSchedule(makeDdbClient(send), makeEbClient(), {
      assignments: [
        { sessionId: 'a', newStartTime: iso(0), newEndTime: iso(1) },
        { sessionId: 'b', newStartTime: iso(2), newEndTime: iso(3) },
      ],
    });
    expect(result.results).toHaveLength(2);
  });
});

// ─── proposeSchedule ──────────────────────────────────────────────────────────

describe('proposeSchedule', () => {
  it('returns empty proposals when there are no unscheduled sessions', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await proposeSchedule(
      makeDdbClient(send), 'event-1', [], [makeTrack()],
      { date: todayUTC(), timezone: 'UTC', startHour: 8, endHour: 10 },
    );
    expect(result.proposals).toHaveLength(0);
    expect(result.unplaceable).toHaveLength(0);
  });

  it('adds session to unplaceable when it cannot be found', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [] })  // listSessions
      .mockResolvedValue({ Items: [] });      // fetchSessionById → not found
    const result = await proposeSchedule(
      makeDdbClient(send), 'event-1', ['missing'], [makeTrack()],
      { date: todayUTC(), timezone: 'UTC', startHour: 8, endHour: 10 },
    );
    expect(result.unplaceable).toContain('missing');
  });

  it('proposes a placement for a session with no conflicts', async () => {
    const session = makeSession({ trackId: undefined });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [] })         // listSessions (no existing)
      .mockResolvedValueOnce({ Items: [session] })  // fetchSessionById
      .mockResolvedValue({ Items: [] });             // validateSessionSlot → no conflicts
    const result = await proposeSchedule(
      makeDdbClient(send), 'event-1', ['s1'], [makeTrack()],
      { date: todayUTC(), timezone: 'UTC', startHour: 8, endHour: 10 },
    );
    expect(result.proposals.length).toBeGreaterThan(0);
    expect(result.proposals[0].sessionId).toBe('s1');
  });

  it('does not write to DynamoDB — read-only proposal', async () => {
    const session = makeSession({ trackId: undefined });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValue({ Items: [] });
    await proposeSchedule(
      makeDdbClient(send), 'event-1', ['s1'], [makeTrack()],
      { date: todayUTC(), timezone: 'UTC', startHour: 8, endHour: 10 },
    );
    const writeCalls = send.mock.calls.filter(c =>
      c[0]?.input?.UpdateExpression !== undefined || c[0]?.input?.Item !== undefined
    );
    expect(writeCalls).toHaveLength(0);
  });
});