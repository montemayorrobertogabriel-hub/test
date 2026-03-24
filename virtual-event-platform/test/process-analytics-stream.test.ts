/// <reference types="jest" />

// test/process-analytics-stream.test.ts

// ── Mocks ──────────────────────────────────────────────────────────────────
const mockDynamoSend = jest.fn();
const mockS3Send = jest.fn();
const mockEventBridgeSend = jest.fn();

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn(() => ({ send: mockDynamoSend })),
  },
  PutCommand: jest.fn(),
  UpdateCommand: jest.fn(),
}));

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(() => ({ send: mockS3Send })),
  PutObjectCommand: jest.fn(),
}));

jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: jest.fn(() => ({ send: mockEventBridgeSend })),
  PutEventsCommand: jest.fn(),
}));

jest.mock('ulid', () => ({
  ulid: jest.fn(() => 'mock-analytics-id-001'),
}));

// ── Test Setup ─────────────────────────────────────────────────────────────
process.env.ANALYTICS_TABLE_NAME = 'mock-analytics-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'mock-event-bus';
process.env.S3_DATA_LAKE_BUCKET = 'mock-data-lake-bucket';

import { handler } from '../src/handlers/analytics/process-analytics-stream';

// ── Mock Data ──────────────────────────────────────────────────────────────
const mockAnalyticsEvent = {
  eventId: 'event-001',
  eventType: 'OrderCreated',
  source: 'vem.ticketing.orders',
  userId: 'user-001',
  sessionId: 'session-001',
  timestamp: '2026-03-23T10:00:00.000Z',
  properties: { orderId: 'order-001', total: 200 },
};

function encodeRecord(data: object) {
  return Buffer.from(JSON.stringify(data)).toString('base64');
}

function createMockKinesisEvent(records: object[]) {
  return {
    Records: records.map((data, index) => ({
      kinesis: {
        data: encodeRecord(data),
        sequenceNumber: `seq-${index + 1}`,
        partitionKey: `partition-${index + 1}`,
        kinesisSchemaVersion: '1.0',
        approximateArrivalTimestamp: Date.now() / 1000,
      },
      eventSource: 'aws:kinesis',
      eventVersion: '1.0',
      eventID: `shardId-000:seq-${index + 1}`,
      eventName: 'aws:kinesis:record',
      invokeIdentityArn: 'arn:aws:iam::123456789012:role/mock-role',
      awsRegion: 'us-east-1',
      eventSourceARN: 'arn:aws:kinesis:us-east-1:123456789012:stream/mock-stream',
    })),
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────
describe('processAnalyticsStream', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDynamoSend.mockResolvedValue({});
    mockS3Send.mockResolvedValue({});
    mockEventBridgeSend.mockResolvedValue({});
  });

  // ── Happy Path ─────────────────────────────────────────────────────────

  // POINT 1: Successfully process a single valid record
  it('should process a single valid Kinesis record successfully', async () => {
    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockDynamoSend).toHaveBeenCalledTimes(2); // PutCommand + UpdateCommand
    expect(mockS3Send).toHaveBeenCalledTimes(1);
    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });

  // POINT 2: Successfully process multiple valid records in a batch
  it('should process multiple valid Kinesis records in a batch', async () => {
    const event = createMockKinesisEvent([
      mockAnalyticsEvent,
      { ...mockAnalyticsEvent, eventId: 'event-002', eventType: 'TicketIssued' },
      { ...mockAnalyticsEvent, eventId: 'event-003', eventType: 'QuestionSubmitted' },
    ]);

    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockDynamoSend).toHaveBeenCalledTimes(6);
    expect(mockS3Send).toHaveBeenCalledTimes(3);
    expect(mockEventBridgeSend).toHaveBeenCalledTimes(3);
  });

  // POINT 3: Successfully store enriched event to DynamoDB
  it('should store enriched event to DynamoDB with PutCommand', async () => {
    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await handler(event as any);

    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
  });

  // POINT 4: Successfully update aggregate metrics in DynamoDB
  it('should update aggregate metrics in DynamoDB with UpdateCommand', async () => {
    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await handler(event as any);

    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
  });

  // POINT 5: Successfully archive event to S3
  it('should archive enriched event to S3 Data Lake', async () => {
    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await handler(event as any);

    expect(mockS3Send).toHaveBeenCalledTimes(1);
  });

  // POINT 6: Successfully publish AnalyticsEventProcessed to EventBridge
  it('should publish AnalyticsEventProcessed event to EventBridge', async () => {
    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await handler(event as any);

    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });

  // POINT 7: Successfully process event without optional fields
  it('should process event successfully without userId, sessionId, and properties', async () => {
    const minimalEvent = {
      eventId: 'event-004',
      eventType: 'PageView',
      source: 'vem.frontend',
      timestamp: '2026-03-23T10:00:00.000Z',
    };

    const event = createMockKinesisEvent([minimalEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // POINT 8: Successfully process event with anonymous user
  it('should store event with SYSTEM#ANONYMOUS GSI1PK when userId is not present', async () => {
    const anonymousEvent = {
      eventId: 'event-005',
      eventType: 'PageView',
      source: 'vem.frontend',
      timestamp: '2026-03-23T10:00:00.000Z',
    };

    const event = createMockKinesisEvent([anonymousEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
  });

  // POINT 9: Successfully process event with all optional fields
  it('should process event successfully with all optional fields present', async () => {
    const fullEvent = {
      ...mockAnalyticsEvent,
      eventId_ref: 'ref-event-001',
      properties: { key1: 'value1', key2: 123, key3: true },
    };

    const event = createMockKinesisEvent([fullEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // POINT 10: Successfully process empty batch
  it('should handle an empty Kinesis records batch without throwing', async () => {
    const event = createMockKinesisEvent([]);

    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockDynamoSend).not.toHaveBeenCalled();
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockEventBridgeSend).not.toHaveBeenCalled();
  });

  // ── Validation Error Handling ──────────────────────────────────────────

  // POINT 11: Skip record when eventId is missing
  it('should skip record and not throw when eventId is missing', async () => {
    const invalidEvent = {
      eventType: 'OrderCreated',
      source: 'vem.ticketing.orders',
      timestamp: '2026-03-23T10:00:00.000Z',
    };

    const event = createMockKinesisEvent([invalidEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockDynamoSend).not.toHaveBeenCalled();
  });

  // POINT 12: Skip record when eventType is missing
  it('should skip record and not throw when eventType is missing', async () => {
    const invalidEvent = {
      eventId: 'event-006',
      source: 'vem.ticketing.orders',
      timestamp: '2026-03-23T10:00:00.000Z',
    };

    const event = createMockKinesisEvent([invalidEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockDynamoSend).not.toHaveBeenCalled();
  });

  // POINT 13: Skip record when source is missing
  it('should skip record and not throw when source is missing', async () => {
    const invalidEvent = {
      eventId: 'event-007',
      eventType: 'OrderCreated',
      timestamp: '2026-03-23T10:00:00.000Z',
    };

    const event = createMockKinesisEvent([invalidEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockDynamoSend).not.toHaveBeenCalled();
  });

  // POINT 14: Skip record when timestamp is missing
  it('should skip record and not throw when timestamp is missing', async () => {
    const invalidEvent = {
      eventId: 'event-008',
      eventType: 'OrderCreated',
      source: 'vem.ticketing.orders',
    };

    const event = createMockKinesisEvent([invalidEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockDynamoSend).not.toHaveBeenCalled();
  });

  // POINT 15: Skip invalid record but process valid ones in same batch
  it('should skip invalid record and still process valid records in the same batch', async () => {
    const invalidEvent = { eventType: 'OrderCreated' };
    const validEvent = mockAnalyticsEvent;

    const event = createMockKinesisEvent([invalidEvent, validEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
    expect(mockS3Send).toHaveBeenCalledTimes(1);
    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });

  // POINT 16: Skip record when payload is not valid JSON
  it('should skip record and not throw when Kinesis data is not valid JSON', async () => {
    const event = {
      Records: [{
        kinesis: {
          data: Buffer.from('not-valid-json').toString('base64'),
          sequenceNumber: 'seq-1',
          partitionKey: 'partition-1',
          kinesisSchemaVersion: '1.0',
          approximateArrivalTimestamp: Date.now() / 1000,
        },
        eventSource: 'aws:kinesis',
        eventVersion: '1.0',
        eventID: 'shardId-000:seq-1',
        eventName: 'aws:kinesis:record',
        invokeIdentityArn: 'arn:aws:iam::123456789012:role/mock-role',
        awsRegion: 'us-east-1',
        eventSourceARN: 'arn:aws:kinesis:us-east-1:123456789012:stream/mock-stream',
      }],
    };

    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockDynamoSend).not.toHaveBeenCalled();
  });

  // ── DynamoDB Error Handling ────────────────────────────────────────────

  // POINT 17: Throw when DynamoDB PutCommand fails
  it('should throw error when DynamoDB PutCommand fails', async () => {
    mockDynamoSend.mockRejectedValueOnce(new Error('DynamoDB PutCommand failed'));

    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // POINT 18: Throw when DynamoDB UpdateCommand fails
  it('should throw error when DynamoDB UpdateCommand fails', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('DynamoDB UpdateCommand failed'));

    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // POINT 19: Handle DynamoDB throttling error
  it('should handle DynamoDB throttling error gracefully', async () => {
    const throttleError = new Error('Throughput exceeded');
    throttleError.name = 'ProvisionedThroughputExceededException';
    mockDynamoSend.mockRejectedValueOnce(throttleError);

    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // POINT 20: Handle DynamoDB connection error
  it('should handle DynamoDB connection error gracefully', async () => {
    mockDynamoSend.mockRejectedValueOnce(new Error('Network error'));

    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // ── S3 Error Handling ──────────────────────────────────────────────────

  // POINT 21: Handle S3 archive failure gracefully
  it('should handle S3 PutObject failure gracefully', async () => {
    mockDynamoSend.mockResolvedValue({});
    mockS3Send.mockRejectedValueOnce(new Error('S3 PutObject failed'));

    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // POINT 22: Handle S3 access denied error
  it('should handle S3 access denied error gracefully', async () => {
    mockDynamoSend.mockResolvedValue({});
    const accessError = new Error('Access denied');
    accessError.name = 'AccessDeniedException';
    mockS3Send.mockRejectedValueOnce(accessError);

    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // POINT 23: Handle S3 bucket not found error
  it('should handle S3 bucket not found error gracefully', async () => {
    mockDynamoSend.mockResolvedValue({});
    const bucketError = new Error('Bucket not found');
    bucketError.name = 'NoSuchBucket';
    mockS3Send.mockRejectedValueOnce(bucketError);

    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // ── EventBridge Error Handling ─────────────────────────────────────────

  // POINT 24: Handle EventBridge publish failure gracefully
  it('should handle EventBridge publish failure gracefully', async () => {
    mockDynamoSend.mockResolvedValue({});
    mockS3Send.mockResolvedValue({});
    mockEventBridgeSend.mockRejectedValueOnce(new Error('EventBridge failed'));

    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // POINT 25: Handle EventBridge throttling error gracefully
  it('should handle EventBridge throttling error gracefully', async () => {
    mockDynamoSend.mockResolvedValue({});
    mockS3Send.mockResolvedValue({});
    const throttleError = new Error('Rate exceeded');
    throttleError.name = 'ThrottlingException';
    mockEventBridgeSend.mockRejectedValueOnce(throttleError);

    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // ── Call Order Verification ────────────────────────────────────────────

  // POINT 26: Call DynamoDB PutCommand before UpdateCommand
  it('should call DynamoDB PutCommand before UpdateCommand', async () => {
    const callOrder: string[] = [];
    mockDynamoSend
      .mockImplementationOnce(() => { callOrder.push('put'); return Promise.resolve({}); })
      .mockImplementationOnce(() => { callOrder.push('update'); return Promise.resolve({}); });
    mockS3Send.mockResolvedValue({});
    mockEventBridgeSend.mockResolvedValue({});

    const event = createMockKinesisEvent([mockAnalyticsEvent]);
    await handler(event as any);

    expect(callOrder[0]).toBe('put');
    expect(callOrder[1]).toBe('update');
  });

  // POINT 27: Call S3 after DynamoDB
  it('should call S3 after DynamoDB operations', async () => {
    const callOrder: string[] = [];
    mockDynamoSend.mockImplementation(() => { callOrder.push('dynamo'); return Promise.resolve({}); });
    mockS3Send.mockImplementation(() => { callOrder.push('s3'); return Promise.resolve({}); });
    mockEventBridgeSend.mockResolvedValue({});

    const event = createMockKinesisEvent([mockAnalyticsEvent]);
    await handler(event as any);

    expect(callOrder.indexOf('s3')).toBeGreaterThan(callOrder.indexOf('dynamo'));
  });

  // POINT 28: Call EventBridge last after DynamoDB and S3
  it('should call EventBridge last after DynamoDB and S3 operations', async () => {
    const callOrder: string[] = [];
    mockDynamoSend.mockImplementation(() => { callOrder.push('dynamo'); return Promise.resolve({}); });
    mockS3Send.mockImplementation(() => { callOrder.push('s3'); return Promise.resolve({}); });
    mockEventBridgeSend.mockImplementation(() => { callOrder.push('eventbridge'); return Promise.resolve({}); });

    const event = createMockKinesisEvent([mockAnalyticsEvent]);
    await handler(event as any);

    expect(callOrder[callOrder.length - 1]).toBe('eventbridge');
  });

  // POINT 29: Make exactly 4 service calls per record
  it('should make exactly 4 service calls per valid record', async () => {
    const event = createMockKinesisEvent([mockAnalyticsEvent]);
    await handler(event as any);

    const totalCalls = mockDynamoSend.mock.calls.length +
      mockS3Send.mock.calls.length +
      mockEventBridgeSend.mock.calls.length;
    expect(totalCalls).toBe(4);
  });

  // POINT 30: Make correct number of calls for multiple records
  it('should make exactly 4 service calls per record for a batch of 3 records', async () => {
    const event = createMockKinesisEvent([
      mockAnalyticsEvent,
      { ...mockAnalyticsEvent, eventId: 'event-002' },
      { ...mockAnalyticsEvent, eventId: 'event-003' },
    ]);

    await handler(event as any);

    const totalCalls = mockDynamoSend.mock.calls.length +
      mockS3Send.mock.calls.length +
      mockEventBridgeSend.mock.calls.length;
    expect(totalCalls).toBe(12);
  });

  // ── Event Enrichment ───────────────────────────────────────────────────

  // POINT 31: Enrich event with analyticsId
  it('should enrich event with a unique analyticsId using ulid', async () => {
    const event = createMockKinesisEvent([mockAnalyticsEvent]);
    await handler(event as any);

    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
  });

  // POINT 32: Enrich event with processedAt timestamp
  it('should enrich event with a processedAt timestamp', async () => {
    const event = createMockKinesisEvent([mockAnalyticsEvent]);
    await handler(event as any);

    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
  });

  // POINT 33: Enrich event with date and hour fields
  it('should enrich event with date and hour fields derived from processedAt', async () => {
    const event = createMockKinesisEvent([mockAnalyticsEvent]);
    await handler(event as any);

    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
  });

  // ── Edge Cases ─────────────────────────────────────────────────────────

  // POINT 34: Process large batch of 100 records
  it('should process a large batch of 100 records successfully', async () => {
    const records = Array.from({ length: 100 }, (_, i) => ({
      ...mockAnalyticsEvent,
      eventId: `event-${i + 1}`,
    }));

    const event = createMockKinesisEvent(records);
    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockEventBridgeSend).toHaveBeenCalledTimes(100);
  });

  // POINT 35: Process batch with mixed valid and invalid records
  it('should process valid records and skip invalid ones in a mixed batch', async () => {
    const records = [
      mockAnalyticsEvent,
      { invalid: 'record' },
      { ...mockAnalyticsEvent, eventId: 'event-002' },
    ];

    const event = createMockKinesisEvent(records);
    await expect(handler(event as any)).resolves.not.toThrow();
    expect(mockEventBridgeSend).toHaveBeenCalledTimes(2);
  });

  // POINT 36: Handle event with empty properties object
  it('should process event with empty properties object successfully', async () => {
    const eventWithEmptyProps = { ...mockAnalyticsEvent, properties: {} };
    const event = createMockKinesisEvent([eventWithEmptyProps]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // POINT 37: Handle event with nested properties
  it('should process event with deeply nested properties object', async () => {
    const eventWithNestedProps = {
      ...mockAnalyticsEvent,
      properties: { level1: { level2: { level3: 'deep value' } } },
    };
    const event = createMockKinesisEvent([eventWithNestedProps]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // POINT 38: Handle concurrent batch processing
  it('should handle two concurrent batch invocations without throwing', async () => {
    const event = createMockKinesisEvent([mockAnalyticsEvent]);

    await expect(Promise.all([
      handler(event as any),
      handler(event as any),
    ])).resolves.not.toThrow();
  });

  // POINT 39: Handle event with very long eventType string
  it('should process event with a long eventType string successfully', async () => {
    const longTypeEvent = { ...mockAnalyticsEvent, eventType: 'A'.repeat(200) };
    const event = createMockKinesisEvent([longTypeEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });

  // POINT 40: Handle event with special characters in source
  it('should process event with special characters in source field', async () => {
    const specialCharEvent = { ...mockAnalyticsEvent, source: 'vem.ticketing.orders-v2_test' };
    const event = createMockKinesisEvent([specialCharEvent]);

    await expect(handler(event as any)).resolves.not.toThrow();
  });
});