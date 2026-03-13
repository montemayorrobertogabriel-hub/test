// src/handlers/scheduling/__tests__/tracks.test.ts
// Unit tests for the tracks module.
// We mock DynamoDB and EventBridge so no real AWS calls are made during testing.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import 'aws-sdk-client-mock-jest';
import { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';

import { createTrack, listTracks, getTrack, updateTrack, deleteTrack } from '../tracks';

// Set up the mocks — these replace the real AWS clients during tests
const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);

// Create fake client instances to pass into our functions
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const eventBridgeClient = new EventBridgeClient({});

// Set the environment variables that our functions need
process.env.MAIN_TABLE_NAME = 'test-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'test-event-bus';

// Reset all mocks before each test so they don't bleed into each other
beforeEach(() => {
  ddbMock.reset();
  ebMock.reset();
});

afterAll(() => {
  docClient.destroy();
  eventBridgeClient.destroy();
});

// ─────────────────────────────────────────────
// createTrack
// ─────────────────────────────────────────────
describe('createTrack', () => {
  it('should create a track and return it', async () => {
    ddbMock.on(PutCommand).resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    const result = await createTrack(docClient, eventBridgeClient, 'event-123', {
      name: 'Main Stage',
      color: '#FF5733',
      description: 'Primary keynote track',
    });

    expect(result.name).toBe('Main Stage');
    expect(result.color).toBe('#FF5733');
    expect(result.eventId).toBe('event-123');
    expect(result.trackId).toBeDefined();
    expect(result.sessions).toEqual([]);
    expect(result.createdAt).toBeDefined();
    expect(ddbMock).toHaveReceivedCommandTimes(PutCommand, 1);
    expect(ebMock).toHaveReceivedCommandTimes(PutEventsCommand, 1);
  });

  it('should publish a TrackCreated domain event', async () => {
    ddbMock.on(PutCommand).resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    await createTrack(docClient, eventBridgeClient, 'event-123', {
      name: 'Workshop Room',
      color: '#00FF00',
    });

    expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
      Entries: expect.arrayContaining([
        expect.objectContaining({ DetailType: 'TrackCreated' }),
      ]),
    });
  });
});

// ─────────────────────────────────────────────
// listTracks
// ─────────────────────────────────────────────
describe('listTracks', () => {
  it('should return all tracks for an event', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        { trackId: 'track-1', name: 'Main Stage', color: '#FF0000', eventId: 'event-123', sessions: [] },
        { trackId: 'track-2', name: 'Workshop Room', color: '#00FF00', eventId: 'event-123', sessions: [] },
      ],
    });

    const result = await listTracks(docClient, 'event-123');

    expect(result).toHaveLength(2);
    expect(result[0].name).toBe('Main Stage');
    expect(result[1].name).toBe('Workshop Room');
  });

  it('should return an empty array if no tracks exist', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const result = await listTracks(docClient, 'event-123');

    expect(result).toEqual([]);
  });
});

// ─────────────────────────────────────────────
// getTrack
// ─────────────────────────────────────────────
describe('getTrack', () => {
  it('should return a track when found', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{ trackId: 'track-1', name: 'Main Stage', color: '#FF0000', eventId: 'event-123', sessions: [] }],
    });

    const result = await getTrack(docClient, 'track-1');

    expect(result).not.toBeNull();
    expect(result?.trackId).toBe('track-1');
    expect(result?.name).toBe('Main Stage');
  });

  it('should return null when track is not found', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const result = await getTrack(docClient, 'nonexistent-track');

    expect(result).toBeNull();
  });
});

// ─────────────────────────────────────────────
// updateTrack
// ─────────────────────────────────────────────
describe('updateTrack', () => {
  it('should update a track and return the updated data', async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({
        Items: [{ trackId: 'track-1', name: 'Main Stage', color: '#FF0000', eventId: 'event-123', sessions: [] }],
      })
      .on(UpdateCommand)
      .resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    const result = await updateTrack(docClient, eventBridgeClient, 'track-1', { name: 'Keynote Hall' });

    expect(result.name).toBe('Keynote Hall');
    expect(result.trackId).toBe('track-1');
    expect(ddbMock).toHaveReceivedCommandTimes(UpdateCommand, 1);
  });

  it('should throw an error if track does not exist', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await expect(
      updateTrack(docClient, eventBridgeClient, 'nonexistent-track', { name: 'New Name' })
    ).rejects.toThrow('Track not found');
  });

  it('should publish a TrackUpdated domain event', async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({
        Items: [{ trackId: 'track-1', name: 'Main Stage', color: '#FF0000', eventId: 'event-123', sessions: [] }],
      })
      .on(UpdateCommand)
      .resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    await updateTrack(docClient, eventBridgeClient, 'track-1', { color: '#0000FF' });

    expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
      Entries: expect.arrayContaining([
        expect.objectContaining({ DetailType: 'TrackUpdated' }),
      ]),
    });
  });
});

// ─────────────────────────────────────────────
// deleteTrack
// ─────────────────────────────────────────────
describe('deleteTrack', () => {
  it('should delete a track with no sessions', async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({
        Items: [{ trackId: 'track-1', name: 'Main Stage', color: '#FF0000', eventId: 'event-123', sessions: [] }],
      })
      .on(DeleteCommand)
      .resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    await expect(deleteTrack(docClient, eventBridgeClient, 'track-1')).resolves.not.toThrow();
    expect(ddbMock).toHaveReceivedCommandTimes(DeleteCommand, 1);
  });

  it('should throw if the track still has sessions assigned', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [{ trackId: 'track-1', name: 'Main Stage', color: '#FF0000', eventId: 'event-123', sessions: ['session-1'] }],
    });

    await expect(
      deleteTrack(docClient, eventBridgeClient, 'track-1')
    ).rejects.toThrow('Cannot delete track with assigned sessions');
  });

  it('should throw if track does not exist', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await expect(
      deleteTrack(docClient, eventBridgeClient, 'nonexistent-track')
    ).rejects.toThrow('Track not found');
  });

  it('should publish a TrackDeleted domain event on successful delete', async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({
        Items: [{ trackId: 'track-1', name: 'Main Stage', color: '#FF0000', eventId: 'event-123', sessions: [] }],
      })
      .on(DeleteCommand)
      .resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    await deleteTrack(docClient, eventBridgeClient, 'track-1');

    expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
      Entries: expect.arrayContaining([
        expect.objectContaining({ DetailType: 'TrackDeleted' }),
      ]),
    });
  });
});