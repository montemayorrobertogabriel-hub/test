// test/scheduled-aggregation.test.ts
import { QueryExecutionState } from '@aws-sdk/client-athena';

// AWS SDK Mocks
const mockDynamoSend = jest.fn();
const mockAthenaSend = jest.fn();

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({})),
}));

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn().mockReturnValue({ send: mockDynamoSend }),
  },
  QueryCommand:  jest.fn().mockImplementation((input) => ({ input })),
  UpdateCommand: jest.fn().mockImplementation((input) => ({ input })),
  PutCommand:    jest.fn().mockImplementation((input) => ({ input })),
}));

jest.mock('@aws-sdk/client-athena', () => ({
  AthenaClient: jest.fn().mockImplementation(() => ({ send: mockAthenaSend })),
  StartQueryExecutionCommand: jest.fn().mockImplementation((input) => ({ input })),
  GetQueryExecutionCommand:   jest.fn().mockImplementation((input) => ({ input })),
  QueryExecutionState: {
    SUCCEEDED: 'SUCCEEDED',
    FAILED:    'FAILED',
    CANCELLED: 'CANCELLED',
    RUNNING:   'RUNNING',
  },
}));

// Env Vars
process.env.MAIN_TABLE_NAME  = 'test-table';
process.env.ATHENA_WORKGROUP = 'test-workgroup';
process.env.ENVIRONMENT      = 'test';

// Import handler AFTER all mocks are registered
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handler } = require('../src/handlers/analytics/scheduled-aggregation');

// Fixtures

const scheduledEvent = {
  version:       '0',
  id:            'test-event-id',
  source:        'aws.events',
  account:       '123456789',
  time:          '2024-01-15T14:30:00Z',
  region:        'us-east-1',
  resources:     [],
  'detail-type': 'Scheduled Event',
  detail:        {},
};

const mockContext = {
  callbackWaitsForEmptyEventLoop: false,
  functionName:       'test',
  functionVersion:    '1',
  invokedFunctionArn: 'arn:aws:lambda:us-east-1:123456789:function:test',
  memoryLimitInMB:    '128',
  awsRequestId:       'test-request-id',
  logGroupName:       '/aws/lambda/test',
  logStreamName:      'test-stream',
  getRemainingTimeInMillis: () => 30_000,
  done:    jest.fn(),
  fail:    jest.fn(),
  succeed: jest.fn(),
};

// Helpers

/**
 * Queue the minimal DynamoDB + Athena responses so all five tasks complete
 * without error (zero items everywhere — no per-item UpdateCommands).
 *
 * DynamoDB call order (tasks run concurrently via Promise.allSettled):
 *   1. QueryCommand — aggregateEventAttendance   (Items: [])
 *   2. QueryCommand — aggregateBoothEngagement   (Items: [])
 *   3. QueryCommand — aggregateSessionEngagement (Items: [])
 *   4. QueryCommand — aggregateNetworkingActivity(Items: [])
 *   5. UpdateCommand — runAthenaHourlyRollup job record
 *
 * Athena call order:
 *   1. StartQueryExecutionCommand
 *   2. GetQueryExecutionCommand → SUCCEEDED
 */
function mockAllTasksSuccess() {
  mockDynamoSend
    .mockResolvedValueOnce({ Items: [] }) // event attendance
    .mockResolvedValueOnce({ Items: [] }) // booth engagement
    .mockResolvedValueOnce({ Items: [] }) // session engagement
    .mockResolvedValueOnce({ Items: [] }) // networking activity
    .mockResolvedValueOnce({});           // Athena job UpdateCommand

  mockAthenaSend
    .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
    .mockResolvedValueOnce({
      QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } },
    });
}

/**
 * Run the handler and advance fake timers enough to drain every sleep(5_000)
 * call inside pollQueryExecution. We interleave timer advancement with
 * Promise microtask flushes so each poll iteration can complete.
 *
 * maxPolls covers the worst-case test (3 RUNNING polls + 1 SUCCEEDED = 4 sleeps).
 */
async function runHandler(maxPolls = 5) {
  const handlerPromise = handler(scheduledEvent, mockContext, jest.fn());

  for (let i = 0; i < maxPolls; i++) {
    await Promise.resolve();                         // let pending microtasks settle
    await jest.advanceTimersByTimeAsync(5_000);      // drain one sleep(5_000)
    await Promise.resolve();                         // resolve the poll's await
  }

  return handlerPromise;
}

// Test lifecycle

beforeAll(() => {
  jest.useFakeTimers();
});

afterAll(() => {
  jest.useRealTimers();
});

beforeEach(() => {
  jest.clearAllMocks();
  // Pin the clock: now = 14:32 → periodEnd = 14:00, periodStart = 13:00
  jest.setSystemTime(new Date('2024-01-15T14:32:00.000Z'));
});

// handler — top-level orchestration

describe('handler — top-level orchestration', () => {
  it('completes without throwing when all tasks succeed', async () => {
    mockAllTasksSuccess();
    await expect(runHandler()).resolves.not.toThrow();
  });

  it('does not throw when one task fails (Promise.allSettled absorbs)', async () => {
    mockDynamoSend.mockRejectedValueOnce(new Error('DynamoDB timeout'));
    mockDynamoSend.mockResolvedValue({ Items: [] });
    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({
        QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } },
      });

    await expect(runHandler()).resolves.not.toThrow();
  });

  it('does not throw when ALL tasks fail', async () => {
    mockDynamoSend.mockRejectedValue(new Error('total outage'));
    mockAthenaSend.mockRejectedValue(new Error('athena down'));

    await expect(runHandler()).resolves.not.toThrow();
  });

  it('fires exactly one Athena StartQueryExecution per invocation', async () => {
    mockAllTasksSuccess();
    await runHandler();
    // 1 StartQueryExecution + 1 GetQueryExecution poll
    expect(mockAthenaSend).toHaveBeenCalledTimes(2);
  });

  it('computes correct periodStart and periodEnd timestamps', async () => {
    mockAllTasksSuccess();
    await runHandler();

    const sql: string = mockAthenaSend.mock.calls[0][0].input.QueryString;
    expect(sql).toContain("timestamp >= TIMESTAMP '2024-01-15 13:00:00.000'");
    expect(sql).toContain("timestamp <  TIMESTAMP '2024-01-15 14:00:00.000'");
  });
});

// aggregateEventAttendance

describe('aggregateEventAttendance', () => {
  it('queries GSI1 with METRIC pk and EVENT# sk prefix', async () => {
    mockAllTasksSuccess();
    await runHandler();

    const queryCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':sk'] === 'EVENT#'
    );
    expect(queryCall).toBeDefined();
    expect(queryCall![0].input.IndexName).toBe('GSI1');
    expect(queryCall![0].input.ExpressionAttributeValues[':pk']).toBe('METRIC');
  });

  it('writes an HOURLY_SUMMARY UpdateCommand for each returned item', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({
        Items: [
          { PK: 'EVENT#event-1', check_ins: 10, orders_created: 2, booth_visits: 5, connections_made: 3, session_attendances: 7 },
          { PK: 'EVENT#event-2', check_ins: 20, orders_created: 4, booth_visits: 8, connections_made: 1, session_attendances: 12 },
        ],
      })
      .mockResolvedValueOnce({}) // UpdateCommand event-1
      .mockResolvedValueOnce({}) // UpdateCommand event-2
      .mockResolvedValue({ Items: [] });

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });
    mockDynamoSend.mockResolvedValueOnce({});

    await runHandler();

    const updateCalls = mockDynamoSend.mock.calls.filter(
      (c) => c[0].input?.UpdateExpression?.includes('check_ins')
    );
    expect(updateCalls).toHaveLength(2);

    const first = updateCalls[0][0].input;
    expect(first.Key.PK).toBe('EVENT#event-1');
    expect(first.Key.SK).toMatch(/^HOURLY_SUMMARY#2024-01-15T13/);
    expect(first.ExpressionAttributeValues[':checkIns']).toBe(10);
    expect(first.ExpressionAttributeValues[':ordersCreated']).toBe(2);
    expect(first.ExpressionAttributeValues[':type']).toBe('HOURLY_EVENT_SUMMARY');

    const second = updateCalls[1][0].input;
    expect(second.Key.PK).toBe('EVENT#event-2');
    expect(second.ExpressionAttributeValues[':checkIns']).toBe(20);
  });

  it('defaults all numeric fields to 0 when missing from the item', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [{ PK: 'EVENT#event-empty' }] })
      .mockResolvedValueOnce({})
      .mockResolvedValue({ Items: [] });

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });
    mockDynamoSend.mockResolvedValueOnce({});

    await runHandler();

    const updateCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':checkIns'] !== undefined
    );
    expect(updateCall![0].input.ExpressionAttributeValues[':checkIns']).toBe(0);
    expect(updateCall![0].input.ExpressionAttributeValues[':ordersCreated']).toBe(0);
    expect(updateCall![0].input.ExpressionAttributeValues[':boothVisits']).toBe(0);
    expect(updateCall![0].input.ExpressionAttributeValues[':connections']).toBe(0);
    expect(updateCall![0].input.ExpressionAttributeValues[':sessionAttendances']).toBe(0);
  });

  it('sets GSI1PK to EVENT_HOURLY_SUMMARY#<eventId>', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [{ PK: 'EVENT#event-gsi' }] })
      .mockResolvedValueOnce({})
      .mockResolvedValue({ Items: [] });

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });
    mockDynamoSend.mockResolvedValueOnce({});

    await runHandler();

    const updateCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':gsi1pk']?.includes('EVENT_HOURLY')
    );
    expect(updateCall![0].input.ExpressionAttributeValues[':gsi1pk'])
      .toBe('EVENT_HOURLY_SUMMARY#event-gsi');
  });

  it('writes no UpdateCommands when Items is empty', async () => {
    mockAllTasksSuccess();
    await runHandler();

    const updateCalls = mockDynamoSend.mock.calls.filter(
      (c) => c[0].input?.UpdateExpression?.includes('check_ins')
    );
    expect(updateCalls).toHaveLength(0);
  });
});

// aggregateBoothEngagement

describe('aggregateBoothEngagement', () => {
  it('queries GSI1 with METRIC pk and BOOTH# sk prefix', async () => {
    mockAllTasksSuccess();
    await runHandler();

    const queryCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':sk'] === 'BOOTH#'
    );
    expect(queryCall).toBeDefined();
    expect(queryCall![0].input.IndexName).toBe('GSI1');
    expect(queryCall![0].input.ExpressionAttributeValues[':pk']).toBe('METRIC');
  });

  it('writes an HOURLY_BOOTH_SUMMARY UpdateCommand for each item', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({
        Items: [{ PK: 'BOOTH#booth-1', visits: 50, leads_captured: 8, completed_visits: 40 }],
      })
      .mockResolvedValueOnce({})
      .mockResolvedValue({ Items: [] });

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });
    mockDynamoSend.mockResolvedValueOnce({});

    await runHandler();

    const updateCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':visits'] !== undefined
    );
    expect(updateCall).toBeDefined();
    expect(updateCall![0].input.Key.PK).toBe('BOOTH#booth-1');
    expect(updateCall![0].input.Key.SK).toMatch(/^HOURLY_SUMMARY#/);
    expect(updateCall![0].input.ExpressionAttributeValues[':visits']).toBe(50);
    expect(updateCall![0].input.ExpressionAttributeValues[':leads']).toBe(8);
    expect(updateCall![0].input.ExpressionAttributeValues[':completed']).toBe(40);
    expect(updateCall![0].input.ExpressionAttributeValues[':type']).toBe('HOURLY_BOOTH_SUMMARY');
  });

  it('sets GSI1PK to BOOTH_HOURLY_SUMMARY#<boothId>', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [{ PK: 'BOOTH#booth-gsi' }] })
      .mockResolvedValueOnce({})
      .mockResolvedValue({ Items: [] });

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });
    mockDynamoSend.mockResolvedValueOnce({});

    await runHandler();

    const updateCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':gsi1pk']?.includes('BOOTH_HOURLY')
    );
    expect(updateCall![0].input.ExpressionAttributeValues[':gsi1pk'])
      .toBe('BOOTH_HOURLY_SUMMARY#booth-gsi');
  });

  it('defaults visits/leads/completed_visits to 0 when missing', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [{ PK: 'BOOTH#booth-empty' }] })
      .mockResolvedValueOnce({})
      .mockResolvedValue({ Items: [] });

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });
    mockDynamoSend.mockResolvedValueOnce({});

    await runHandler();

    const updateCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':visits'] !== undefined
    );
    expect(updateCall![0].input.ExpressionAttributeValues[':visits']).toBe(0);
    expect(updateCall![0].input.ExpressionAttributeValues[':leads']).toBe(0);
    expect(updateCall![0].input.ExpressionAttributeValues[':completed']).toBe(0);
  });
});

// aggregateSessionEngagement

describe('aggregateSessionEngagement', () => {
  it('queries GSI1 with METRIC pk and SESSION# sk prefix', async () => {
    mockAllTasksSuccess();
    await runHandler();

    const queryCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':sk'] === 'SESSION#'
    );
    expect(queryCall).toBeDefined();
    expect(queryCall![0].input.IndexName).toBe('GSI1');
  });

  it('writes an HOURLY_SESSION_SUMMARY UpdateCommand for each item', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({
        Items: [{ PK: 'SESSION#session-1', attendees_joined: 100, messages_sent: 250, questions_submitted: 30, poll_votes: 75 }],
      })
      .mockResolvedValueOnce({})
      .mockResolvedValue({ Items: [] });

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });
    mockDynamoSend.mockResolvedValueOnce({});

    await runHandler();

    const updateCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':attendees'] !== undefined
    );
    expect(updateCall).toBeDefined();
    expect(updateCall![0].input.Key.PK).toBe('SESSION#session-1');
    expect(updateCall![0].input.Key.SK).toMatch(/^HOURLY_SUMMARY#/);
    expect(updateCall![0].input.ExpressionAttributeValues[':attendees']).toBe(100);
    expect(updateCall![0].input.ExpressionAttributeValues[':msgs']).toBe(250);
    expect(updateCall![0].input.ExpressionAttributeValues[':questions']).toBe(30);
    expect(updateCall![0].input.ExpressionAttributeValues[':votes']).toBe(75);
    expect(updateCall![0].input.ExpressionAttributeValues[':type']).toBe('HOURLY_SESSION_SUMMARY');
  });

  it('sets GSI1PK to SESSION_HOURLY_SUMMARY#<sessionId>', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [{ PK: 'SESSION#session-gsi' }] })
      .mockResolvedValueOnce({})
      .mockResolvedValue({ Items: [] });

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });
    mockDynamoSend.mockResolvedValueOnce({});

    await runHandler();

    const updateCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':gsi1pk']?.includes('SESSION_HOURLY')
    );
    expect(updateCall![0].input.ExpressionAttributeValues[':gsi1pk'])
      .toBe('SESSION_HOURLY_SUMMARY#session-gsi');
  });

  it('defaults all numeric fields to 0 when missing', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [{ PK: 'SESSION#session-empty' }] })
      .mockResolvedValueOnce({})
      .mockResolvedValue({ Items: [] });

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });
    mockDynamoSend.mockResolvedValueOnce({});

    await runHandler();

    const updateCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':attendees'] !== undefined
    );
    expect(updateCall![0].input.ExpressionAttributeValues[':attendees']).toBe(0);
    expect(updateCall![0].input.ExpressionAttributeValues[':msgs']).toBe(0);
    expect(updateCall![0].input.ExpressionAttributeValues[':questions']).toBe(0);
    expect(updateCall![0].input.ExpressionAttributeValues[':votes']).toBe(0);
  });
});

// aggregateNetworkingActivity

describe('aggregateNetworkingActivity', () => {
  it('queries GLOBAL#METRICS with AGGREGATE#HOUR# sk prefix', async () => {
    mockAllTasksSuccess();
    await runHandler();

    const queryCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':pk'] === 'GLOBAL#METRICS'
    );
    expect(queryCall).toBeDefined();
    expect(queryCall![0].input.ExpressionAttributeValues[':sk']).toBe('AGGREGATE#HOUR#');
  });

  it('writes a GLOBAL_HOURLY_SUMMARY PutCommand when a matching hour item exists', async () => {
    const hourBucket = '2024-01-15T13';
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({
        Items: [{
          SK:                 `AGGREGATE#HOUR#${hourBucket}`,
          connections_made:   15,
          meetings_scheduled: 5,
          leads_captured:     22,
          orders_created:     8,
          messages_sent:      300,
        }],
      })
      .mockResolvedValueOnce({}) // PutCommand
      .mockResolvedValueOnce({}); // Athena UpdateCommand

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });

    await runHandler();

    const putCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.Item?.entityType === 'GLOBAL_HOURLY_SUMMARY'
    );
    expect(putCall).toBeDefined();
    expect(putCall![0].input.Item.PK).toBe('GLOBAL#METRICS');
    expect(putCall![0].input.Item.SK).toBe(`HOURLY_SUMMARY#${hourBucket}`);
    expect(putCall![0].input.Item.connections_made).toBe(15);
    expect(putCall![0].input.Item.meetings_scheduled).toBe(5);
    expect(putCall![0].input.Item.leads_captured).toBe(22);
    expect(putCall![0].input.Item.orders_created).toBe(8);
    expect(putCall![0].input.Item.messages_sent).toBe(300);
    expect(putCall![0].input.Item.GSI1PK).toBe('GLOBAL_HOURLY_SUMMARY');
    expect(putCall![0].input.Item.GSI1SK).toBe(hourBucket);
  });

  it('skips PutCommand when no item matches the current hour bucket', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({
        Items: [{ SK: 'AGGREGATE#HOUR#2024-01-15T09', connections_made: 1 }], // wrong hour
      })
      .mockResolvedValueOnce({}); // Athena UpdateCommand

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });

    await runHandler();

    const putCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.Item?.entityType === 'GLOBAL_HOURLY_SUMMARY'
    );
    expect(putCall).toBeUndefined();
  });

  it('defaults all numeric fields to 0 when absent from the matching item', async () => {
    const hourBucket = '2024-01-15T13';
    mockDynamoSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Items: [{ SK: `AGGREGATE#HOUR#${hourBucket}` }] })
      .mockResolvedValueOnce({}) // PutCommand
      .mockResolvedValueOnce({}); // Athena UpdateCommand

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-hourly' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });

    await runHandler();

    const putCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.Item?.entityType === 'GLOBAL_HOURLY_SUMMARY'
    );
    expect(putCall![0].input.Item.connections_made).toBe(0);
    expect(putCall![0].input.Item.meetings_scheduled).toBe(0);
    expect(putCall![0].input.Item.leads_captured).toBe(0);
    expect(putCall![0].input.Item.orders_created).toBe(0);
    expect(putCall![0].input.Item.messages_sent).toBe(0);
  });
});

// runAthenaHourlyRollup

describe('runAthenaHourlyRollup', () => {
  it('uses the correct workgroup and Glue database', async () => {
    mockAllTasksSuccess();
    await runHandler();

    const startCall = mockAthenaSend.mock.calls[0][0];
    expect(startCall.input.WorkGroup).toBe('test-workgroup');
    expect(startCall.input.QueryExecutionContext.Database).toBe('vemtestanalytics');
  });

  it('SQL scopes to correct year/month/day partition columns', async () => {
    mockAllTasksSuccess();
    await runHandler();

    const sql: string = mockAthenaSend.mock.calls[0][0].input.QueryString;
    expect(sql).toContain("year = '2024'");
    expect(sql).toContain("month = '01'");
    expect(sql).toContain("day = '15'");
  });

  it('SQL groups by event_type and source and aggregates unique dimensions', async () => {
    mockAllTasksSuccess();
    await runHandler();

    const sql: string = mockAthenaSend.mock.calls[0][0].input.QueryString;
    expect(sql).toContain('GROUP BY event_type, source');
    expect(sql).toContain('COUNT(DISTINCT user_id) AS unique_users');
    expect(sql).toContain('COUNT(DISTINCT event_context_id) AS unique_events');
  });

  it('records a SUCCEEDED Athena job UpdateCommand in DynamoDB', async () => {
    mockAllTasksSuccess();
    await runHandler();

    const updateCall = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':status'] === 'SUCCEEDED'
    );
    expect(updateCall).toBeDefined();
    expect(updateCall![0].input.Key.PK).toBe('ANALYTICS#ATHENA_JOBS');
    expect(updateCall![0].input.Key.SK).toMatch(/^HOURLY#2024-01-15T13/);
    expect(updateCall![0].input.ExpressionAttributeValues[':qid']).toBe('exec-hourly');
    expect(updateCall![0].input.ExpressionAttributeValues[':type']).toBe('ATHENA_JOB');
  });

  it('does not write a job record when Athena returns FAILED state', async () => {
    mockDynamoSend.mockResolvedValue({ Items: [] });
    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-fail' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.FAILED } } });

    await runHandler();

    const successUpdate = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':status'] === 'SUCCEEDED'
    );
    expect(successUpdate).toBeUndefined();
  });

  it('does not write a job record when Athena returns CANCELLED state', async () => {
    mockDynamoSend.mockResolvedValue({ Items: [] });
    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-cancel' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.CANCELLED } } });

    await runHandler();

    const successUpdate = mockDynamoSend.mock.calls.find(
      (c) => c[0].input?.ExpressionAttributeValues?.[':status'] === 'SUCCEEDED'
    );
    expect(successUpdate).toBeUndefined();
  });

  it('keeps polling until a terminal state is returned', async () => {
    mockDynamoSend.mockResolvedValue({ Items: [] });
    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-poll' })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.RUNNING } } })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.RUNNING } } })
      .mockResolvedValueOnce({ QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } } });
    mockDynamoSend.mockResolvedValueOnce({});

    // Need more timer advances for 3 polls
    await runHandler(6);

    // 1 StartQueryExecution + 3 GetQueryExecution polls
    expect(mockAthenaSend).toHaveBeenCalledTimes(4);
  });
});

// Period calculation

describe('period calculation', () => {
  it('periodEnd is the top of the current hour regardless of minutes/seconds', async () => {
    jest.setSystemTime(new Date('2024-06-20T09:47:33.123Z'));
    mockAllTasksSuccess();
    await runHandler();

    const sql: string = mockAthenaSend.mock.calls[0][0].input.QueryString;
    expect(sql).toContain("timestamp <  TIMESTAMP '2024-06-20 09:00:00.000'");
  });

  it('periodStart is exactly one hour before periodEnd', async () => {
    jest.setSystemTime(new Date('2024-06-20T09:47:33.123Z'));
    mockAllTasksSuccess();
    await runHandler();

    const sql: string = mockAthenaSend.mock.calls[0][0].input.QueryString;
    expect(sql).toContain("timestamp >= TIMESTAMP '2024-06-20 08:00:00.000'");
  });

  it('handles midnight boundary — rolls back to previous day hour 23', async () => {
    jest.setSystemTime(new Date('2024-03-01T00:25:00.000Z'));
    mockAllTasksSuccess();
    await runHandler();

    const sql: string = mockAthenaSend.mock.calls[0][0].input.QueryString;
    expect(sql).toContain("timestamp >= TIMESTAMP '2024-02-29 23:00:00.000'");
    expect(sql).toContain("timestamp <  TIMESTAMP '2024-03-01 00:00:00.000'");
  });
});