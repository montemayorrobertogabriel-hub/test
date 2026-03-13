// test/real-time-aggregation.test.ts

// AWS SDK Mocks
const mockDynamoSend = jest.fn();

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({})),
}));

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn().mockReturnValue({ send: mockDynamoSend }),
  },
  UpdateCommand: jest.fn().mockImplementation((input) => ({ input })),
}));

// Env Vars

process.env.MAIN_TABLE_NAME = 'test-table';

// Import handler AFTER all mocks are registered
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handler } = require('../src/handlers/analytics/real-time-aggregation');

// Fixtures & Helpers
interface RecordOverrides {
  event_id?: string;
  event_type?: string;
  source?: string;
  timestamp?: string;
  user_id?: string;
  event_context_id?: string;
  session_id?: string;
  booth_id?: string;
  detail?: string;
  environment?: string;
}

/** Build an AnalyticsRecord with safe, fully-populated defaults. */
function makeRecord(overrides: RecordOverrides = {}) {
  const base = {
    event_id:         'evt-001',
    event_type:       'OrderCreated',
    source:           'api',
    timestamp:        '2024-01-15T14:32:00.000Z',
    user_id:          'user-123',
    event_context_id: 'ctx-abc',
    session_id:       'session-xyz',
    booth_id:         'booth-999',
    detail:           '{}',
    environment:      'test',
    ...overrides,
  };
  // Strip keys explicitly set to undefined so JSON round-trip matches the
  // AnalyticsRecord interface (optional fields absent, not null/undefined).
  return Object.fromEntries(
    Object.entries(base).filter(([, v]) => v !== undefined),
  );
}

/** Wrap an object as a Kinesis stream record. */
function makeKinesisRecord(payload: object, sequenceNumber = 'seq-001') {
  return {
    kinesis: {
      sequenceNumber,
      data:                        Buffer.from(JSON.stringify(payload)).toString('base64'),
      approximateArrivalTimestamp: Date.now() / 1000,
      partitionKey:                'pk',
      kinesisSchemaVersion:        '1.0',
    },
    eventSource:       'aws:kinesis',
    eventVersion:      '1.0',
    eventID:           `shardId-000:${sequenceNumber}`,
    eventName:         'aws:kinesis:record',
    invokeIdentityArn: 'arn:aws:iam::123:role/test',
    awsRegion:         'us-east-1',
    eventSourceARN:    'arn:aws:kinesis:us-east-1:123:stream/test',
  };
}

/** Build a KinesisStreamEvent from one or more record payloads. */
function makeEvent(records: object[]) {
  return { Records: records.map((r, i) => makeKinesisRecord(r, `seq-00${i + 1}`)) };
}

type UpdateInput = {
  TableName: string;
  Key: { PK: string; SK: string };
  UpdateExpression: string;
  ExpressionAttributeNames: Record<string, string>;
  ExpressionAttributeValues: Record<string, unknown>;
};

/** All UpdateCommand inputs captured by the mock, in call order. */
function allUpdates(): UpdateInput[] {
  return mockDynamoSend.mock.calls.map((c) => c[0].input as UpdateInput);
}

/** Find an UpdateCommand by exact PK and (optionally) the #metric attribute name. */
function findUpdate(pk: string, metric?: string): UpdateInput | undefined {
  return allUpdates().find(
    (u) =>
      u.Key.PK === pk &&
      (!metric || u.ExpressionAttributeNames?.['#metric'] === metric),
  );
}

// Test lifecycle

beforeEach(() => {
  jest.clearAllMocks();
  mockDynamoSend.mockResolvedValue({});
});

// handler — batch response shape
describe('handler — batch response', () => {
  it('returns { batchItemFailures: [] } when all records succeed', async () => {
    const result = await handler(makeEvent([makeRecord()]));
    expect(result).toEqual({ batchItemFailures: [] });
  });

  it('returns an empty failures list for an empty Records array', async () => {
    const result = await handler({ Records: [] });
    expect(result).toEqual({ batchItemFailures: [] });
  });

  it('reports the sequenceNumber when a record contains invalid base64 JSON', async () => {
    const bad = makeKinesisRecord({}, 'seq-bad');
    bad.kinesis.data = Buffer.from('}{not json}{').toString('base64');

    const result = await handler({ Records: [bad] });
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe('seq-bad');
  });

  it('reports the sequenceNumber when the first DynamoDB send throws', async () => {
    // When the very first send() throws, processRecord's Promise.allSettled
    // still catches it internally — but the rejection propagates up if
    // processRecord itself throws before allSettled (e.g. JSON parse error).
    // This test verifies that a complete DynamoDB outage is surfaced correctly.
    mockDynamoSend.mockRejectedValue(new Error('DynamoDB unavailable'));

    const result = await handler(makeEvent([makeRecord()]));
    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe('seq-001');
  });

  it('reports only the failing record when subsequent records succeed', async () => {
    mockDynamoSend
      .mockRejectedValueOnce(new Error('write failed'))
      .mockResolvedValue({});

    const result = await handler(makeEvent([
      makeRecord({ event_type: 'OrderCreated',    event_context_id: 'ctx-fail' }),
      makeRecord({ event_type: 'TicketCheckedIn', event_context_id: 'ctx-ok' }),
    ]));

    expect(result.batchItemFailures).toHaveLength(1);
    expect(result.batchItemFailures[0].itemIdentifier).toBe('seq-001');
  });

  it('continues processing remaining records after an earlier one fails', async () => {
    mockDynamoSend
      .mockRejectedValueOnce(new Error('write failed'))
      .mockResolvedValue({});

    await handler(makeEvent([
      makeRecord({ event_type: 'OrderCreated',    event_context_id: 'ctx-fail' }),
      makeRecord({ event_type: 'TicketCheckedIn', event_context_id: 'ctx-ok' }),
    ]));

    expect(findUpdate('EVENT#ctx-ok', 'check_ins')).toBeDefined();
  });

  it('returns separate failure entries for each failing record', async () => {
    mockDynamoSend.mockRejectedValue(new Error('total outage'));

    const result = await handler(makeEvent([
      makeRecord({ event_type: 'OrderCreated' }),
      makeRecord({ event_type: 'TicketCheckedIn' }),
    ]));

    expect(result.batchItemFailures).toHaveLength(2);
    const ids = result.batchItemFailures.map((f: { itemIdentifier: string }) => f.itemIdentifier);
    expect(ids).toContain('seq-001');
    expect(ids).toContain('seq-002');
  });

  it('returns no failures for a large batch of successful records', async () => {
    const records = Array.from({ length: 10 }, (_, i) =>
      makeRecord({ event_type: 'PollVoted', event_context_id: `ctx-${i}`, session_id: `sess-${i}` }),
    );
    const result = await handler(makeEvent(records));
    expect(result.batchItemFailures).toHaveLength(0);
  });
});

// processRecord — unknown / unmapped event type

describe('processRecord — unknown event type', () => {
  it('falls back to incrementing total_events on GLOBAL#METRICS / AGGREGATE#EVENTS', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'SomeUnmappedEvent' })]));

    const u = findUpdate('GLOBAL#METRICS', 'total_events');
    expect(u).toBeDefined();
    expect(u!.Key.SK).toBe('AGGREGATE#EVENTS');
    expect(u!.ExpressionAttributeValues[':one']).toBe(1);
  });

  it('makes exactly one DynamoDB call for an unmapped event type', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'SomeUnmappedEvent' })]));
    expect(mockDynamoSend).toHaveBeenCalledTimes(1);
  });

  it('does not write any per-event or per-session updates for unmapped event types', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'SomeUnmappedEvent' })]));

    const updates = allUpdates();
    expect(updates.every((u) => u.Key.PK === 'GLOBAL#METRICS')).toBe(true);
  });
});

// EVENT_METRIC_MAP — write targets per event type

describe('OrderCreated', () => {
  it('writes orders_created for EVENT#<event_context_id> with ALL_TIME and hourly SKs', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', event_context_id: 'ctx-1' })]));

    const eventUpdates = allUpdates().filter(
      (u) => u.Key.PK === 'EVENT#ctx-1' && u.ExpressionAttributeNames?.['#metric'] === 'orders_created',
    );
    expect(eventUpdates.some((u) => u.Key.SK === 'AGGREGATE#ALL_TIME')).toBe(true);
    expect(eventUpdates.some((u) => u.Key.SK.startsWith('AGGREGATE#HOUR#'))).toBe(true);
  });

  it('writes orders_created for GLOBAL#METRICS with ALL_TIME and hourly SKs', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated' })]));

    const globalUpdates = allUpdates().filter(
      (u) => u.Key.PK === 'GLOBAL#METRICS' && u.ExpressionAttributeNames?.['#metric'] === 'orders_created',
    );
    expect(globalUpdates.some((u) => u.Key.SK === 'AGGREGATE#ALL_TIME')).toBe(true);
    expect(globalUpdates.some((u) => u.Key.SK.startsWith('AGGREGATE#HOUR#'))).toBe(true);
  });

  it('makes exactly 5 DynamoDB calls: 2 event + 2 global + 1 unique-user', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', user_id: 'u1', event_context_id: 'ctx-1' })]));
    expect(mockDynamoSend).toHaveBeenCalledTimes(5);
  });

  it('makes exactly 4 DynamoDB calls when user_id is absent (no unique-user write)', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', user_id: undefined })]));
    expect(mockDynamoSend).toHaveBeenCalledTimes(4);
  });
});

describe('TicketCheckedIn', () => {
  it('writes check_ins for EVENT# and GLOBAL#METRICS', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'TicketCheckedIn' })]));

    expect(findUpdate('EVENT#ctx-abc',  'check_ins')).toBeDefined();
    expect(findUpdate('GLOBAL#METRICS', 'check_ins')).toBeDefined();
  });

  it('makes exactly 5 DynamoDB calls (2 event + 2 global + 1 unique-user)', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'TicketCheckedIn' })]));
    expect(mockDynamoSend).toHaveBeenCalledTimes(5);
  });
});

describe('BoothVisitStarted', () => {
  it('writes visits for BOOTH# and booth_visits for EVENT#', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'BoothVisitStarted', booth_id: 'booth-1', event_context_id: 'ctx-1' })]));

    expect(findUpdate('BOOTH#booth-1', 'visits')).toBeDefined();
    expect(findUpdate('EVENT#ctx-1',   'booth_visits')).toBeDefined();
  });

  it('makes exactly 5 DynamoDB calls (2 booth + 2 event + 1 unique-user)', async () => {
    // No GLOBAL# target for BoothVisitStarted
    await handler(makeEvent([makeRecord({ event_type: 'BoothVisitStarted' })]));
    expect(mockDynamoSend).toHaveBeenCalledTimes(5);
  });

  it('skips the BOOTH# write when booth_id is absent', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'BoothVisitStarted', booth_id: undefined })]));

    expect(allUpdates().find((u) => u.Key.PK.startsWith('BOOTH#'))).toBeUndefined();
  });

  it('still writes EVENT# when booth_id is absent but event_context_id is present', async () => {
    await handler(makeEvent([makeRecord({
      event_type:       'BoothVisitStarted',
      booth_id:         undefined,
      event_context_id: 'ctx-abc',
    })]));

    expect(findUpdate('EVENT#ctx-abc', 'booth_visits')).toBeDefined();
  });

  it('skips all writes when booth_id, event_context_id, and user_id are all absent', async () => {
    await handler(makeEvent([makeRecord({
      event_type:       'BoothVisitStarted',
      booth_id:         undefined,
      event_context_id: undefined,
      user_id:          undefined,
    })]));

    expect(mockDynamoSend).not.toHaveBeenCalled();
  });
});

describe('BoothVisitEnded', () => {
  it('writes completed_visits for BOOTH#', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'BoothVisitEnded', booth_id: 'booth-1' })]));

    expect(findUpdate('BOOTH#booth-1', 'completed_visits')).toBeDefined();
  });

  it('does NOT write any EVENT#-level metric (BoothVisitEnded has no event target in the map)', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'BoothVisitEnded', booth_id: 'booth-1' })]));

    // #metric updates on EVENT# would be wrong — only BOOTH# metric writes allowed
    const eventMetricUpdates = allUpdates().filter(
      (u) => u.Key.PK.startsWith('EVENT#') && u.ExpressionAttributeNames?.['#metric'] !== undefined,
    );
    expect(eventMetricUpdates).toHaveLength(0);
  });

  it('still writes a UNIQUE_USERS entry on EVENT# when user_id and event_context_id are present', async () => {
    await handler(makeEvent([makeRecord({
      event_type:       'BoothVisitEnded',
      booth_id:         'booth-1',
      event_context_id: 'ctx-abc',
      user_id:          'user-1',
    })]));

    const u = allUpdates().find(
      (x) => x.Key.PK === 'EVENT#ctx-abc' && x.Key.SK.startsWith('UNIQUE_USERS#'),
    );
    expect(u).toBeDefined();
  });

  it('makes exactly 2 DynamoDB calls when user_id is absent (BOOTH ALL_TIME + HOUR only)', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'BoothVisitEnded', booth_id: 'booth-1', user_id: undefined })]));
    expect(mockDynamoSend).toHaveBeenCalledTimes(2);
  });
});

describe('LeadCaptured', () => {
  it('writes leads_captured for BOOTH#, total_leads for EVENT#, leads_captured for GLOBAL#METRICS', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'LeadCaptured', booth_id: 'booth-1', event_context_id: 'ctx-1' })]));

    expect(findUpdate('BOOTH#booth-1',  'leads_captured')).toBeDefined();
    expect(findUpdate('EVENT#ctx-1',    'total_leads')).toBeDefined();
    expect(findUpdate('GLOBAL#METRICS', 'leads_captured')).toBeDefined();
  });

  it('writes ALL_TIME and hourly SK variants for each of the three targets', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'LeadCaptured', booth_id: 'booth-1', event_context_id: 'ctx-1' })]));

    for (const pk of ['BOOTH#booth-1', 'EVENT#ctx-1', 'GLOBAL#METRICS']) {
      const pkUpdates = allUpdates().filter((u) => u.Key.PK === pk);
      expect(pkUpdates.some((u) => u.Key.SK === 'AGGREGATE#ALL_TIME')).toBe(true);
      expect(pkUpdates.some((u) => u.Key.SK.startsWith('AGGREGATE#HOUR#'))).toBe(true);
    }
  });

  it('makes exactly 7 DynamoDB calls (3 targets × 2 SKs + 1 unique-user)', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'LeadCaptured' })]));
    expect(mockDynamoSend).toHaveBeenCalledTimes(7);
  });
});

describe('ConnectionAccepted', () => {
  it('writes connections_made for EVENT# and GLOBAL#METRICS', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'ConnectionAccepted' })]));

    expect(findUpdate('EVENT#ctx-abc',  'connections_made')).toBeDefined();
    expect(findUpdate('GLOBAL#METRICS', 'connections_made')).toBeDefined();
  });
});

describe('MeetingScheduled', () => {
  it('writes meetings_scheduled for EVENT# and GLOBAL#METRICS', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'MeetingScheduled' })]));

    expect(findUpdate('EVENT#ctx-abc',  'meetings_scheduled')).toBeDefined();
    expect(findUpdate('GLOBAL#METRICS', 'meetings_scheduled')).toBeDefined();
  });
});

describe('ChatMessageSent', () => {
  it('writes messages_sent for SESSION# and GLOBAL#METRICS', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'ChatMessageSent', session_id: 'sess-1' })]));

    expect(findUpdate('SESSION#sess-1', 'messages_sent')).toBeDefined();
    expect(findUpdate('GLOBAL#METRICS', 'messages_sent')).toBeDefined();
  });

  it('skips the SESSION# write when session_id is absent', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'ChatMessageSent', session_id: undefined })]));

    expect(allUpdates().find((u) => u.Key.PK.startsWith('SESSION#'))).toBeUndefined();
  });

  it('still writes GLOBAL#METRICS when session_id is absent', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'ChatMessageSent', session_id: undefined })]));

    expect(findUpdate('GLOBAL#METRICS', 'messages_sent')).toBeDefined();
  });
});

describe('QuestionSubmitted', () => {
  it('writes questions_submitted for SESSION# and EVENT#', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'QuestionSubmitted' })]));

    expect(findUpdate('SESSION#session-xyz', 'questions_submitted')).toBeDefined();
    expect(findUpdate('EVENT#ctx-abc',       'questions_submitted')).toBeDefined();
  });
});

describe('PollVoted', () => {
  it('writes poll_votes for SESSION# and EVENT#', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'PollVoted' })]));

    expect(findUpdate('SESSION#session-xyz', 'poll_votes')).toBeDefined();
    expect(findUpdate('EVENT#ctx-abc',       'poll_votes')).toBeDefined();
  });
});

describe('SessionStarted', () => {
  it('writes session_started for SESSION# and sessions_started for EVENT#', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'SessionStarted' })]));

    expect(findUpdate('SESSION#session-xyz', 'session_started')).toBeDefined();
    expect(findUpdate('EVENT#ctx-abc',       'sessions_started')).toBeDefined();
  });
});

describe('AttendeeJoinedSession', () => {
  it('writes attendees_joined for SESSION# and session_attendances for EVENT#', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'AttendeeJoinedSession' })]));

    expect(findUpdate('SESSION#session-xyz', 'attendees_joined')).toBeDefined();
    expect(findUpdate('EVENT#ctx-abc',       'session_attendances')).toBeDefined();
  });
});

// incrementMetric — DynamoDB write shape

describe('incrementMetric — DynamoDB write shape', () => {
  it('uses ADD #metric :one with :one = 1', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated' })]));

    const u = findUpdate('EVENT#ctx-abc', 'orders_created');
    expect(u!.UpdateExpression).toContain('ADD #metric :one');
    expect(u!.ExpressionAttributeValues[':one']).toBe(1);
  });

  it('sets entityType = METRIC', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated' })]));

    expect(findUpdate('EVENT#ctx-abc', 'orders_created')!.ExpressionAttributeValues[':entityType'])
      .toBe('METRIC');
  });

  it('sets GSI1PK = METRIC', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated' })]));

    expect(findUpdate('EVENT#ctx-abc', 'orders_created')!.ExpressionAttributeValues[':gsi1pk'])
      .toBe('METRIC');
  });

  it('sets GSI1SK to the composite <PK>#<SK>', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', event_context_id: 'ctx-abc' })]));

    const u = allUpdates().find(
      (x) => x.Key.PK === 'EVENT#ctx-abc' && x.Key.SK === 'AGGREGATE#ALL_TIME',
    );
    expect(u!.ExpressionAttributeValues[':gsi1sk']).toBe('EVENT#ctx-abc#AGGREGATE#ALL_TIME');
  });

  it('sets updatedAt to the record timestamp (not wall-clock time)', async () => {
    const ts = '2024-06-01T10:00:00.000Z';
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', timestamp: ts })]));

    expect(findUpdate('EVENT#ctx-abc', 'orders_created')!.ExpressionAttributeValues[':updatedAt'])
      .toBe(ts);
  });

  it('targets the correct MAIN_TABLE_NAME', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated' })]));

    expect(findUpdate('EVENT#ctx-abc', 'orders_created')!.TableName).toBe('test-table');
  });

  it('produces both AGGREGATE#ALL_TIME and AGGREGATE#HOUR# SK variants for each target', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', event_context_id: 'ctx-abc' })]));

    const eventUpdates = allUpdates().filter(
      (u) => u.Key.PK === 'EVENT#ctx-abc' && u.ExpressionAttributeNames?.['#metric'] === 'orders_created',
    );
    expect(eventUpdates.some((u) => u.Key.SK === 'AGGREGATE#ALL_TIME')).toBe(true);
    expect(eventUpdates.some((u) => u.Key.SK.startsWith('AGGREGATE#HOUR#'))).toBe(true);
  });

  it('the AGGREGATE#HOUR# SK encodes the correct hour bucket from the record timestamp', async () => {
    const ts = '2024-11-05T17:22:00.000Z';
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', timestamp: ts })]));

    const u = allUpdates().find(
      (x) => x.Key.PK === 'EVENT#ctx-abc' && x.Key.SK.startsWith('AGGREGATE#HOUR#'),
    );
    expect(u!.Key.SK).toBe('AGGREGATE#HOUR#2024-11-05T17');
  });
});

// trackUniqueUser — DynamoDB write shape
describe('trackUniqueUser — DynamoDB write shape', () => {
  it('uses ADD user_ids :userId with a DocumentClient Set containing the userId', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', user_id: 'user-123', event_context_id: 'ctx-abc' })]));

    const u = allUpdates().find(
      (x) => x.Key.PK === 'EVENT#ctx-abc' && x.Key.SK.startsWith('UNIQUE_USERS#HOUR#'),
    );
    expect(u!.UpdateExpression).toContain('ADD user_ids :userId');
    expect(u!.ExpressionAttributeValues[':userId']).toEqual(new Set(['user-123']));
  });

  it('sets entityType = UNIQUE_USERS', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'TicketCheckedIn', user_id: 'user-456' })]));

    const u = allUpdates().find((x) => x.Key.SK?.startsWith('UNIQUE_USERS#'));
    expect(u!.ExpressionAttributeValues[':entityType']).toBe('UNIQUE_USERS');
  });

  it('uses SK = UNIQUE_USERS#HOUR#<hourBucket> derived from the record timestamp', async () => {
    const ts = '2024-03-10T09:45:00.000Z';
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', timestamp: ts, event_context_id: 'ctx-abc' })]));

    const u = allUpdates().find((x) => x.Key.SK?.startsWith('UNIQUE_USERS#HOUR#'));
    expect(u!.Key.SK).toBe('UNIQUE_USERS#HOUR#2024-03-10T09');
  });

  it('targets PK = EVENT#<event_context_id>', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', user_id: 'u1', event_context_id: 'ctx-xyz' })]));

    const u = allUpdates().find((x) => x.Key.SK?.startsWith('UNIQUE_USERS#'));
    expect(u!.Key.PK).toBe('EVENT#ctx-xyz');
  });

  it('sets :now to wall-clock time, not the record timestamp', async () => {
    const recordTs = '2024-01-01T00:00:00.000Z';
    const before = Date.now();

    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', timestamp: recordTs, event_context_id: 'ctx-abc' })]));

    const u = allUpdates().find((x) => x.Key.SK?.startsWith('UNIQUE_USERS#'));
    const storedAt = new Date(u!.ExpressionAttributeValues[':now'] as string).getTime();

    expect(storedAt).toBeGreaterThanOrEqual(before);
    expect(u!.ExpressionAttributeValues[':now']).not.toBe(recordTs);
  });

  it('skips unique-user tracking when user_id is absent', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', user_id: undefined })]));

    expect(allUpdates().find((x) => x.Key.SK?.startsWith('UNIQUE_USERS#'))).toBeUndefined();
  });

  it('skips unique-user tracking when event_context_id is absent', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', event_context_id: undefined })]));

    expect(allUpdates().find((x) => x.Key.SK?.startsWith('UNIQUE_USERS#'))).toBeUndefined();
  });
});

// getHourBucket — timestamp → hour bucket derivation

describe('getHourBucket', () => {
  const cases: [string, string, string][] = [
    ['standard mid-day timestamp',   '2024-11-05T17:22:00.000Z', 'AGGREGATE#HOUR#2024-11-05T17'],
    ['midnight (hour 00)',            '2024-06-15T00:05:00.000Z', 'AGGREGATE#HOUR#2024-06-15T00'],
    ['single-digit month and day',   '2024-03-05T08:00:00.000Z', 'AGGREGATE#HOUR#2024-03-05T08'],
    ['last hour of the year',        '2024-12-31T23:59:59.000Z', 'AGGREGATE#HOUR#2024-12-31T23'],
    ['leap-year Feb 29',             '2024-02-29T12:00:00.000Z', 'AGGREGATE#HOUR#2024-02-29T12'],
  ];

  it.each(cases)('%s → %s', async (_label, ts, expectedSK) => {
    await handler(makeEvent([makeRecord({ event_type: 'OrderCreated', timestamp: ts })]));

    const u = allUpdates().find(
      (x) => x.Key.PK === 'EVENT#ctx-abc' && x.Key.SK.startsWith('AGGREGATE#HOUR#'),
    );
    expect(u!.Key.SK).toBe(expectedSK);
  });
});

// #undefined PK guard

describe('#undefined PK filtering', () => {
  it('skips QuestionSubmitted writes entirely when both session_id and event_context_id are absent', async () => {
    await handler(makeEvent([makeRecord({
      event_type:       'QuestionSubmitted',
      session_id:       undefined,
      event_context_id: undefined,
      user_id:          undefined,
    })]));

    expect(mockDynamoSend).not.toHaveBeenCalled();
  });

  it('skips only the SESSION# write for ChatMessageSent when session_id is absent; GLOBAL# still written', async () => {
    await handler(makeEvent([makeRecord({ event_type: 'ChatMessageSent', session_id: undefined, user_id: undefined })]));

    expect(allUpdates().find((u) => u.Key.PK.startsWith('SESSION#'))).toBeUndefined();
    expect(findUpdate('GLOBAL#METRICS', 'messages_sent')).toBeDefined();
  });

  it('still writes the GLOBAL# target for ConnectionAccepted when event_context_id is absent', async () => {
    // event_context_id absent → EVENT# skipped; GLOBAL# is a constant PK so still written
    await handler(makeEvent([makeRecord({
      event_type:       'ConnectionAccepted',
      event_context_id: undefined,
      user_id:          undefined,
    })]));

    expect(findUpdate('GLOBAL#METRICS', 'connections_made')).toBeDefined();
    expect(allUpdates().find((u) => u.Key.PK.startsWith('EVENT#'))).toBeUndefined();
  });
});

// Multi-record batch processing

describe('multi-record batch processing', () => {
  it('independently updates different entity PKs from different records', async () => {
    await handler(makeEvent([
      makeRecord({ event_type: 'OrderCreated',      event_context_id: 'ctx-A', user_id: 'u1' }),
      makeRecord({ event_type: 'TicketCheckedIn',   event_context_id: 'ctx-B', user_id: 'u2' }),
      makeRecord({ event_type: 'BoothVisitStarted', event_context_id: 'ctx-C', booth_id: 'booth-Z', user_id: 'u3' }),
    ]));

    expect(findUpdate('EVENT#ctx-A',  'orders_created')).toBeDefined();
    expect(findUpdate('EVENT#ctx-B',  'check_ins')).toBeDefined();
    expect(findUpdate('BOOTH#booth-Z', 'visits')).toBeDefined();
    expect(findUpdate('EVENT#ctx-C',  'booth_visits')).toBeDefined();
  });

  it('accumulates GLOBAL#METRICS writes from multiple records in the same batch', async () => {
    await handler(makeEvent([
      makeRecord({ event_type: 'OrderCreated',    user_id: undefined }),
      makeRecord({ event_type: 'TicketCheckedIn', user_id: undefined }),
    ]));

    const globalUpdates = allUpdates().filter((u) => u.Key.PK === 'GLOBAL#METRICS');
    // orders_created ALL_TIME + HOUR + check_ins ALL_TIME + HOUR = 4 minimum
    expect(globalUpdates.length).toBeGreaterThanOrEqual(4);
  });
});