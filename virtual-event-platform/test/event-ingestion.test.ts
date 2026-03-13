import { describe, it, expect, beforeEach } from '@jest/globals';
import { EventBridgeEvent, Context } from 'aws-lambda';
import { KinesisClient, PutRecordCommand } from '@aws-sdk/client-kinesis';
import { mockClient } from 'aws-sdk-client-mock';

const kinesisMock = mockClient(KinesisClient);

const FAKE_CONTEXT = {} as Context;

import { handler, kinesisClient } from '../src/handlers/analytics/event-ingestion';

const invoke = (event: EventBridgeEvent<string, Record<string, unknown>>) =>
  handler(event, FAKE_CONTEXT, () => {}) as Promise<void>;

beforeEach(() => {
  kinesisMock.reset();
  kinesisMock.on(PutRecordCommand).resolves({ ShardId: 'shardId-000', SequenceNumber: '1' });
  process.env.KINESIS_STREAM_NAME = 'vem-analytics-stream-test';
  process.env.ENVIRONMENT = 'test';
});

function makeEvent(
  overrides: Partial<EventBridgeEvent<string, Record<string, unknown>>> = {}
): EventBridgeEvent<string, Record<string, unknown>> {
  return {
    id: 'evt-001',
    version: '0',
    account: '123456789012',
    region: 'ap-southeast-1',
    time: '2026-03-12T10:00:00Z',
    source: 'vem.orders',
    'detail-type': 'OrderCreated',
    resources: [],
    detail: {
      orderId: 'order-abc',
      eventId: 'event-xyz',
      userId: 'user-123',
      amount: 100,
    },
    ...overrides,
  };
}

function getCapturedRecord(): Record<string, unknown> {
  const call = kinesisMock.calls()[0];
  const input = (call.args[0] as PutRecordCommand).input;
  return JSON.parse(Buffer.from(input.Data as Uint8Array).toString('utf-8'));
}

describe('event-ingestion handler', () => {
  describe('happy path', () => {
    it('sends a record to Kinesis for a well-formed event', async () => {
      await invoke(makeEvent());
      expect(kinesisMock.calls()).toHaveLength(1);
    });

    it('maps EventBridge fields to the correct AnalyticsRecord shape', async () => {
      await invoke(makeEvent());
      expect(getCapturedRecord()).toMatchObject({
        event_id: 'evt-001',
        event_type: 'OrderCreated',
        source: 'vem.orders',
        timestamp: '2026-03-12T10:00:00Z',
        user_id: 'user-123',
        event_context_id: 'event-xyz',
        environment: 'test',
      });
    });

    it('puts the record to the correct stream name', async () => {
      await invoke(makeEvent());
      const input = (kinesisMock.calls()[0].args[0] as PutRecordCommand).input;
      expect(input.StreamName).toBe('vem-analytics-stream-test');
    });

    it('uses event_context_id as the partition key when available', async () => {
      await invoke(makeEvent());
      const input = (kinesisMock.calls()[0].args[0] as PutRecordCommand).input;
      expect(input.PartitionKey).toBe('event-xyz');
    });

    it('falls back to event_id as the partition key when eventId is absent', async () => {
      await invoke(makeEvent({ detail: { orderId: 'order-abc' } }));
      const input = (kinesisMock.calls()[0].args[0] as PutRecordCommand).input;
      expect(input.PartitionKey).toBe('evt-001');
    });

    it('serialises the full detail payload into the detail field', async () => {
      await invoke(makeEvent());
      expect(JSON.parse(getCapturedRecord().detail as string)).toMatchObject({
        orderId: 'order-abc',
        eventId: 'event-xyz',
        userId: 'user-123',
        amount: 100,
      });
    });

    it('populates metadata with account, region, and environment', async () => {
      await invoke(makeEvent());
      expect(getCapturedRecord().metadata).toEqual({
        account: '123456789012',
        region: 'ap-southeast-1',
        environment: 'test',
      });
    });

    it('sets ingested_at to a valid ISO string', async () => {
      await invoke(makeEvent());
      const record = getCapturedRecord();
      expect(new Date(record.ingested_at as string).toISOString()).toBe(record.ingested_at);
    });
  });

  describe('field extraction', () => {
    it('extracts user_id from attendeeId when userId is absent', async () => {
      await invoke(makeEvent({ detail: { eventId: 'event-xyz', attendeeId: 'attendee-456' } }));
      expect(getCapturedRecord().user_id).toBe('attendee-456');
    });

    it('extracts user_id from exhibitorId as a fallback', async () => {
      await invoke(makeEvent({ detail: { eventId: 'event-xyz', exhibitorId: 'exhibitor-789' } }));
      expect(getCapturedRecord().user_id).toBe('exhibitor-789');
    });

    it('extracts session_id from sessionId', async () => {
      await invoke(makeEvent({ detail: { sessionId: 'session-001', eventId: 'event-xyz' } }));
      expect(getCapturedRecord().session_id).toBe('session-001');
    });

    it('extracts booth_id from boothId', async () => {
      await invoke(makeEvent({ detail: { boothId: 'booth-001', eventId: 'event-xyz' } }));
      expect(getCapturedRecord().booth_id).toBe('booth-001');
    });

    it('extracts event_context_id from event_id snake_case key', async () => {
      await invoke(makeEvent({ detail: { event_id: 'event-snake-001' } }));
      expect(getCapturedRecord().event_context_id).toBe('event-snake-001');
    });

    it('leaves optional fields undefined when not present in detail', async () => {
      await invoke(makeEvent({ detail: {} }));
      const record = getCapturedRecord();
      expect(record.user_id).toBeUndefined();
      expect(record.session_id).toBeUndefined();
      expect(record.booth_id).toBeUndefined();
      expect(record.event_context_id).toBeUndefined();
    });

    it('ignores a detail key whose value is an empty string', async () => {
      await invoke(makeEvent({ detail: { userId: '' } }));
      expect(getCapturedRecord().user_id).toBeUndefined();
    });

    it('ignores a detail key whose value is not a string', async () => {
      await invoke(makeEvent({ detail: { userId: 42 } }));
      expect(getCapturedRecord().user_id).toBeUndefined();
    });
  });

  describe('error handling', () => {
    it('propagates Kinesis errors so Lambda retries the event', async () => {
      kinesisMock.reset();
      kinesisMock.on(PutRecordCommand).rejects(new Error('Kinesis throttled'));
      await expect(invoke(makeEvent())).rejects.toThrow('Kinesis throttled');
    });
  });
});
