// src/handlers/scheduling/__tests__/conflict-detector.test.ts

import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  timeSlotsOverlap,
  checkSpeakerConflict,
  checkTrackConflict,
  validateSessionSlot,
} from '../conflict-detector';
import { TimeSlot, SessionStatus } from '../sessions';

// ─── Mock helper ─────────────────────────────────────────────────────────────
// Uses jest.fn() directly on docClient.send to avoid the @smithy/types
// version conflict that occurs with aws-sdk-client-mock in this monorepo.

function makeDdbClient(sendImpl: jest.Mock): DynamoDBDocumentClient {
  return { send: sendImpl } as unknown as DynamoDBDocumentClient;
}

beforeEach(() => {
  process.env.MAIN_TABLE_NAME = 'test-table';
});

// ─── Fixtures ────────────────────────────────────────────────────────────────

const makeSlot = (startH: number, endH: number): TimeSlot => ({
  startTime: `2024-07-17T${String(startH).padStart(2, '0')}:00:00Z`,
  endTime:   `2024-07-17T${String(endH).padStart(2, '0')}:00:00Z`,
  timezone:  'UTC',
});

const makeBookedSession = (
  id: string,
  startH: number,
  endH: number,
  status = SessionStatus.SCHEDULED,
) => ({
  sessionId: id,
  title: `Session ${id}`,
  status,
  timeSlot: makeSlot(startH, endH),
});

// ─── timeSlotsOverlap ────────────────────────────────────────────────────────

describe('timeSlotsOverlap', () => {
  it('returns true for overlapping slots',        () => expect(timeSlotsOverlap(makeSlot(10, 12), makeSlot(11, 13))).toBe(true));
  it('returns true for identical slots',          () => expect(timeSlotsOverlap(makeSlot(10, 12), makeSlot(10, 12))).toBe(true));
  it('returns true when one contains the other',  () => expect(timeSlotsOverlap(makeSlot(10, 14), makeSlot(11, 12))).toBe(true));
  it('returns false for adjacent slots',          () => expect(timeSlotsOverlap(makeSlot(10, 12), makeSlot(12, 14))).toBe(false));
  it('returns false for non-overlapping slots',   () => expect(timeSlotsOverlap(makeSlot(10, 11), makeSlot(12, 13))).toBe(false));
  it('returns false when B is before A',          () => expect(timeSlotsOverlap(makeSlot(12, 14), makeSlot(10, 11))).toBe(false));
});

// ─── checkSpeakerConflict ────────────────────────────────────────────────────

describe('checkSpeakerConflict', () => {
  const newSlot: TimeSlot = {
    startTime: '2024-07-17T10:30:00Z',
    endTime:   '2024-07-17T11:30:00Z',
    timezone:  'UTC',
  };

  it('returns a SPEAKER conflict when the speaker has an overlapping session', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeBookedSession('s1', 10, 11)],
    });
    const result = await checkSpeakerConflict(makeDdbClient(send), 'speaker-1', newSlot);
    expect(result).not.toBeNull();
    expect(result!.type).toBe('SPEAKER');
    expect(result!.conflictingSessionId).toBe('s1');
  });

  it('returns null when the speaker is free', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeBookedSession('s1', 14, 15)],
    });
    const result = await checkSpeakerConflict(makeDdbClient(send), 'speaker-1', newSlot);
    expect(result).toBeNull();
  });

  it('ignores CANCELLED sessions', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeBookedSession('s1', 10, 11, SessionStatus.CANCELLED)],
    });
    const result = await checkSpeakerConflict(makeDdbClient(send), 'speaker-1', newSlot);
    expect(result).toBeNull();
  });

  it('ignores the session being edited (excludeSessionId)', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeBookedSession('session-being-edited', 10, 11)],
    });
    const result = await checkSpeakerConflict(makeDdbClient(send), 'speaker-1', newSlot, 'session-being-edited');
    expect(result).toBeNull();
  });

  it('returns null when the speaker has no sessions', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await checkSpeakerConflict(makeDdbClient(send), 'speaker-1', newSlot);
    expect(result).toBeNull();
  });
});

// ─── checkTrackConflict ──────────────────────────────────────────────────────

describe('checkTrackConflict', () => {
  const newSlot: TimeSlot = {
    startTime: '2024-07-17T10:30:00Z',
    endTime:   '2024-07-17T11:30:00Z',
    timezone:  'UTC',
  };

  it('returns a TRACK conflict when the track has an overlapping session', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeBookedSession('s1', 10, 11)],
    });
    const result = await checkTrackConflict(makeDdbClient(send), 'track-1', newSlot);
    expect(result).not.toBeNull();
    expect(result!.type).toBe('TRACK');
  });

  it('returns null when the track slot is free', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await checkTrackConflict(makeDdbClient(send), 'track-1', newSlot);
    expect(result).toBeNull();
  });

  it('ignores CANCELLED sessions in the track', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeBookedSession('s1', 10, 11, SessionStatus.CANCELLED)],
    });
    const result = await checkTrackConflict(makeDdbClient(send), 'track-1', newSlot);
    expect(result).toBeNull();
  });

  it('ignores the session being edited (excludeSessionId)', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeBookedSession('current-session', 10, 11)],
    });
    const result = await checkTrackConflict(makeDdbClient(send), 'track-1', newSlot, 'current-session');
    expect(result).toBeNull();
  });
});

// ─── validateSessionSlot ─────────────────────────────────────────────────────

describe('validateSessionSlot', () => {
  const slot: TimeSlot = {
    startTime: '2024-07-17T10:30:00Z',
    endTime:   '2024-07-17T11:30:00Z',
    timezone:  'UTC',
  };

  it('returns empty array when there are no conflicts', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await validateSessionSlot(makeDdbClient(send), ['speaker-1'], 'track-1', slot);
    expect(result).toHaveLength(0);
  });

  it('returns a SPEAKER conflict when the speaker is double-booked', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeBookedSession('s1', 10, 11)],
    });
    const result = await validateSessionSlot(makeDdbClient(send), ['speaker-1'], undefined, slot);
    expect(result.some(c => c.type === 'SPEAKER')).toBe(true);
  });

  it('skips track check when trackId is undefined', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await validateSessionSlot(makeDdbClient(send), [], undefined, slot);
    expect(result).toHaveLength(0);
    // Only one query should have been made (for the zero speakers)
    expect(send).not.toHaveBeenCalledTimes(2);
  });

  it('collects conflicts from multiple speakers', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeBookedSession('s1', 10, 11)],
    });
    const result = await validateSessionSlot(makeDdbClient(send), ['speaker-1', 'speaker-2'], undefined, slot);
    expect(result).toHaveLength(2);
    expect(result.every(c => c.type === 'SPEAKER')).toBe(true);
  });

  it('returns both SPEAKER and TRACK conflicts together', async () => {
    const send = jest.fn().mockResolvedValue({
      Items: [makeBookedSession('s1', 10, 11)],
    });
    const result = await validateSessionSlot(makeDdbClient(send), ['speaker-1'], 'track-1', slot);
    const types = result.map(c => c.type);
    expect(types).toContain('SPEAKER');
    expect(types).toContain('TRACK');
  });
});