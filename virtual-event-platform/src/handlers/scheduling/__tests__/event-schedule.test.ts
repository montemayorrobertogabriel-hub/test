// src/handlers/scheduling/__tests__/event-schedule.test.ts

import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import {
  getOrCreateEventSchedule,
  addBreak,
  removeBreak,
  addMilestone,
  removeMilestone,
  getSessionsForDay,
  getSessionsByTrack,
  checkConflicts,
} from '../event-schedule';
import { SessionStatus, SessionType } from '../sessions';

// ─── Mock helpers ─────────────────────────────────────────────────────────────

function makeDdbClient(sendImpl: jest.Mock): DynamoDBDocumentClient {
  return { send: sendImpl } as unknown as DynamoDBDocumentClient;
}

function makeEbClient(): EventBridgeClient {
  return { send: jest.fn().mockResolvedValue({}) } as unknown as EventBridgeClient;
}

beforeEach(() => {
  process.env.MAIN_TABLE_NAME        = 'test-table';
  process.env.DOMAIN_EVENT_BUS_NAME  = 'test-bus';
});

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const validTimeSlot = {
  startTime: '2024-07-17T10:00:00.000Z',
  endTime:   '2024-07-17T11:00:00.000Z',
  timezone:  'UTC',
};

const makeSession = (id: string, overrides: any = {}) => ({
  sessionId:    id,
  eventId:      'event-1',
  title:        `Session ${id}`,
  sessionType:  SessionType.PRESENTATION,
  status:       SessionStatus.SCHEDULED,
  timeSlot:     validTimeSlot,
  speakers:     [],
  moderators:   [],
  trackId:      undefined,
  streamConfig: { recordingEnabled: false, chatEnabled: true },
  createdAt:    '2024-01-01T00:00:00Z',
  updatedAt:    '2024-01-01T00:00:00Z',
  ...overrides,
});

const emptySchedule = {
  eventId:    'event-1',
  breaks:     [],
  milestones: [],
  createdAt:  '2024-01-01T00:00:00Z',
  updatedAt:  '2024-01-01T00:00:00Z',
};

// ─── getOrCreateEventSchedule ─────────────────────────────────────────────────

describe('getOrCreateEventSchedule', () => {
  it('returns an existing schedule when found in DynamoDB', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Item: emptySchedule });
    const result = await getOrCreateEventSchedule(makeDdbClient(send), 'event-1');
    expect(result.eventId).toBe('event-1');
    expect(result.breaks).toEqual([]);
  });

  it('creates and returns a new schedule when none exists', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: undefined }) // GetCommand
      .mockResolvedValueOnce({});                  // PutCommand
    const result = await getOrCreateEventSchedule(makeDdbClient(send), 'event-1');
    expect(result.breaks).toEqual([]);
    expect(result.milestones).toEqual([]);
  });

  it('calls GetCommand with correct PK/SK', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Item: emptySchedule });
    await getOrCreateEventSchedule(makeDdbClient(send), 'event-42');
    const cmd = send.mock.calls[0][0];
    expect(cmd.input.Key).toEqual({ PK: 'EVENT#event-42', SK: 'SCHEDULE' });
  });

  it('only calls PutCommand when schedule does not exist', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: emptySchedule }); // already exists
    await getOrCreateEventSchedule(makeDdbClient(send), 'event-1');
    expect(send).toHaveBeenCalledTimes(1); // only GetCommand, no Put
  });
});

// ─── addBreak ─────────────────────────────────────────────────────────────────

describe('addBreak', () => {
  it('returns a Break with the provided title and a generated breakId', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: emptySchedule })
      .mockResolvedValueOnce({});
    const result = await addBreak(
      makeDdbClient(send), makeEbClient(), 'event-1',
      { title: 'Lunch break', timeSlot: validTimeSlot }
    );
    expect(result.title).toBe('Lunch break');
    expect(result.breakId).toBeTruthy();
    expect(result.timeSlot).toEqual(validTimeSlot);
  });

  it('publishes a BreakAdded domain event', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: emptySchedule })
      .mockResolvedValueOnce({});
    const eb = makeEbClient();
    await addBreak(makeDdbClient(send), eb, 'event-1', { title: 'Coffee', timeSlot: validTimeSlot });
    const cmd = (eb.send as jest.Mock).mock.calls[0][0];
    expect(cmd.input.Entries[0].DetailType).toBe('BreakAdded');
  });

  it('calls UpdateCommand with list_append', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: emptySchedule })
      .mockResolvedValueOnce({});
    await addBreak(makeDdbClient(send), makeEbClient(), 'event-1', { title: 'Lunch', timeSlot: validTimeSlot });
    const updateCmd = send.mock.calls[1][0];
    expect(updateCmd.input.UpdateExpression).toContain('list_append');
  });

  it('throws when endTime is before startTime', async () => {
    const send = jest.fn().mockResolvedValue({});
    await expect(
      addBreak(makeDdbClient(send), makeEbClient(), 'event-1', {
        title: 'Bad',
        timeSlot: {
          startTime: '2024-07-17T11:00:00.000Z',
          endTime:   '2024-07-17T10:00:00.000Z',
          timezone:  'UTC',
        },
      })
    ).rejects.toThrow('endTime must be after startTime');
  });

  it('includes optional description when provided', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: emptySchedule })
      .mockResolvedValueOnce({});
    const result = await addBreak(
      makeDdbClient(send), makeEbClient(), 'event-1',
      { title: 'Lunch', description: 'Catered lunch on level 2', timeSlot: validTimeSlot }
    );
    expect(result.description).toBe('Catered lunch on level 2');
  });
});

// ─── removeBreak ──────────────────────────────────────────────────────────────

describe('removeBreak', () => {
  it('publishes a BreakRemoved event when break is found', async () => {
    const schedule = {
      ...emptySchedule,
      breaks: [{ breakId: 'brk-1', title: 'Lunch', timeSlot: validTimeSlot }],
    };
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: schedule })
      .mockResolvedValueOnce({});
    const eb = makeEbClient();
    await removeBreak(makeDdbClient(send), eb, 'event-1', 'brk-1');
    const cmd = (eb.send as jest.Mock).mock.calls[0][0];
    expect(cmd.input.Entries[0].DetailType).toBe('BreakRemoved');
  });

  it('throws when the breakId does not exist', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Item: emptySchedule });
    await expect(
      removeBreak(makeDdbClient(send), makeEbClient(), 'event-1', 'no-such-break')
    ).rejects.toThrow('Break not found');
  });

  it('calls UpdateCommand with the filtered breaks array', async () => {
    const schedule = {
      ...emptySchedule,
      breaks: [
        { breakId: 'brk-1', title: 'Lunch', timeSlot: validTimeSlot },
        { breakId: 'brk-2', title: 'Coffee', timeSlot: validTimeSlot },
      ],
    };
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: schedule })
      .mockResolvedValueOnce({});
    await removeBreak(makeDdbClient(send), makeEbClient(), 'event-1', 'brk-1');
    const updateCmd = send.mock.calls[1][0];
    const remaining = updateCmd.input.ExpressionAttributeValues[':breaks'];
    expect(remaining).toHaveLength(1);
    expect(remaining[0].breakId).toBe('brk-2');
  });
});

// ─── addMilestone ─────────────────────────────────────────────────────────────

describe('addMilestone', () => {
  it('returns a Milestone with generated milestoneId', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: emptySchedule })
      .mockResolvedValueOnce({});
    const result = await addMilestone(
      makeDdbClient(send), makeEbClient(), 'event-1',
      { title: 'Keynote starts', time: '2024-07-17T10:00:00.000Z' }
    );
    expect(result.title).toBe('Keynote starts');
    expect(result.milestoneId).toBeTruthy();
  });

  it('publishes a MilestoneAdded domain event', async () => {
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: emptySchedule })
      .mockResolvedValueOnce({});
    const eb = makeEbClient();
    await addMilestone(makeDdbClient(send), eb, 'event-1', { title: 'Doors open', time: '2024-07-17T09:00:00.000Z' });
    const cmd = (eb.send as jest.Mock).mock.calls[0][0];
    expect(cmd.input.Entries[0].DetailType).toBe('MilestoneAdded');
  });
});

// ─── removeMilestone ──────────────────────────────────────────────────────────

describe('removeMilestone', () => {
  it('throws when the milestoneId does not exist', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Item: emptySchedule });
    await expect(
      removeMilestone(makeDdbClient(send), makeEbClient(), 'event-1', 'no-such-id')
    ).rejects.toThrow('Milestone not found');
  });

  it('publishes a MilestoneRemoved event on success', async () => {
    const schedule = {
      ...emptySchedule,
      milestones: [{ milestoneId: 'ms-1', title: 'Opening', time: '2024-07-17T09:00:00.000Z' }],
    };
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: schedule })
      .mockResolvedValueOnce({});
    const eb = makeEbClient();
    await removeMilestone(makeDdbClient(send), eb, 'event-1', 'ms-1');
    const cmd = (eb.send as jest.Mock).mock.calls[0][0];
    expect(cmd.input.Entries[0].DetailType).toBe('MilestoneRemoved');
  });
});

// ─── getSessionsForDay ────────────────────────────────────────────────────────

describe('getSessionsForDay', () => {
  it('returns only sessions matching the given date in UTC', async () => {
    const s1 = makeSession('s1', { timeSlot: { startTime: '2024-07-17T10:00:00.000Z', endTime: '2024-07-17T11:00:00.000Z', timezone: 'UTC' } });
    const s2 = makeSession('s2', { timeSlot: { startTime: '2024-07-18T10:00:00.000Z', endTime: '2024-07-18T11:00:00.000Z', timezone: 'UTC' } });
    const send = jest.fn().mockResolvedValueOnce({ Items: [s1, s2] });
    const result = await getSessionsForDay(makeDdbClient(send), 'event-1', '2024-07-17', 'UTC');
    expect(result).toHaveLength(1);
    expect(result[0].sessionId).toBe('s1');
  });

  it('returns empty array when no sessions match the date', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Items: [] });
    const result = await getSessionsForDay(makeDdbClient(send), 'event-1', '2024-07-17');
    expect(result).toEqual([]);
  });

  it('rolls over midnight correctly for non-UTC timezones', async () => {
    // 23:00 UTC on the 17th = 07:00 on the 18th in Asia/Manila (+8)
    const s1 = makeSession('s1', {
      timeSlot: { startTime: '2024-07-17T23:00:00.000Z', endTime: '2024-07-18T00:00:00.000Z', timezone: 'UTC' },
    });
    const send = jest.fn().mockResolvedValueOnce({ Items: [s1] });
    const result = await getSessionsForDay(makeDdbClient(send), 'event-1', '2024-07-18', 'Asia/Manila');
    expect(result).toHaveLength(1);
  });
});

// ─── getSessionsByTrack ───────────────────────────────────────────────────────

describe('getSessionsByTrack', () => {
  it('returns sessions sorted by start time', async () => {
    const sessions = [
      makeSession('s2', { timeSlot: { startTime: '2024-07-17T14:00:00.000Z', endTime: '2024-07-17T15:00:00.000Z', timezone: 'UTC' } }),
      makeSession('s1', { timeSlot: { startTime: '2024-07-17T10:00:00.000Z', endTime: '2024-07-17T11:00:00.000Z', timezone: 'UTC' } }),
    ];
    const send = jest.fn().mockResolvedValueOnce({ Items: sessions });
    const result = await getSessionsByTrack(makeDdbClient(send), 'event-1', 'track-1');
    expect(result[0].sessionId).toBe('s1');
    expect(result[1].sessionId).toBe('s2');
  });

  it('queries GSI2 with TRACK# prefix', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Items: [] });
    await getSessionsByTrack(makeDdbClient(send), 'event-1', 'track-99');
    const cmd = send.mock.calls[0][0];
    expect(cmd.input.ExpressionAttributeValues[':pk']).toBe('TRACK#track-99');
  });

  it('returns empty array when track has no sessions', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Items: [] });
    const result = await getSessionsByTrack(makeDdbClient(send), 'event-1', 'empty-track');
    expect(result).toEqual([]);
  });
});

// ─── checkConflicts ───────────────────────────────────────────────────────────

describe('checkConflicts', () => {
  it('returns empty array when there are no sessions', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Items: [] });
    const result = await checkConflicts(makeDdbClient(send), 'event-1');
    expect(result).toEqual([]);
  });

  it('returns empty array when sessions do not overlap in time', async () => {
    const s1 = makeSession('s1', { timeSlot: { startTime: '2024-07-17T09:00:00.000Z', endTime: '2024-07-17T10:00:00.000Z', timezone: 'UTC' } });
    const s2 = makeSession('s2', { timeSlot: { startTime: '2024-07-17T11:00:00.000Z', endTime: '2024-07-17T12:00:00.000Z', timezone: 'UTC' } });
    const send = jest.fn().mockResolvedValueOnce({ Items: [s1, s2] });
    const result = await checkConflicts(makeDdbClient(send), 'event-1');
    expect(result).toEqual([]);
  });

  it('detects a SPEAKER conflict for overlapping sessions sharing a speaker', async () => {
    const slot = { startTime: '2024-07-17T10:00:00.000Z', endTime: '2024-07-17T11:00:00.000Z', timezone: 'UTC' };
    const s1 = makeSession('s1', { speakers: ['spk-1'], timeSlot: slot, trackId: 'track-1' });
    const s2 = makeSession('s2', { speakers: ['spk-1'], timeSlot: slot, trackId: 'track-2' });
    const send = jest.fn().mockResolvedValueOnce({ Items: [s1, s2] });
    const result = await checkConflicts(makeDdbClient(send), 'event-1');
    expect(result.some((c) => c.type === 'SPEAKER')).toBe(true);
    expect(result[0].message).toContain('spk-1');
  });

  it('detects a TRACK conflict for overlapping sessions in the same track', async () => {
    const slot = { startTime: '2024-07-17T10:00:00.000Z', endTime: '2024-07-17T11:00:00.000Z', timezone: 'UTC' };
    const s1 = makeSession('s1', { trackId: 'track-1', timeSlot: slot });
    const s2 = makeSession('s2', { trackId: 'track-1', timeSlot: slot });
    const send = jest.fn().mockResolvedValueOnce({ Items: [s1, s2] });
    const result = await checkConflicts(makeDdbClient(send), 'event-1');
    expect(result.some((c) => c.type === 'TRACK')).toBe(true);
  });

  it('ignores CANCELLED sessions when checking conflicts', async () => {
    const slot = { startTime: '2024-07-17T10:00:00.000Z', endTime: '2024-07-17T11:00:00.000Z', timezone: 'UTC' };
    const s1 = makeSession('s1', { speakers: ['spk-1'], timeSlot: slot });
    const s2 = makeSession('s2', { speakers: ['spk-1'], timeSlot: slot, status: SessionStatus.CANCELLED });
    const send = jest.fn().mockResolvedValueOnce({ Items: [s1, s2] });
    const result = await checkConflicts(makeDdbClient(send), 'event-1');
    expect(result).toHaveLength(0);
  });

  it('reports both SPEAKER and TRACK conflict for the same pair when applicable', async () => {
    const slot = { startTime: '2024-07-17T10:00:00.000Z', endTime: '2024-07-17T11:00:00.000Z', timezone: 'UTC' };
    const s1 = makeSession('s1', { speakers: ['spk-1'], trackId: 'track-1', timeSlot: slot });
    const s2 = makeSession('s2', { speakers: ['spk-1'], trackId: 'track-1', timeSlot: slot });
    const send = jest.fn().mockResolvedValueOnce({ Items: [s1, s2] });
    const result = await checkConflicts(makeDdbClient(send), 'event-1');
    expect(result.length).toBeGreaterThanOrEqual(2);
    expect(result.some((c) => c.type === 'SPEAKER')).toBe(true);
    expect(result.some((c) => c.type === 'TRACK')).toBe(true);
  });
});