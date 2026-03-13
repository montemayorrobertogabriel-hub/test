// src/handlers/scheduling/__tests__/conflict-detector.test.ts
// Unit tests for the conflict detection module.
// These tests verify that double-booking of speakers and tracks is correctly detected.

import { mockClient } from 'aws-sdk-client-mock';
import 'aws-sdk-client-mock-jest';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

import { timeSlotsOverlap, checkSpeakerConflict, checkTrackConflict, validateSessionSlot } from '../conflict-detector';

const ddbMock = mockClient(DynamoDBDocumentClient);
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
process.env.MAIN_TABLE_NAME = 'test-table';

beforeEach(() => {
  ddbMock.reset();
});

// ─────────────────────────────────────────────
// timeSlotsOverlap
// ─────────────────────────────────────────────
describe('timeSlotsOverlap', () => {
  it('should return true when slots fully overlap', () => {
    const slot1 = { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' };
    const slot2 = { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' };
    expect(timeSlotsOverlap(slot1, slot2)).toBe(true);
  });

  it('should return true when one slot partially overlaps another', () => {
    const slot1 = { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' };
    const slot2 = { startTime: '2026-04-01T10:30:00Z', endTime: '2026-04-01T11:30:00Z', timezone: 'UTC' };
    expect(timeSlotsOverlap(slot1, slot2)).toBe(true);
  });

  it('should return true when one slot is contained inside another', () => {
    const slot1 = { startTime: '2026-04-01T09:00:00Z', endTime: '2026-04-01T12:00:00Z', timezone: 'UTC' };
    const slot2 = { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' };
    expect(timeSlotsOverlap(slot1, slot2)).toBe(true);
  });

  it('should return false when slots are completely separate', () => {
    const slot1 = { startTime: '2026-04-01T09:00:00Z', endTime: '2026-04-01T10:00:00Z', timezone: 'UTC' };
    const slot2 = { startTime: '2026-04-01T11:00:00Z', endTime: '2026-04-01T12:00:00Z', timezone: 'UTC' };
    expect(timeSlotsOverlap(slot1, slot2)).toBe(false);
  });

  it('should return false when one slot ends exactly when the other starts (adjacent)', () => {
    // Adjacent slots should NOT count as overlapping
    const slot1 = { startTime: '2026-04-01T09:00:00Z', endTime: '2026-04-01T10:00:00Z', timezone: 'UTC' };
    const slot2 = { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' };
    expect(timeSlotsOverlap(slot1, slot2)).toBe(false);
  });
});

// ─────────────────────────────────────────────
// checkSpeakerConflict
// ─────────────────────────────────────────────
describe('checkSpeakerConflict', () => {
  const timeSlot = { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' };

  it('should return a conflict when speaker is already booked at the same time', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{
        sessionId: 'session-existing',
        title: 'Existing Session',
        status: 'SCHEDULED',
        timeSlot: { startTime: '2026-04-01T10:30:00Z', endTime: '2026-04-01T11:30:00Z', timezone: 'UTC' },
      }],
    });

    const result = await checkSpeakerConflict(docClient, 'speaker-1', timeSlot);

    expect(result).not.toBeNull();
    expect(result?.type).toBe('SPEAKER');
    expect(result?.conflictingSessionId).toBe('session-existing');
  });

  it('should return null when speaker has no conflicts', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{
        sessionId: 'session-existing',
        title: 'Existing Session',
        status: 'SCHEDULED',
        timeSlot: { startTime: '2026-04-01T14:00:00Z', endTime: '2026-04-01T15:00:00Z', timezone: 'UTC' },
      }],
    });

    const result = await checkSpeakerConflict(docClient, 'speaker-1', timeSlot);

    expect(result).toBeNull();
  });

  it('should ignore cancelled sessions when checking conflicts', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{
        sessionId: 'session-cancelled',
        title: 'Cancelled Session',
        status: 'CANCELLED',
        timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' },
      }],
    });

    const result = await checkSpeakerConflict(docClient, 'speaker-1', timeSlot);

    // Cancelled sessions should not count as a conflict
    expect(result).toBeNull();
  });

  it('should ignore the current session when checking for conflicts on update', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{
        sessionId: 'session-being-updated',
        title: 'Current Session',
        status: 'SCHEDULED',
        timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' },
      }],
    });

    // Exclude the current session — should not conflict with itself
    const result = await checkSpeakerConflict(docClient, 'speaker-1', timeSlot, 'session-being-updated');

    expect(result).toBeNull();
  });
});

// ─────────────────────────────────────────────
// checkTrackConflict
// ─────────────────────────────────────────────
describe('checkTrackConflict', () => {
  const timeSlot = { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' };

  it('should return a conflict when track already has a session at the same time', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{
        sessionId: 'session-existing',
        title: 'Existing Track Session',
        status: 'SCHEDULED',
        timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' },
      }],
    });

    const result = await checkTrackConflict(docClient, 'track-1', timeSlot);

    expect(result).not.toBeNull();
    expect(result?.type).toBe('TRACK');
    expect(result?.conflictingSessionId).toBe('session-existing');
  });

  it('should return null when track has no conflicts', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{
        sessionId: 'session-existing',
        title: 'Existing Track Session',
        status: 'SCHEDULED',
        timeSlot: { startTime: '2026-04-01T13:00:00Z', endTime: '2026-04-01T14:00:00Z', timezone: 'UTC' },
      }],
    });

    const result = await checkTrackConflict(docClient, 'track-1', timeSlot);

    expect(result).toBeNull();
  });

  it('should ignore cancelled sessions when checking track conflicts', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{
        sessionId: 'session-cancelled',
        title: 'Cancelled Session',
        status: 'CANCELLED',
        timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' },
      }],
    });

    const result = await checkTrackConflict(docClient, 'track-1', timeSlot);

    expect(result).toBeNull();
  });
});

// ─────────────────────────────────────────────
// validateSessionSlot
// ─────────────────────────────────────────────
describe('validateSessionSlot', () => {
  const timeSlot = { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' };

  it('should return an empty array when there are no conflicts', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const result = await validateSessionSlot(docClient, ['speaker-1'], 'track-1', timeSlot);

    expect(result).toEqual([]);
  });

  it('should return conflicts when both a speaker and a track are double-booked', async () => {
    // Every query returns a conflicting session
    ddbMock.on(QueryCommand).resolves({
      Items: [{
        sessionId: 'session-conflict',
        title: 'Conflicting Session',
        status: 'SCHEDULED',
        timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' },
      }],
    });

    const result = await validateSessionSlot(docClient, ['speaker-1'], 'track-1', timeSlot);

    // One speaker conflict + one track conflict = 2 total
    expect(result).toHaveLength(2);
    expect(result.some(c => c.type === 'SPEAKER')).toBe(true);
    expect(result.some(c => c.type === 'TRACK')).toBe(true);
  });

  it('should handle multiple speakers and return all conflicts found', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{
        sessionId: 'session-conflict',
        title: 'Conflicting Session',
        status: 'SCHEDULED',
        timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' },
      }],
    });

    // Two speakers both have conflicts
    const result = await validateSessionSlot(docClient, ['speaker-1', 'speaker-2'], undefined, timeSlot);

    expect(result).toHaveLength(2);
    expect(result.every(c => c.type === 'SPEAKER')).toBe(true);
  });
});