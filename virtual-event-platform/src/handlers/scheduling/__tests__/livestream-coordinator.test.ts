// src/handlers/scheduling/__tests__/livestream-coordinator.test.ts
//
// Tests for livestream-coordinator.ts.
// IVS, DynamoDB, and EventBridge are all injected as dependencies so
// we simply pass in plain jest.fn() mocks — no module-level patching needed.
// We still need to mock the modules that livestream-coordinator.ts imports
// at the top level so Jest can load the file cleanly.

jest.mock('@aws-sdk/client-ivs', () => ({
  IvsClient:            jest.fn().mockImplementation(() => ({})),
  CreateChannelCommand: jest.fn().mockImplementation((input: any) => ({ input })),
  DeleteChannelCommand: jest.fn().mockImplementation((input: any) => ({ input })),
  GetStreamCommand:     jest.fn().mockImplementation((input: any) => ({ input })),
  StopStreamCommand:    jest.fn().mockImplementation((input: any) => ({ input })),
  ChannelType:          { StandardChannelType: 'STANDARD' },
  ChannelLatencyMode:   { LowLatency: 'LOW' },
}));

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn() },
  UpdateCommand: jest.fn().mockImplementation((input: any) => ({ input })),
  GetCommand:    jest.fn().mockImplementation((input: any) => ({ input })),
}));

jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: jest.fn().mockImplementation(() => ({})),
  PutEventsCommand:  jest.fn().mockImplementation((input: any) => ({ input })),
}));

jest.mock('../event-publisher', () => ({
  publishDomainEvent: jest.fn().mockResolvedValue({}),
}));

jest.mock('../sessions', () => ({
  SessionStatus: { DRAFT: 'DRAFT', SCHEDULED: 'SCHEDULED', LIVE: 'LIVE', ENDED: 'ENDED', CANCELLED: 'CANCELLED' },
}));

import { IvsClient } from '@aws-sdk/client-ivs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { publishDomainEvent } from '../event-publisher';
import {
  provisionStreamChannel,
  markSessionLive,
  stopStream,
  deleteStreamChannel,
  getStreamHealth,
} from '../livestream-coordinator';

// Convenience accessor for the mocked publishDomainEvent
const mockPublish = publishDomainEvent as jest.Mock;

// ─── Mock factories ───────────────────────────────────────────────────────────

function makeIvsClient(overrides: Partial<Record<string, jest.Mock>> = {}): IvsClient {
  return {
    send: jest.fn().mockResolvedValue(
      overrides.send
        ? overrides.send
        : {
            channel: {
              arn:             'arn:aws:ivs:us-east-1:123:channel/abc',
              ingestEndpoint:  'rtmps://ingest.example.com/app',
              playbackUrl:     'https://playback.example.com/out/v1/stream.m3u8',
            },
            streamKey: {
              arn:   'arn:aws:ivs:us-east-1:123:stream-key/xyz',
              value: 'sk_test_12345',
            },
          }
    ),
  } as unknown as IvsClient;
}

function makeIvsClientWith(sendImpl: jest.Mock): IvsClient {
  return { send: sendImpl } as unknown as IvsClient;
}

function makeDdbClient(sendImpl: jest.Mock): DynamoDBDocumentClient {
  return { send: sendImpl } as unknown as DynamoDBDocumentClient;
}

function makeEbClient(): EventBridgeClient {
  return {
    send: jest.fn().mockResolvedValue({}),
  } as unknown as EventBridgeClient;
}

// ─── Setup ────────────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  process.env.MAIN_TABLE_NAME        = 'test-table';
  process.env.DOMAIN_EVENT_BUS_NAME  = 'test-bus';
});

// ─── provisionStreamChannel ───────────────────────────────────────────────────

describe('provisionStreamChannel', () => {
  it('returns a StreamInfo object with channelArn and playbackUrl', async () => {
    const ddbSend = jest.fn().mockResolvedValue({});
    const result = await provisionStreamChannel(
      makeIvsClient(), makeDdbClient(ddbSend), makeEbClient(),
      'session-1', 'event-1'
    );
    expect(result.channelArn).toBe('arn:aws:ivs:us-east-1:123:channel/abc');
    expect(result.playbackUrl).toBe('https://playback.example.com/out/v1/stream.m3u8');
    expect(result.streamKeyValue).toBe('sk_test_12345');
  });

  it('sets initial status to PROVISIONED', async () => {
    const ddbSend = jest.fn().mockResolvedValue({});
    const result = await provisionStreamChannel(
      makeIvsClient(), makeDdbClient(ddbSend), makeEbClient(),
      'session-1', 'event-1'
    );
    expect(result.status).toBe('PROVISIONED');
  });

  it('calls DynamoDB UpdateCommand to persist stream info', async () => {
    const ddbSend = jest.fn().mockResolvedValue({});
    await provisionStreamChannel(
      makeIvsClient(), makeDdbClient(ddbSend), makeEbClient(),
      'session-1', 'event-1'
    );
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  it('publishes a StreamChannelProvisioned domain event', async () => {
    const ddbSend = jest.fn().mockResolvedValue({});
    await provisionStreamChannel(
      makeIvsClient(), makeDdbClient(ddbSend), makeEbClient(),
      'session-1', 'event-1'
    );
    expect(mockPublish).toHaveBeenCalledTimes(1);
    expect(mockPublish).toHaveBeenCalledWith(
      expect.anything(), 'StreamChannelProvisioned', expect.any(Object)
    );
  });

  it('includes sessionId and eventId in the published event detail', async () => {
    const ddbSend = jest.fn().mockResolvedValue({});
    await provisionStreamChannel(
      makeIvsClient(), makeDdbClient(ddbSend), makeEbClient(),
      'session-99', 'event-42'
    );
    const detail = mockPublish.mock.calls[0][2];
    expect(detail.sessionId).toBe('session-99');
    expect(detail.eventId).toBe('event-42');
  });

  it('rethrows IVS errors', async () => {
    const ivsSend = jest.fn().mockRejectedValue(new Error('IVS service error'));
    const ddbSend = jest.fn();
    await expect(
      provisionStreamChannel(
        makeIvsClientWith(ivsSend), makeDdbClient(ddbSend), makeEbClient(),
        'session-1', 'event-1'
      )
    ).rejects.toThrow('IVS service error');
    // DynamoDB should never be called if IVS fails
    expect(ddbSend).not.toHaveBeenCalled();
  });
});

// ─── markSessionLive ──────────────────────────────────────────────────────────

describe('markSessionLive', () => {
  it('calls DynamoDB UpdateCommand once', async () => {
    const ddbSend = jest.fn().mockResolvedValue({});
    await markSessionLive(
      makeDdbClient(ddbSend), makeEbClient(), 'session-1', 'event-1'
    );
    expect(ddbSend).toHaveBeenCalledTimes(1);
  });

  it('publishes a SessionWentLive event', async () => {
    const ddbSend = jest.fn().mockResolvedValue({});
    await markSessionLive(
      makeDdbClient(ddbSend), makeEbClient(), 'session-1', 'event-1'
    );
    expect(mockPublish).toHaveBeenCalledWith(
      expect.anything(), 'SessionWentLive', expect.any(Object)
    );
  });

  it('includes sessionId in the event detail', async () => {
    const ddbSend = jest.fn().mockResolvedValue({});
    await markSessionLive(
      makeDdbClient(ddbSend), makeEbClient(), 'session-77', 'event-1'
    );
    const detail = mockPublish.mock.calls[0][2];
    expect(detail.sessionId).toBe('session-77');
  });

  it('rethrows DynamoDB errors', async () => {
    const ddbSend = jest.fn().mockRejectedValue(new Error('DDB error'));
    await expect(
      markSessionLive(makeDdbClient(ddbSend), makeEbClient(), 's1', 'e1')
    ).rejects.toThrow('DDB error');
  });
});

// ─── stopStream ───────────────────────────────────────────────────────────────

describe('stopStream', () => {
  it('calls DynamoDB GetCommand then UpdateCommand', async () => {
    const ddbSend = jest.fn()
      .mockResolvedValueOnce({ Item: { streamInfo: { channelArn: 'arn:aws:ivs:123' } } })
      .mockResolvedValue({});
    const ivsSend = jest.fn().mockResolvedValue({});

    await stopStream(
      makeIvsClientWith(ivsSend), makeDdbClient(ddbSend), makeEbClient(),
      'session-1', 'event-1'
    );
    // First call is GetCommand, second is UpdateCommand
    expect(ddbSend).toHaveBeenCalledTimes(2);
  });

  it('calls IVS StopStreamCommand when channelArn is present', async () => {
    const ddbSend = jest.fn()
      .mockResolvedValueOnce({ Item: { streamInfo: { channelArn: 'arn:aws:ivs:us-east-1:123:channel/abc' } } })
      .mockResolvedValue({});
    const ivsSend = jest.fn().mockResolvedValue({});

    await stopStream(
      makeIvsClientWith(ivsSend), makeDdbClient(ddbSend), makeEbClient(),
      'session-1', 'event-1'
    );
    expect(ivsSend).toHaveBeenCalledTimes(1);
  });

  it('does not call IVS when no channelArn is stored', async () => {
    const ddbSend = jest.fn()
      .mockResolvedValueOnce({ Item: {} }) // no streamInfo
      .mockResolvedValue({});
    const ivsSend = jest.fn();

    await stopStream(
      makeIvsClientWith(ivsSend), makeDdbClient(ddbSend), makeEbClient(),
      'session-1', 'event-1'
    );
    expect(ivsSend).not.toHaveBeenCalled();
  });

  it('silently ignores ChannelNotBroadcasting from IVS', async () => {
    const ddbSend = jest.fn()
      .mockResolvedValueOnce({ Item: { streamInfo: { channelArn: 'arn:aws:ivs:123' } } })
      .mockResolvedValue({});
    const notBroadcasting = Object.assign(new Error('not broadcasting'), {
      name: 'ChannelNotBroadcasting',
    });
    const ivsSend = jest.fn().mockRejectedValue(notBroadcasting);

    await expect(
      stopStream(
        makeIvsClientWith(ivsSend), makeDdbClient(ddbSend), makeEbClient(),
        'session-1', 'event-1'
      )
    ).resolves.toBeUndefined();
  });

  it('rethrows non-ChannelNotBroadcasting IVS errors', async () => {
    const ddbSend = jest.fn()
      .mockResolvedValueOnce({ Item: { streamInfo: { channelArn: 'arn:aws:ivs:123' } } })
      .mockResolvedValue({});
    const ivsSend = jest.fn().mockRejectedValue(new Error('InternalServerException'));

    await expect(
      stopStream(
        makeIvsClientWith(ivsSend), makeDdbClient(ddbSend), makeEbClient(),
        'session-1', 'event-1'
      )
    ).rejects.toThrow('InternalServerException');
  });

  it('publishes a SessionEnded event', async () => {
    const ddbSend = jest.fn()
      .mockResolvedValueOnce({ Item: { streamInfo: { channelArn: 'arn:aws:ivs:123' } } })
      .mockResolvedValue({});
    const ivsSend = jest.fn().mockResolvedValue({});

    await stopStream(
      makeIvsClientWith(ivsSend), makeDdbClient(ddbSend), makeEbClient(),
      'session-1', 'event-1'
    );
    expect(mockPublish).toHaveBeenCalledWith(
      expect.anything(), 'SessionEnded', expect.any(Object)
    );
  });
});

// ─── deleteStreamChannel ──────────────────────────────────────────────────────

describe('deleteStreamChannel', () => {
  it('calls IVS DeleteChannelCommand with the correct ARN', async () => {
    const ddbSend = jest.fn().mockResolvedValueOnce({
      Item: { streamInfo: { channelArn: 'arn:aws:ivs:us-east-1:123:channel/del-me' } },
    });
    const ivsSend = jest.fn().mockResolvedValue({});

    await deleteStreamChannel(
      makeIvsClientWith(ivsSend), makeDdbClient(ddbSend), makeEbClient(),
      'session-1', 'event-1'
    );
    expect(ivsSend).toHaveBeenCalledTimes(1);
    const cmd = ivsSend.mock.calls[0][0];
    expect(cmd.input.arn).toBe('arn:aws:ivs:us-east-1:123:channel/del-me');
  });

  it('does nothing when session has no channelArn', async () => {
    const ddbSend = jest.fn().mockResolvedValueOnce({ Item: {} });
    const ivsSend = jest.fn();

    await deleteStreamChannel(
      makeIvsClientWith(ivsSend), makeDdbClient(ddbSend), makeEbClient(),
      'session-1', 'event-1'
    );
    expect(ivsSend).not.toHaveBeenCalled();
  });

  it('publishes a StreamChannelDeleted event', async () => {
    const ddbSend = jest.fn().mockResolvedValueOnce({
      Item: { streamInfo: { channelArn: 'arn:aws:ivs:us-east-1:123:channel/abc' } },
    });
    const ivsSend = jest.fn().mockResolvedValue({});

    await deleteStreamChannel(
      makeIvsClientWith(ivsSend), makeDdbClient(ddbSend), makeEbClient(),
      'session-1', 'event-1'
    );
    expect(mockPublish).toHaveBeenCalledWith(
      expect.anything(), 'StreamChannelDeleted', expect.any(Object)
    );
  });
});

// ─── getStreamHealth ──────────────────────────────────────────────────────────

describe('getStreamHealth', () => {
  it('returns health and viewerCount when stream is live', async () => {
    const ddbSend = jest.fn().mockResolvedValueOnce({
      Item: { streamInfo: { channelArn: 'arn:aws:ivs:123' } },
    });
    const ivsSend = jest.fn().mockResolvedValueOnce({
      stream: {
        health:      'HEALTHY',
        viewerCount: 42,
        startTime:   new Date('2024-08-01T09:05:00.000Z'),
      },
    });

    const result = await getStreamHealth(
      makeIvsClientWith(ivsSend), makeDdbClient(ddbSend),
      'session-1', 'event-1'
    );
    expect(result).not.toBeNull();
    expect(result!.health).toBe('HEALTHY');
    expect(result!.viewerCount).toBe(42);
  });

  it('returns null when no channelArn is stored on the session', async () => {
    const ddbSend = jest.fn().mockResolvedValueOnce({ Item: {} });
    const ivsSend = jest.fn();

    const result = await getStreamHealth(
      makeIvsClientWith(ivsSend), makeDdbClient(ddbSend),
      'session-1', 'event-1'
    );
    expect(result).toBeNull();
    expect(ivsSend).not.toHaveBeenCalled();
  });

  it('returns null when IVS throws ChannelNotBroadcasting', async () => {
    const ddbSend = jest.fn().mockResolvedValueOnce({
      Item: { streamInfo: { channelArn: 'arn:aws:ivs:123' } },
    });
    const notBroadcasting = Object.assign(new Error('offline'), {
      name: 'ChannelNotBroadcasting',
    });
    const ivsSend = jest.fn().mockRejectedValue(notBroadcasting);

    const result = await getStreamHealth(
      makeIvsClientWith(ivsSend), makeDdbClient(ddbSend),
      'session-1', 'event-1'
    );
    expect(result).toBeNull();
  });

  it('rethrows unexpected IVS errors', async () => {
    const ddbSend = jest.fn().mockResolvedValueOnce({
      Item: { streamInfo: { channelArn: 'arn:aws:ivs:123' } },
    });
    const ivsSend = jest.fn().mockRejectedValue(new Error('ServiceQuotaExceeded'));

    await expect(
      getStreamHealth(
        makeIvsClientWith(ivsSend), makeDdbClient(ddbSend),
        'session-1', 'event-1'
      )
    ).rejects.toThrow('ServiceQuotaExceeded');
  });

  it('returns null when IVS stream property is missing from response', async () => {
    const ddbSend = jest.fn().mockResolvedValueOnce({
      Item: { streamInfo: { channelArn: 'arn:aws:ivs:123' } },
    });
    const ivsSend = jest.fn().mockResolvedValueOnce({ stream: undefined });

    const result = await getStreamHealth(
      makeIvsClientWith(ivsSend), makeDdbClient(ddbSend),
      'session-1', 'event-1'
    );
    expect(result).toBeNull();
  });
});