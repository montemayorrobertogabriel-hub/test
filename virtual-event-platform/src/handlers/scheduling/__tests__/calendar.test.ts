
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { exportIcal } from '../calendar';
import { startSession, endSession, SessionStatus, SessionType } from '../sessions';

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

const makeSession = (id: string, overrides: any = {}) => ({
  sessionId:    id,
  eventId:      'event-1',
  title:        `Session ${id}`,
  description:  `Description for ${id}`,
  sessionType:  SessionType.PRESENTATION,
  status:       SessionStatus.SCHEDULED,
  timeSlot:     { startTime: '2024-07-17T10:00:00.000Z', endTime: '2024-07-17T11:00:00.000Z', timezone: 'UTC' },
  speakers:     [],
  moderators:   [],
  streamConfig: { recordingEnabled: false, chatEnabled: true },
  createdAt:    '2024-01-01T00:00:00Z',
  updatedAt:    '2024-01-01T00:00:00Z',
  ...overrides,
});

// ─── exportIcal ───────────────────────────────────────────────────────────────

describe('exportIcal', () => {
  it('returns a string beginning with BEGIN:VCALENDAR', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const ics = await exportIcal(makeDdbClient(send), 'event-1');
    expect(ics.startsWith('BEGIN:VCALENDAR')).toBe(true);
  });

  it('ends with END:VCALENDAR followed by CRLF', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const ics = await exportIcal(makeDdbClient(send), 'event-1');
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
  });

  it('uses CRLF line endings throughout', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [makeSession('s1')] });
    const ics = await exportIcal(makeDdbClient(send), 'event-1');
    // Every line boundary should be \r\n
    const lines = ics.split('\r\n');
    expect(lines.length).toBeGreaterThan(5);
    // No bare \n without preceding \r
    expect(ics).not.toMatch(/(?<!\r)\n/);
  });

  it('includes one VEVENT per non-cancelled session', async () => {
    const sessions = [
      makeSession('s1'),
      makeSession('s2'),
      makeSession('s3', { status: SessionStatus.CANCELLED }),
    ];
    const send = jest.fn().mockResolvedValue({ Items: sessions });
    const ics = await exportIcal(makeDdbClient(send), 'event-1');
    const eventCount = (ics.match(/BEGIN:VEVENT/g) || []).length;
    expect(eventCount).toBe(2);
  });

  it('includes the session title as SUMMARY', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [makeSession('s1', { title: 'My Great Talk' })] });
    const ics = await exportIcal(makeDdbClient(send), 'event-1');
    expect(ics).toContain('SUMMARY:My Great Talk');
  });

  it('formats DTSTART and DTEND in iCal UTC format', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [makeSession('s1')] });
    const ics = await exportIcal(makeDdbClient(send), 'event-1');
    expect(ics).toContain('DTSTART:20240717T100000Z');
    expect(ics).toContain('DTEND:20240717T110000Z');
  });

  it('uses the calendarName option in X-WR-CALNAME', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const ics = await exportIcal(makeDdbClient(send), 'event-1', { calendarName: 'My Conference' });
    expect(ics).toContain('X-WR-CALNAME:My Conference');
  });

  it('filters to specified sessionIds when provided', async () => {
    const sessions = [makeSession('s1'), makeSession('s2'), makeSession('s3')];
    const send = jest.fn().mockResolvedValue({ Items: sessions });
    const ics = await exportIcal(makeDdbClient(send), 'event-1', { sessionIds: ['s1', 's3'] });
    const eventCount = (ics.match(/BEGIN:VEVENT/g) || []).length;
    expect(eventCount).toBe(2);
    expect(ics).not.toContain('s2@vem.scheduling');
  });

  it('escapes commas and semicolons in SUMMARY', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeSession('s1', { title: 'Track A, Room 1; Overview' })],
    });
    const ics = await exportIcal(makeDdbClient(send), 'event-1');
    expect(ics).toContain('SUMMARY:Track A\\, Room 1\\; Overview');
  });

  it('returns empty calendar (no VEVENT) for an event with no sessions', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const ics = await exportIcal(makeDdbClient(send), 'event-1');
    expect(ics).not.toContain('BEGIN:VEVENT');
  });

  it('includes DESCRIPTION when session has a description', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeSession('s1', { description: 'A great session' })],
    });
    const ics = await exportIcal(makeDdbClient(send), 'event-1');
    expect(ics).toContain('DESCRIPTION:A great session');
  });

  it('includes X-SESSION-TYPE with the session type', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [makeSession('s1', { sessionType: SessionType.WORKSHOP })] });
    const ics = await exportIcal(makeDdbClient(send), 'event-1');
    expect(ics).toContain('X-SESSION-TYPE:WORKSHOP');
  });
});

// ─── startSession ─────────────────────────────────────────────────────────────

describe('startSession', () => {
  it('returns the session with status LIVE', async () => {
    const session = makeSession('s1', { status: SessionStatus.SCHEDULED });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] }) // getSession QueryCommand
      .mockResolvedValueOnce({});                   // UpdateCommand
    const result = await startSession(makeDdbClient(send), makeEbClient(), 's1');
    expect(result.status).toBe(SessionStatus.LIVE);
  });

  it('publishes a SessionStarted domain event', async () => {
    const session = makeSession('s1', { status: SessionStatus.SCHEDULED });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({});
    const eb = makeEbClient();
    await startSession(makeDdbClient(send), eb, 's1');
    const cmd = (eb.send as jest.Mock).mock.calls[0][0];
    expect(cmd.input.Entries[0].DetailType).toBe('SessionStarted');
  });

  it('throws when session is already LIVE', async () => {
    const session = makeSession('s1', { status: SessionStatus.LIVE });
    const send = jest.fn().mockResolvedValueOnce({ Items: [session] });
    await expect(
      startSession(makeDdbClient(send), makeEbClient(), 's1')
    ).rejects.toThrow('already live');
  });

  it('throws when session is ENDED', async () => {
    const session = makeSession('s1', { status: SessionStatus.ENDED });
    const send = jest.fn().mockResolvedValueOnce({ Items: [session] });
    await expect(
      startSession(makeDdbClient(send), makeEbClient(), 's1')
    ).rejects.toThrow('already ended');
  });

  it('throws when session is CANCELLED', async () => {
    const session = makeSession('s1', { status: SessionStatus.CANCELLED });
    const send = jest.fn().mockResolvedValueOnce({ Items: [session] });
    await expect(
      startSession(makeDdbClient(send), makeEbClient(), 's1')
    ).rejects.toThrow('cancelled');
  });

  it('throws when session is not found', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Items: [] });
    await expect(
      startSession(makeDdbClient(send), makeEbClient(), 'no-such-id')
    ).rejects.toThrow('Session not found');
  });

  it('calls UpdateCommand with LIVE status', async () => {
    const session = makeSession('s1', { status: SessionStatus.SCHEDULED });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({});
    await startSession(makeDdbClient(send), makeEbClient(), 's1');
    const updateCmd = send.mock.calls[1][0];
    expect(updateCmd.input.ExpressionAttributeValues[':live']).toBe(SessionStatus.LIVE);
  });
});

// ─── endSession ───────────────────────────────────────────────────────────────

describe('endSession', () => {
  it('returns the session with status ENDED', async () => {
    const session = makeSession('s1', { status: SessionStatus.LIVE });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({});
    const result = await endSession(makeDdbClient(send), makeEbClient(), 's1');
    expect(result.status).toBe(SessionStatus.ENDED);
  });

  it('publishes a SessionEnded domain event', async () => {
    const session = makeSession('s1', { status: SessionStatus.LIVE });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({});
    const eb = makeEbClient();
    await endSession(makeDdbClient(send), eb, 's1');
    const cmd = (eb.send as jest.Mock).mock.calls[0][0];
    expect(cmd.input.Entries[0].DetailType).toBe('SessionEnded');
  });

  it('throws when session is not LIVE', async () => {
    const session = makeSession('s1', { status: SessionStatus.SCHEDULED });
    const send = jest.fn().mockResolvedValueOnce({ Items: [session] });
    await expect(
      endSession(makeDdbClient(send), makeEbClient(), 's1')
    ).rejects.toThrow('must be LIVE');
  });

  it('throws when session is not found', async () => {
    const send = jest.fn().mockResolvedValueOnce({ Items: [] });
    await expect(
      endSession(makeDdbClient(send), makeEbClient(), 'no-such-id')
    ).rejects.toThrow('Session not found');
  });

  it('calls UpdateCommand with ENDED status', async () => {
    const session = makeSession('s1', { status: SessionStatus.LIVE });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({});
    await endSession(makeDdbClient(send), makeEbClient(), 's1');
    const updateCmd = send.mock.calls[1][0];
    expect(updateCmd.input.ExpressionAttributeValues[':ended']).toBe(SessionStatus.ENDED);
  });
});

// ─── recurrence-engine: interval + byDay (regression tests for gap fix) ───────

import {
  buildOccurrenceSlots,
  RecurrenceRule,
} from '../recurrence-engine';

const BASE_SLOT = {
  startTime: '2024-08-05T09:00:00.000Z', // Monday
  endTime:   '2024-08-05T10:00:00.000Z',
  timezone:  'UTC',
};

describe('buildOccurrenceSlots — interval field', () => {
  it('interval:2 with WEEKLY generates every 2 weeks', () => {
    const rule: RecurrenceRule = { frequency: 'WEEKLY', interval: 2, count: 3 };
    const slots = buildOccurrenceSlots(BASE_SLOT, rule);
    expect(slots).toHaveLength(3);
    const diff = new Date(slots[1].startTime).getTime() - new Date(slots[0].startTime).getTime();
    expect(diff).toBe(14 * 24 * 60 * 60 * 1000);
  });

  it('interval:1 (default) behaves the same as no interval specified', () => {
    const withInterval: RecurrenceRule    = { frequency: 'DAILY', interval: 1, count: 3 };
    const withoutInterval: RecurrenceRule = { frequency: 'DAILY', count: 3 };
    expect(buildOccurrenceSlots(BASE_SLOT, withInterval)).toHaveLength(3);
    expect(buildOccurrenceSlots(BASE_SLOT, withoutInterval)).toHaveLength(3);
  });
});

describe('buildOccurrenceSlots — byDay field', () => {
  it('byDay:MON filters to only Monday occurrences in a WEEKLY series', () => {
    // Base is Monday 2024-08-05 — next Mon is 2024-08-12, then 2024-08-19
    const rule: RecurrenceRule = { frequency: 'WEEKLY', byDay: ['MON'], count: 3 };
    const slots = buildOccurrenceSlots(BASE_SLOT, rule);
    // All slots should be on a Monday (getUTCDay() === 1)
    slots.forEach((s) => {
      expect(new Date(s.startTime).getUTCDay()).toBe(1);
    });
  });

  it('endDate stops generation before count is reached', () => {
    const rule: RecurrenceRule = {
      frequency: 'WEEKLY',
      count: 100,
      endDate: '2024-08-19T23:59:59.000Z', // only 3 weeks from base
    };
    const slots = buildOccurrenceSlots(BASE_SLOT, rule);
    expect(slots).toHaveLength(3);
  });

  it('requires either count or endDate (validation)', () => {
    // RecurrenceRuleSchema should reject a rule with neither count nor endDate
    const { RecurringSessionSchema } = require('../recurrence-engine');
    const input = {
      eventId:     'event-1',
      title:       'Test',
      sessionType: 'PRESENTATION',
      baseTimeSlot: BASE_SLOT,
      recurrenceRule: { frequency: 'WEEKLY' }, // no count, no endDate
    };
    expect(() => RecurringSessionSchema.parse(input)).toThrow();
  });
});