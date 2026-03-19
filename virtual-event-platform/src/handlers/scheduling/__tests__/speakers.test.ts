// src/handlers/scheduling/__tests__/speakers.test.ts

import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import {
  createSpeaker,
  listSpeakers,
  getSpeaker,
  updateSpeaker,
  linkUserToSpeaker,
} from '../speakers';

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

const makeSpeaker = (overrides = {}) => ({
  speakerId:   'speaker-1',
  eventId:     'event-1',
  name:        'Jane Doe',
  bio:         'A great speaker',
  title:       'Engineer',
  company:     'Acme',
  photoUrl:    undefined,
  socialLinks: [],
  sessions:    [],
  expertise:   ['TypeScript', 'AWS'],
  createdAt:   '2024-01-01T00:00:00Z',
  updatedAt:   '2024-01-01T00:00:00Z',
  ...overrides,
});

const validInput = {
  name:      'Jane Doe',
  bio:       'A great speaker',
  title:     'Engineer',
  company:   'Acme',
  expertise: ['TypeScript', 'AWS'],
};

// ─── createSpeaker ────────────────────────────────────────────────────────────

describe('createSpeaker', () => {
  it('returns a speaker with the provided name', async () => {
    const send = jest.fn().mockResolvedValue({});
    const result = await createSpeaker(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.name).toBe('Jane Doe');
  });

  it('returns a speaker with the correct eventId', async () => {
    const send = jest.fn().mockResolvedValue({});
    const result = await createSpeaker(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.eventId).toBe('event-1');
  });

  it('assigns a non-empty speakerId (ULID)', async () => {
    const send = jest.fn().mockResolvedValue({});
    const result = await createSpeaker(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.speakerId).toBeTruthy();
    expect(typeof result.speakerId).toBe('string');
  });

  it('initialises sessions as an empty array', async () => {
    const send = jest.fn().mockResolvedValue({});
    const result = await createSpeaker(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.sessions).toEqual([]);
  });

  it('calls docClient.send twice — PutCommand + EventBridge publish', async () => {
    const ddbSend = jest.fn().mockResolvedValue({});
    const ebSend  = jest.fn().mockResolvedValue({});
    await createSpeaker(makeDdbClient(ddbSend), makeEbClient(), 'event-1', validInput);
    // PutCommand on DDB = 1 call
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  it('publishes a SpeakerCreated domain event', async () => {
    const ddbSend = jest.fn().mockResolvedValue({});
    const ebSend  = jest.fn().mockResolvedValue({});
    const eb = { send: ebSend } as unknown as EventBridgeClient;
    await createSpeaker(makeDdbClient(ddbSend), eb, 'event-1', validInput);
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('SpeakerCreated');
  });

  it('defaults socialLinks to empty array when not provided', async () => {
    const send = jest.fn().mockResolvedValue({});
    const result = await createSpeaker(makeDdbClient(send), makeEbClient(), 'event-1', { name: 'Bob' });
    expect(result.socialLinks).toEqual([]);
  });

  it('defaults expertise to empty array when not provided', async () => {
    const send = jest.fn().mockResolvedValue({});
    const result = await createSpeaker(makeDdbClient(send), makeEbClient(), 'event-1', { name: 'Bob' });
    expect(result.expertise).toEqual([]);
  });
});

// ─── listSpeakers ─────────────────────────────────────────────────────────────

describe('listSpeakers', () => {
  it('returns an empty array when there are no speakers', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await listSpeakers(makeDdbClient(send), 'event-1');
    expect(result).toEqual([]);
  });

  it('returns all speakers returned by DynamoDB', async () => {
    const items = [makeSpeaker(), makeSpeaker({ speakerId: 'speaker-2', name: 'John' })];
    const send  = jest.fn().mockResolvedValue({ Items: items });
    const result = await listSpeakers(makeDdbClient(send), 'event-1');
    expect(result).toHaveLength(2);
  });

  it('queries with the correct PK prefix for the event', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await listSpeakers(makeDdbClient(send), 'event-42');
    const params = send.mock.calls[0][0].input;
    expect(params.ExpressionAttributeValues[':pk']).toBe('EVENT#event-42');
    expect(params.ExpressionAttributeValues[':sk']).toBe('SPEAKER#');
  });
});

// ─── getSpeaker ───────────────────────────────────────────────────────────────

describe('getSpeaker', () => {
  it('returns null when the speaker does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await getSpeaker(makeDdbClient(send), 'missing-id');
    expect(result).toBeNull();
  });

  it('returns the speaker when found via GSI1', async () => {
    const speaker = makeSpeaker();
    const send    = jest.fn().mockResolvedValue({ Items: [speaker] });
    const result  = await getSpeaker(makeDdbClient(send), 'speaker-1');
    expect(result?.speakerId).toBe('speaker-1');
    expect(result?.name).toBe('Jane Doe');
  });

  it('queries GSI1 with the correct key expressions', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await getSpeaker(makeDdbClient(send), 'speaker-abc');
    const params = send.mock.calls[0][0].input;
    expect(params.IndexName).toBe('GSI1');
    expect(params.ExpressionAttributeValues[':pk']).toBe('SPEAKER#speaker-abc');
    expect(params.ExpressionAttributeValues[':sk']).toBe('METADATA');
  });
});

// ─── updateSpeaker ────────────────────────────────────────────────────────────

describe('updateSpeaker', () => {
  it('throws "Speaker not found" when the speaker does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] }); // getSpeaker → null
    await expect(
      updateSpeaker(makeDdbClient(send), makeEbClient(), 'missing', { name: 'New Name' })
    ).rejects.toThrow('Speaker not found');
  });

  it('returns the updated speaker with the new name', async () => {
    const existing = makeSpeaker();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] }) // getSpeaker
      .mockResolvedValue({});                        // UpdateCommand + EB publish
    const result = await updateSpeaker(makeDdbClient(send), makeEbClient(), 'speaker-1', { name: 'New Name' });
    expect(result.name).toBe('New Name');
  });

  it('preserves fields that were not updated', async () => {
    const existing = makeSpeaker();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const result = await updateSpeaker(makeDdbClient(send), makeEbClient(), 'speaker-1', { name: 'New Name' });
    expect(result.company).toBe('Acme');
    expect(result.expertise).toEqual(['TypeScript', 'AWS']);
  });

  it('publishes a SpeakerUpdated domain event', async () => {
    const existing = makeSpeaker();
    const ddbSend  = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const ebSend = jest.fn().mockResolvedValue({});
    const eb     = { send: ebSend } as unknown as EventBridgeClient;
    await updateSpeaker(makeDdbClient(ddbSend), eb, 'speaker-1', { bio: 'Updated bio' });
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('SpeakerUpdated');
  });

  it('updates the updatedAt timestamp', async () => {
    const existing = makeSpeaker();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const before = new Date().toISOString();
    const result = await updateSpeaker(makeDdbClient(send), makeEbClient(), 'speaker-1', { name: 'X' });
    expect(result.updatedAt >= before).toBe(true);
  });
});

// ─── linkUserToSpeaker ────────────────────────────────────────────────────────

describe('linkUserToSpeaker', () => {
  it('throws "Speaker not found" when the speaker does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await expect(
      linkUserToSpeaker(makeDdbClient(send), makeEbClient(), 'missing', { userId: 'user-1' })
    ).rejects.toThrow('Speaker not found');
  });

  it('returns the speaker with the linked userId', async () => {
    const existing = makeSpeaker();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const result = await linkUserToSpeaker(makeDdbClient(send), makeEbClient(), 'speaker-1', { userId: 'user-99' });
    expect(result.userId).toBe('user-99');
  });

  it('publishes a SpeakerLinked domain event', async () => {
    const existing = makeSpeaker();
    const ddbSend  = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const ebSend = jest.fn().mockResolvedValue({});
    const eb     = { send: ebSend } as unknown as EventBridgeClient;
    await linkUserToSpeaker(makeDdbClient(ddbSend), eb, 'speaker-1', { userId: 'user-99' });
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('SpeakerLinked');
  });

  it('includes userId in the event detail', async () => {
    const existing = makeSpeaker();
    const ddbSend  = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const ebSend = jest.fn().mockResolvedValue({});
    const eb     = { send: ebSend } as unknown as EventBridgeClient;
    await linkUserToSpeaker(makeDdbClient(ddbSend), eb, 'speaker-1', { userId: 'user-99' });
    const detail = JSON.parse(ebSend.mock.calls[0][0].input.Entries[0].Detail);
    expect(detail.userId).toBe('user-99');
  });
});