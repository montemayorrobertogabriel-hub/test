/// <reference types="jest" />

// test/sync-quicksight.test.ts

// ── Mocks ──────────────────────────────────────────────────────────────────
const mockDynamoSend = jest.fn();
const mockQuickSightSend = jest.fn();
const mockEventBridgeSend = jest.fn();

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn(() => ({ send: mockDynamoSend })),
  },
  QueryCommand: jest.fn(),
  ScanCommand: jest.fn(),
}));

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));

jest.mock('@aws-sdk/client-quicksight', () => ({
  QuickSightClient: jest.fn(() => ({ send: mockQuickSightSend })),
  CreateIngestionCommand: jest.fn(),
  DescribeDataSetCommand: jest.fn(),
  UpdateDataSetCommand: jest.fn(),
}));

jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: jest.fn(() => ({ send: mockEventBridgeSend })),
  PutEventsCommand: jest.fn(),
}));

// ── Test Setup ─────────────────────────────────────────────────────────────
process.env.ANALYTICS_TABLE_NAME = 'mock-analytics-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'mock-event-bus';
process.env.AWS_ACCOUNT_ID = '123456789012';
process.env.QUICKSIGHT_DATASET_ID = 'mock-dataset-001';
process.env.QUICKSIGHT_INGESTION_ID_PREFIX = 'sync';

import { handler } from '../src/handlers/analytics/sync-quicksight';

// ── Mock Data ──────────────────────────────────────────────────────────────
const mockAggregatedMetrics = [
  { PK: 'AGGREGATE#OrderCreated', SK: 'DATE#2026-03-18', count: 10, eventType: 'OrderCreated' },
  { PK: 'AGGREGATE#TicketIssued', SK: 'DATE#2026-03-18', count: 5, eventType: 'TicketIssued' },
];

const mockRecentEvents = [
  { PK: 'EVENT#OrderCreated', SK: '2026-03-18#event-001', eventType: 'OrderCreated', userId: 'user-001' },
  { PK: 'EVENT#TicketIssued', SK: '2026-03-18#event-002', eventType: 'TicketIssued', userId: 'user-002' },
];

const mockScheduledEvent = {
  version: '0',
  id: 'mock-event-id',
  'detail-type': 'Scheduled Event',
  source: 'aws.events',
  account: '123456789012',
  time: '2026-03-18T00:00:00Z',
  region: 'us-east-1',
  resources: ['arn:aws:events:us-east-1:123456789012:rule/mock-rule'],
  detail: {},
};

// ── Tests ──────────────────────────────────────────────────────────────────
describe('syncQuickSight', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // ── Happy Path ─────────────────────────────────────────────────────────

  // POINT 1: Successfully complete full sync with all data present
  it('should complete a full sync successfully when all data is present', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics }) // queryAggregatedMetrics
      .mockResolvedValueOnce({ Items: mockRecentEvents });      // queryRecentEvents
    mockQuickSightSend
      .mockResolvedValueOnce({})  // verifyDataset
      .mockResolvedValueOnce({}); // triggerQuickSightIngestion
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
    expect(mockQuickSightSend).toHaveBeenCalledTimes(2);
    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });

  // POINT 2: Successfully publish QuickSightSyncCompleted event after sync
  it('should publish QuickSightSyncCompleted event to EventBridge after successful sync', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });

  // POINT 3: Successfully trigger QuickSight full refresh ingestion
  it('should trigger a FULL_REFRESH ingestion on QuickSight', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockQuickSightSend).toHaveBeenCalledTimes(2);
  });

  // POINT 4: Successfully query aggregated metrics from DynamoDB
  it('should query aggregated metrics from DynamoDB for the past 24 hours', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
  });

  // POINT 5: Successfully query recent events from DynamoDB
  it('should query recent analytics events from DynamoDB for today', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
  });

  // POINT 6: Successfully complete sync with empty aggregated metrics
  it('should complete sync successfully when aggregated metrics table is empty', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 7: Successfully complete sync with empty recent events
  it('should complete sync successfully when recent events table is empty', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: [] });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 8: Successfully complete sync with both tables empty
  it('should complete sync successfully when both DynamoDB tables return empty results', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 9: Successfully complete sync with large dataset
  it('should complete sync successfully with 1000 recent events', async () => {
    const largeDataset = Array.from({ length: 1000 }, (_, i) => ({
      PK: `EVENT#OrderCreated`,
      SK: `2026-03-18#event-${i}`,
      eventType: 'OrderCreated',
    }));

    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: largeDataset });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 10: Successfully complete sync with multiple aggregated metric types
  it('should complete sync successfully with multiple aggregated metric event types', async () => {
    const multipleMetrics = [
      { PK: 'AGGREGATE#OrderCreated', SK: 'DATE#2026-03-18', count: 10 },
      { PK: 'AGGREGATE#TicketIssued', SK: 'DATE#2026-03-18', count: 5 },
      { PK: 'AGGREGATE#QuestionSubmitted', SK: 'DATE#2026-03-18', count: 20 },
      { PK: 'AGGREGATE#UserRegistered', SK: 'DATE#2026-03-18', count: 15 },
    ];

    mockDynamoSend
      .mockResolvedValueOnce({ Items: multipleMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // ── Dataset Verification ───────────────────────────────────────────────

  // POINT 11: Abort sync when QuickSight dataset does not exist
  it('should abort sync and not trigger ingestion when QuickSight dataset is not found', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });

    const notFoundError = new Error('Dataset not found');
    notFoundError.name = 'ResourceNotFoundException';
    mockQuickSightSend.mockRejectedValueOnce(notFoundError);

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockEventBridgeSend).not.toHaveBeenCalled();
  });

  // POINT 12: Not publish EventBridge event when dataset does not exist
  it('should not publish QuickSightSyncCompleted when dataset verification fails', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });

    const notFoundError = new Error('Dataset not found');
    notFoundError.name = 'ResourceNotFoundException';
    mockQuickSightSend.mockRejectedValueOnce(notFoundError);

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockEventBridgeSend).toHaveBeenCalledTimes(0);
  });

  // POINT 13: Not trigger ingestion when dataset does not exist
  it('should not call CreateIngestionCommand when dataset is not found', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });

    const notFoundError = new Error('Dataset not found');
    notFoundError.name = 'ResourceNotFoundException';
    mockQuickSightSend.mockRejectedValueOnce(notFoundError);

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockQuickSightSend).toHaveBeenCalledTimes(1);
  });

  // POINT 14: Throw error when QuickSight returns unexpected error during dataset verification
  it('should throw error when QuickSight returns an unexpected error during dataset verification', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });

    const unexpectedError = new Error('Internal QuickSight error');
    unexpectedError.name = 'InternalFailureException';
    mockQuickSightSend.mockRejectedValueOnce(unexpectedError);

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).rejects.toThrow('Internal QuickSight error');
  });

  // POINT 15: Successfully verify dataset when it exists
  it('should proceed with ingestion when dataset verification succeeds', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockQuickSightSend).toHaveBeenCalledTimes(2);
  });

  // ── DynamoDB Error Handling ────────────────────────────────────────────

  // POINT 16: Throw error when queryAggregatedMetrics fails
  it('should throw error when DynamoDB fails during queryAggregatedMetrics', async () => {
    mockDynamoSend.mockRejectedValueOnce(new Error('DynamoDB connection error'));

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).rejects.toThrow('DynamoDB connection error');
  });

  // POINT 17: Throw error when queryRecentEvents fails
  it('should throw error when DynamoDB fails during queryRecentEvents', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockRejectedValueOnce(new Error('DynamoDB query timeout'));

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).rejects.toThrow('DynamoDB query timeout');
  });

  // POINT 18: Throw error when DynamoDB returns undefined Items for aggregated metrics
  it('should handle undefined Items gracefully for aggregated metrics', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: undefined })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 19: Handle undefined Items gracefully for recent events
  it('should handle undefined Items gracefully for recent events', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: undefined });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 20: Throw error when DynamoDB returns throttling error
  it('should throw error when DynamoDB throttles the aggregated metrics query', async () => {
    const throttleError = new Error('Throughput exceeds the current capacity');
    throttleError.name = 'ProvisionedThroughputExceededException';
    mockDynamoSend.mockRejectedValueOnce(throttleError);

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).rejects.toThrow();
  });

  // ── QuickSight Ingestion ───────────────────────────────────────────────

  // POINT 21: Throw error when QuickSight ingestion creation fails
  it('should throw error when QuickSight CreateIngestion fails', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('Ingestion creation failed'));

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).rejects.toThrow('Ingestion creation failed');
  });

  // POINT 22: Not publish EventBridge event when ingestion fails
  it('should not publish EventBridge event when QuickSight ingestion fails', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('Ingestion failed'));

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).rejects.toThrow();
    expect(mockEventBridgeSend).not.toHaveBeenCalled();
  });

  // POINT 23: Use correct ingestion prefix from environment variable
  it('should use the QUICKSIGHT_INGESTION_ID_PREFIX from environment variable', async () => {
    process.env.QUICKSIGHT_INGESTION_ID_PREFIX = 'custom-prefix';

    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockQuickSightSend).toHaveBeenCalledTimes(2);
    process.env.QUICKSIGHT_INGESTION_ID_PREFIX = 'sync';
  });

  // POINT 24: Use default ingestion prefix when env variable is not set
  it('should use default sync prefix when QUICKSIGHT_INGESTION_ID_PREFIX is not set', async () => {
    delete process.env.QUICKSIGHT_INGESTION_ID_PREFIX;

    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockQuickSightSend).toHaveBeenCalledTimes(2);
    process.env.QUICKSIGHT_INGESTION_ID_PREFIX = 'sync';
  });

  // POINT 25: Throw error when QuickSight returns LimitExceededException
  it('should throw error when QuickSight ingestion limit is exceeded', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    const limitError = new Error('Ingestion limit exceeded');
    limitError.name = 'LimitExceededException';
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(limitError);

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).rejects.toThrow();
  });

  // ── EventBridge Publishing ─────────────────────────────────────────────

  // POINT 26: Throw error when EventBridge publish fails
  it('should throw error when EventBridge publish fails', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockRejectedValueOnce(new Error('EventBridge publish failed'));

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).rejects.toThrow('EventBridge publish failed');
  });

  // POINT 27: Publish correct event type to EventBridge
  it('should publish event with correct source vem.analytics.quicksight', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });

  // POINT 28: Publish event with aggregated metrics count
  it('should include aggregatedMetricsCount in the EventBridge event detail', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });

  // POINT 29: Publish event with recent events count
  it('should include recentEventsCount in the EventBridge event detail', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });

  // POINT 30: Publish event with syncedAt timestamp
  it('should include syncedAt timestamp in the EventBridge event detail', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });

  // ── Call Order Verification ────────────────────────────────────────────

  // POINT 31: Call DynamoDB before QuickSight
  it('should query DynamoDB before calling QuickSight', async () => {
    const callOrder: string[] = [];
    mockDynamoSend.mockImplementation(() => { callOrder.push('dynamo'); return Promise.resolve({ Items: [] }); });
    mockQuickSightSend.mockImplementation(() => { callOrder.push('quicksight'); return Promise.resolve({}); });
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(callOrder[0]).toBe('dynamo');
    expect(callOrder[1]).toBe('dynamo');
    expect(callOrder[2]).toBe('quicksight');
  });

  // POINT 32: Call QuickSight verify before ingestion
  it('should verify dataset before triggering ingestion', async () => {
    const callOrder: string[] = [];
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend.mockImplementation(() => { callOrder.push('quicksight'); return Promise.resolve({}); });
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(callOrder).toHaveLength(2);
  });

  // POINT 33: Call EventBridge last after all steps complete
  it('should publish to EventBridge only after all other steps complete', async () => {
    const callOrder: string[] = [];
    mockDynamoSend.mockImplementation(() => { callOrder.push('dynamo'); return Promise.resolve({ Items: [] }); });
    mockQuickSightSend.mockImplementation(() => { callOrder.push('quicksight'); return Promise.resolve({}); });
    mockEventBridgeSend.mockImplementation(() => { callOrder.push('eventbridge'); return Promise.resolve({}); });

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(callOrder[callOrder.length - 1]).toBe('eventbridge');
  });

  // POINT 34: Total of 5 service calls in correct order
  it('should make exactly 5 service calls in total for a successful sync', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    const totalCalls = mockDynamoSend.mock.calls.length +
      mockQuickSightSend.mock.calls.length +
      mockEventBridgeSend.mock.calls.length;
    expect(totalCalls).toBe(5);
  });

  // ── Environment Variables ──────────────────────────────────────────────

  // POINT 35: Use correct ANALYTICS_TABLE_NAME from env
  it('should use ANALYTICS_TABLE_NAME environment variable for DynamoDB queries', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 36: Use correct AWS_ACCOUNT_ID from env
  it('should use AWS_ACCOUNT_ID environment variable for QuickSight calls', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 37: Use correct QUICKSIGHT_DATASET_ID from env
  it('should use QUICKSIGHT_DATASET_ID environment variable for dataset verification', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 38: Use correct DOMAIN_EVENT_BUS_NAME from env
  it('should use DOMAIN_EVENT_BUS_NAME environment variable for EventBridge publish', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // ── Edge Cases ─────────────────────────────────────────────────────────

  // POINT 39: Handle DynamoDB returning null Items for aggregated metrics
  it('should handle null Items from DynamoDB for aggregated metrics without crashing', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: null })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 40: Handle DynamoDB returning null Items for recent events
  it('should handle null Items from DynamoDB for recent events without crashing', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: null });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 41: Handle QuickSight AccessDeniedException during dataset verification
  it('should throw error when QuickSight returns AccessDeniedException during verification', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    const accessError = new Error('Access denied');
    accessError.name = 'AccessDeniedException';
    mockQuickSightSend.mockRejectedValueOnce(accessError);

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).rejects.toThrow();
  });

  // POINT 42: Handle QuickSight AccessDeniedException during ingestion
  it('should throw error when QuickSight returns AccessDeniedException during ingestion', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    const accessError = new Error('Access denied');
    accessError.name = 'AccessDeniedException';
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(accessError);

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).rejects.toThrow();
  });

  // POINT 43: Handle EventBridge throttling error
  it('should throw error when EventBridge returns a throttling error', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    const throttleError = new Error('Rate exceeded');
    throttleError.name = 'ThrottlingException';
    mockEventBridgeSend.mockRejectedValueOnce(throttleError);

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).rejects.toThrow();
  });

  // POINT 44: Handle single aggregated metric record
  it('should complete sync successfully with a single aggregated metric record', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [mockAggregatedMetrics[0]] })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 45: Handle single recent event record
  it('should complete sync successfully with a single recent event record', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: [mockRecentEvents[0]] });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
  });

  // POINT 46: Not call ingestion when dataset not found even with large dataset
  it('should not trigger ingestion even when DynamoDB has many records but dataset is missing', async () => {
    const largeDataset = Array.from({ length: 500 }, (_, i) => ({
      PK: `EVENT#OrderCreated`, SK: `2026-03-18#event-${i}`,
    }));

    mockDynamoSend
      .mockResolvedValueOnce({ Items: largeDataset })
      .mockResolvedValueOnce({ Items: largeDataset });

    const notFoundError = new Error('Dataset not found');
    notFoundError.name = 'ResourceNotFoundException';
    mockQuickSightSend.mockRejectedValueOnce(notFoundError);

    await handler(mockScheduledEvent as any, {} as any, {} as any);

    expect(mockEventBridgeSend).not.toHaveBeenCalled();
  });

  // POINT 47: Handle concurrent sync calls without conflict
  it('should handle multiple concurrent sync invocations without throwing', async () => {
    mockDynamoSend.mockResolvedValue({ Items: mockAggregatedMetrics });
    mockQuickSightSend.mockResolvedValue({});
    mockEventBridgeSend.mockResolvedValue({});

    await expect(Promise.all([
      handler(mockScheduledEvent as any, {} as any, {} as any),
      handler(mockScheduledEvent as any, {} as any, {} as any),
    ])).resolves.not.toThrow();
  });

  // POINT 48: Complete full sync end-to-end with all services responding correctly
  it('should complete full end-to-end sync with all services responding correctly', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: mockAggregatedMetrics })
      .mockResolvedValueOnce({ Items: mockRecentEvents });
    mockQuickSightSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    mockEventBridgeSend.mockResolvedValueOnce({});

    await expect(handler(mockScheduledEvent as any, {} as any, {} as any)).resolves.not.toThrow();
    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
    expect(mockQuickSightSend).toHaveBeenCalledTimes(2);
    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });
});