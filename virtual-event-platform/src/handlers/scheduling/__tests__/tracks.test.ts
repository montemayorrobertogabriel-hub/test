// src/handlers/scheduling/__tests__/tracks.test.ts

import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import {
  createTrack,
  listTracks,
  getTrack,
  updateTrack,
  deleteTrack,
} from '../tracks';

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

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const makeTrack = (overrides = {}) => ({
  trackId:     'track-1',
  eventId:     'event-1',
  name:        'Main Stage',
  description: 'The main stage',
  color:       '#3B82F6',
  icon:        undefined,
  sessions:    [],
  createdAt:   '2024-01-01T00:00:00Z',
  updatedAt:   '2024-01-01T00:00:00Z',
  ...overrides,
});

const validInput = {
  name:  'Main Stage',
  color: '#3B82F6',
};

// ─── createTrack ──────────────────────────────────────────────────────────────

describe('createTrack', () => {
  it('returns a track with the provided name', async () => {
    const send = jest.fn().mockResolvedValue({});
    const result = await createTrack(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.name).toBe('Main Stage');
  });

  it('returns a track with the correct eventId', async () => {
    const send = jest.fn().mockResolvedValue({});
    const result = await createTrack(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.eventId).toBe('event-1');
  });

  it('assigns a non-empty trackId (ULID)', async () => {
    const send = jest.fn().mockResolvedValue({});
    const result = await createTrack(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.trackId).toBeTruthy();
    expect(typeof result.trackId).toBe('string');
  });

  it('initialises sessions as an empty array', async () => {
    const send = jest.fn().mockResolvedValue({});
    const result = await createTrack(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.sessions).toEqual([]);
  });

  it('sets the color from input', async () => {
    const send = jest.fn().mockResolvedValue({});
    const result = await createTrack(makeDdbClient(send), makeEbClient(), 'event-1', { name: 'Workshop', color: '#EF4444' });
    expect(result.color).toBe('#EF4444');
  });

  it('calls DynamoDB PutCommand once', async () => {
    const send = jest.fn().mockResolvedValue({});
    await createTrack(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('publishes a TrackCreated domain event', async () => {
    const ddbSend = jest.fn().mockResolvedValue({});
    const ebSend  = jest.fn().mockResolvedValue({});
    const eb      = { send: ebSend } as unknown as EventBridgeClient;
    await createTrack(makeDdbClient(ddbSend), eb, 'event-1', validInput);
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('TrackCreated');
  });
});

// ─── listTracks ───────────────────────────────────────────────────────────────

describe('listTracks', () => {
  it('returns an empty array when there are no tracks', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await listTracks(makeDdbClient(send), 'event-1');
    expect(result).toEqual([]);
  });

  it('returns all tracks returned by DynamoDB', async () => {
    const items = [makeTrack(), makeTrack({ trackId: 'track-2', name: 'Workshop' })];
    const send  = jest.fn().mockResolvedValue({ Items: items });
    const result = await listTracks(makeDdbClient(send), 'event-1');
    expect(result).toHaveLength(2);
  });

  it('queries with the correct PK and SK prefix for the event', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await listTracks(makeDdbClient(send), 'event-42');
    const params = send.mock.calls[0][0].input;
    expect(params.ExpressionAttributeValues[':pk']).toBe('EVENT#event-42');
    expect(params.ExpressionAttributeValues[':sk']).toBe('TRACK#');
  });
});

// ─── getTrack ─────────────────────────────────────────────────────────────────

describe('getTrack', () => {
  it('returns null when the track does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await getTrack(makeDdbClient(send), 'missing-id');
    expect(result).toBeNull();
  });

  it('returns the track when found via GSI1', async () => {
    const track  = makeTrack();
    const send   = jest.fn().mockResolvedValue({ Items: [track] });
    const result = await getTrack(makeDdbClient(send), 'track-1');
    expect(result?.trackId).toBe('track-1');
    expect(result?.name).toBe('Main Stage');
  });

  it('queries GSI1 with the correct key expressions', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await getTrack(makeDdbClient(send), 'track-xyz');
    const params = send.mock.calls[0][0].input;
    expect(params.IndexName).toBe('GSI1');
    expect(params.ExpressionAttributeValues[':pk']).toBe('TRACK#track-xyz');
    expect(params.ExpressionAttributeValues[':sk']).toBe('METADATA');
  });
});

// ─── updateTrack ──────────────────────────────────────────────────────────────

describe('updateTrack', () => {
  it('throws "Track not found" when the track does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await expect(
      updateTrack(makeDdbClient(send), makeEbClient(), 'missing', { name: 'New Name' })
    ).rejects.toThrow('Track not found');
  });

  it('returns the updated track with the new name', async () => {
    const existing = makeTrack();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] }) // getTrack
      .mockResolvedValue({});                        // UpdateCommand + EB
    const result = await updateTrack(makeDdbClient(send), makeEbClient(), 'track-1', { name: 'New Name' });
    expect(result.name).toBe('New Name');
  });

  it('preserves fields that were not updated', async () => {
    const existing = makeTrack();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const result = await updateTrack(makeDdbClient(send), makeEbClient(), 'track-1', { name: 'New Name' });
    expect(result.color).toBe('#3B82F6');
    expect(result.sessions).toEqual([]);
  });

  it('updates the color when provided', async () => {
    const existing = makeTrack();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const result = await updateTrack(makeDdbClient(send), makeEbClient(), 'track-1', { color: '#10B981' });
    expect(result.color).toBe('#10B981');
  });

  it('publishes a TrackUpdated domain event', async () => {
    const existing = makeTrack();
    const ddbSend  = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const ebSend = jest.fn().mockResolvedValue({});
    const eb     = { send: ebSend } as unknown as EventBridgeClient;
    await updateTrack(makeDdbClient(ddbSend), eb, 'track-1', { name: 'Updated' });
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('TrackUpdated');
  });

  it('updates the updatedAt timestamp', async () => {
    const existing = makeTrack();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const before = new Date().toISOString();
    const result = await updateTrack(makeDdbClient(send), makeEbClient(), 'track-1', { name: 'X' });
    expect(result.updatedAt >= before).toBe(true);
  });
});

// ─── deleteTrack ──────────────────────────────────────────────────────────────

describe('deleteTrack', () => {
  it('throws "Track not found" when the track does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await expect(
      deleteTrack(makeDdbClient(send), makeEbClient(), 'missing')
    ).rejects.toThrow('Track not found');
  });

  it('throws when the track still has sessions assigned', async () => {
    const trackWithSessions = makeTrack({ sessions: ['s1', 's2'] });
    const send = jest.fn().mockResolvedValueOnce({ Items: [trackWithSessions] });
    await expect(
      deleteTrack(makeDdbClient(send), makeEbClient(), 'track-1')
    ).rejects.toThrow('Cannot delete track with assigned sessions');
  });

  it('resolves without error when the track is empty', async () => {
    const emptyTrack = makeTrack({ sessions: [] });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [emptyTrack] }) // getTrack
      .mockResolvedValue({});                          // DeleteCommand + EB
    await expect(
      deleteTrack(makeDdbClient(send), makeEbClient(), 'track-1')
    ).resolves.toBeUndefined();
  });

  it('calls DeleteCommand with the correct PK and SK', async () => {
    const emptyTrack = makeTrack({ sessions: [] });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [emptyTrack] })
      .mockResolvedValue({});
    await deleteTrack(makeDdbClient(send), makeEbClient(), 'track-1');
    // second call is the DeleteCommand
    const deleteParams = send.mock.calls[1][0].input;
    expect(deleteParams.Key.PK).toBe('EVENT#event-1');
    expect(deleteParams.Key.SK).toBe('TRACK#track-1');
  });

  it('publishes a TrackDeleted domain event', async () => {
    const emptyTrack = makeTrack({ sessions: [] });
    const ddbSend    = jest.fn()
      .mockResolvedValueOnce({ Items: [emptyTrack] })
      .mockResolvedValue({});
    const ebSend = jest.fn().mockResolvedValue({});
    const eb     = { send: ebSend } as unknown as EventBridgeClient;
    await deleteTrack(makeDdbClient(ddbSend), eb, 'track-1');
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('TrackDeleted');
  });
});