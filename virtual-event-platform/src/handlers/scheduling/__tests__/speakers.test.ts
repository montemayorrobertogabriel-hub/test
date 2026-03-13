// src/handlers/scheduling/__tests__/speakers.test.ts
// Unit tests for the speakers module.
// We mock DynamoDB and EventBridge so no real AWS calls are made during testing.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import 'aws-sdk-client-mock-jest';
import { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';

import { createSpeaker, listSpeakers, getSpeaker, updateSpeaker, linkUserToSpeaker } from '../speakers';

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const eventBridgeClient = new EventBridgeClient({});

process.env.MAIN_TABLE_NAME = 'test-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'test-event-bus';

beforeEach(() => {
  ddbMock.reset();
  ebMock.reset();
});

afterAll(() => {
  docClient.destroy();
  eventBridgeClient.destroy();
});

// A reusable fake speaker to avoid repeating the same object in every test
const fakeSpeaker = {
  speakerId: 'speaker-1',
  eventId: 'event-123',
  name: 'Jane Doe',
  bio: 'Expert in cloud computing',
  title: 'CTO',
  company: 'TechCorp',
  socialLinks: [],
  sessions: [],
  expertise: ['AWS', 'TypeScript'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// ─────────────────────────────────────────────
// createSpeaker
// ─────────────────────────────────────────────
describe('createSpeaker', () => {
  it('should create a speaker and return it', async () => {
    ddbMock.on(PutCommand).resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    const result = await createSpeaker(docClient, eventBridgeClient, 'event-123', {
      name: 'Jane Doe',
      bio: 'Expert in cloud computing',
      title: 'CTO',
      company: 'TechCorp',
      expertise: ['AWS', 'TypeScript'],
    });

    expect(result.name).toBe('Jane Doe');
    expect(result.company).toBe('TechCorp');
    expect(result.eventId).toBe('event-123');
    expect(result.speakerId).toBeDefined();
    expect(result.sessions).toEqual([]);
    expect(result.socialLinks).toEqual([]);
    expect(ddbMock).toHaveReceivedCommandTimes(PutCommand, 1);
    expect(ebMock).toHaveReceivedCommandTimes(PutEventsCommand, 1);
  });

  it('should publish a SpeakerCreated domain event', async () => {
    ddbMock.on(PutCommand).resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    await createSpeaker(docClient, eventBridgeClient, 'event-123', { name: 'John Smith' });

    expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
      Entries: expect.arrayContaining([
        expect.objectContaining({ DetailType: 'SpeakerCreated' }),
      ]),
    });
  });
});

// ─────────────────────────────────────────────
// listSpeakers
// ─────────────────────────────────────────────
describe('listSpeakers', () => {
  it('should return all speakers for an event', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [fakeSpeaker, { ...fakeSpeaker, speakerId: 'speaker-2', name: 'John Smith' }],
    });

    const result = await listSpeakers(docClient, 'event-123');

    expect(result).toHaveLength(2);
    expect(result[0].name).toBe('Jane Doe');
    expect(result[1].name).toBe('John Smith');
  });

  it('should return an empty array if no speakers exist', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const result = await listSpeakers(docClient, 'event-123');

    expect(result).toEqual([]);
  });
});

// ─────────────────────────────────────────────
// getSpeaker
// ─────────────────────────────────────────────
describe('getSpeaker', () => {
  it('should return a speaker when found', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [fakeSpeaker] });

    const result = await getSpeaker(docClient, 'speaker-1');

    expect(result).not.toBeNull();
    expect(result?.speakerId).toBe('speaker-1');
    expect(result?.name).toBe('Jane Doe');
  });

  it('should return null when speaker is not found', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    const result = await getSpeaker(docClient, 'nonexistent-speaker');

    expect(result).toBeNull();
  });
});

// ─────────────────────────────────────────────
// updateSpeaker
// ─────────────────────────────────────────────
describe('updateSpeaker', () => {
  it('should update a speaker and return the updated data', async () => {
    ddbMock
      .on(QueryCommand).resolves({ Items: [fakeSpeaker] })
      .on(UpdateCommand).resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    const result = await updateSpeaker(docClient, eventBridgeClient, 'speaker-1', { company: 'NewCorp' });

    expect(result.company).toBe('NewCorp');
    expect(result.speakerId).toBe('speaker-1');
    expect(ddbMock).toHaveReceivedCommandTimes(UpdateCommand, 1);
  });

  it('should throw an error if speaker does not exist', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await expect(
      updateSpeaker(docClient, eventBridgeClient, 'nonexistent-speaker', { company: 'NewCorp' })
    ).rejects.toThrow('Speaker not found');
  });

  it('should publish a SpeakerUpdated domain event', async () => {
    ddbMock
      .on(QueryCommand).resolves({ Items: [fakeSpeaker] })
      .on(UpdateCommand).resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    await updateSpeaker(docClient, eventBridgeClient, 'speaker-1', { bio: 'Updated bio' });

    expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
      Entries: expect.arrayContaining([
        expect.objectContaining({ DetailType: 'SpeakerUpdated' }),
      ]),
    });
  });
});

// ─────────────────────────────────────────────
// linkUserToSpeaker
// ─────────────────────────────────────────────
describe('linkUserToSpeaker', () => {
  it('should link a user account to a speaker profile', async () => {
    ddbMock
      .on(QueryCommand).resolves({ Items: [fakeSpeaker] })
      .on(UpdateCommand).resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    const result = await linkUserToSpeaker(docClient, eventBridgeClient, 'speaker-1', { userId: 'user-abc' });

    expect(result.userId).toBe('user-abc');
    expect(result.speakerId).toBe('speaker-1');
    expect(ddbMock).toHaveReceivedCommandTimes(UpdateCommand, 1);
  });

  it('should throw an error if speaker does not exist', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });

    await expect(
      linkUserToSpeaker(docClient, eventBridgeClient, 'nonexistent-speaker', { userId: 'user-abc' })
    ).rejects.toThrow('Speaker not found');
  });

  it('should publish a SpeakerLinked domain event', async () => {
    ddbMock
      .on(QueryCommand).resolves({ Items: [fakeSpeaker] })
      .on(UpdateCommand).resolves({});
    ebMock.on(PutEventsCommand).resolves({});

    await linkUserToSpeaker(docClient, eventBridgeClient, 'speaker-1', { userId: 'user-abc' });

    expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
      Entries: expect.arrayContaining([
        expect.objectContaining({ DetailType: 'SpeakerLinked' }),
      ]),
    });
  });
});