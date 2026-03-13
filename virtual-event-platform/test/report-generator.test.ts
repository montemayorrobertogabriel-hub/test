// test/report-generator.test.ts
import { APIGatewayProxyEvent } from 'aws-lambda';
import { QueryExecutionState } from '@aws-sdk/client-athena';

// AWS SDK Mocks

const mockDynamoSend = jest.fn();
const mockAthenaSend = jest.fn();
const mockS3Send     = jest.fn();

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({})),
}));

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn().mockReturnValue({ send: mockDynamoSend }),
  },
  GetCommand:    jest.fn().mockImplementation((input) => ({ input })),
  PutCommand:    jest.fn().mockImplementation((input) => ({ input })),
  UpdateCommand: jest.fn().mockImplementation((input) => ({ input })),
  QueryCommand:  jest.fn().mockImplementation((input) => ({ input })),
}));

jest.mock('@aws-sdk/client-athena', () => ({
  AthenaClient: jest.fn().mockImplementation(() => ({ send: mockAthenaSend })),
  StartQueryExecutionCommand:  jest.fn().mockImplementation((input) => ({ input })),
  GetQueryExecutionCommand:    jest.fn().mockImplementation((input) => ({ input })),
  GetQueryResultsCommand:      jest.fn().mockImplementation((input) => ({ input })),
  QueryExecutionState: {
    SUCCEEDED: 'SUCCEEDED',
    FAILED:    'FAILED',
    CANCELLED: 'CANCELLED',
    RUNNING:   'RUNNING',
  },
}));

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client:         jest.fn().mockImplementation(() => ({ send: mockS3Send })),
  PutObjectCommand: jest.fn().mockImplementation((input) => ({ input })),
  GetObjectCommand: jest.fn().mockImplementation((input) => ({ input })),
}));

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn().mockResolvedValue('https://s3.example.com/signed-url?token=abc'),
}));

jest.mock('ulid', () => ({ ulid: jest.fn().mockReturnValue('01HTEST000000000000000000') }));

// ─── Shared utils — single mock covers both ESM named imports and CJS require ─

jest.mock('../src/shared/utils/types', () => ({
  REPORT_TYPES: [
    'ATTENDANCE', 'REVENUE', 'ENGAGEMENT', 'LEADS',
    'EXHIBITOR_ROI', 'SESSION_FEEDBACK', 'NETWORKING', 'CUSTOM',
  ],
  success: jest.fn().mockImplementation((data, statusCode = 200) => ({
    statusCode,
    body: JSON.stringify(data),
  })),
  error: jest.fn().mockImplementation((message, statusCode = 400, details?) => ({
    statusCode,
    body: JSON.stringify({ error: message, ...(details ? { details } : {}) }),
  })),
  getCorsHeaders: jest.fn().mockReturnValue({
    'Access-Control-Allow-Origin':      'https://example.com',
    'Access-Control-Allow-Headers':     'Content-Type,Authorization',
    'Access-Control-Allow-Methods':     'OPTIONS,POST,GET,PATCH,DELETE,PUT',
    'Access-Control-Allow-Credentials': 'true',
  }),
  getEnvironmentSpecificOrigins: jest.fn().mockReturnValue(['http://localhost:3000']),
  getAllowedOrigins:              jest.fn().mockReturnValue(['http://localhost:3000']),
}));

// Env Vars
process.env.MAIN_TABLE_NAME  = 'test-table';
process.env.DATA_LAKE_BUCKET = 'test-bucket';
process.env.ATHENA_WORKGROUP = 'test-workgroup';
process.env.ENVIRONMENT      = 'test';

// Import handler AFTER all mocks are registered

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handler } = require('../src/handlers/analytics/report-generator');

// Helpers

function makeEvent(overrides: Partial<APIGatewayProxyEvent> = {}): APIGatewayProxyEvent {
  return {
    httpMethod:            'GET',
    path:                  '/',
    resource:              '/',
    headers:               { origin: 'https://example.com' },
    multiValueHeaders:     {},
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    pathParameters:        null,
    stageVariables:        null,
    body:                  null,
    isBase64Encoded:       false,
    requestContext: {
      authorizer: {
        claims: { sub: 'user-123', 'cognito:username': 'testuser' },
      },
      accountId:        '123456789',
      apiId:            'api-id',
      httpMethod:       'GET',
      identity:         {} as never,
      path:             '/',
      protocol:         'HTTP/1.1',
      requestId:        'req-123',
      requestTime:      '',
      requestTimeEpoch: 0,
      resourceId:       '',
      resourcePath:     '/',
      stage:            'test',
    },
    ...overrides,
  } as APIGatewayProxyEvent;
}

function makeReportBody(overrides = {}) {
  return JSON.stringify({
    reportType:  'ATTENDANCE',
    eventId:     'event-abc',
    periodStart: '2024-01-01T00:00:00.000Z',
    periodEnd:   '2024-01-02T00:00:00.000Z',
    ...overrides,
  });
}

/** Compose the three sequential Athena calls: start → poll → results */
function mockAthenaSuccess(rows: Record<string, string>[] = []) {
  const headerData = Object.keys(rows[0] ?? {}).map((k) => ({ VarCharValue: k }));
  const rowData    = rows.map((r) => ({
    Data: Object.values(r).map((v) => ({ VarCharValue: v })),
  }));

  mockAthenaSend
    .mockResolvedValueOnce({ QueryExecutionId: 'exec-123' })
    .mockResolvedValueOnce({
      QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } },
    })
    .mockResolvedValueOnce({
      ResultSet: { Rows: [{ Data: headerData }, ...rowData] },
    });
}

/** Flush all pending microtasks and fake timers so fire-and-forget chains settle */
async function flushAsync() {
  await Promise.resolve();
  await jest.runAllTimersAsync();
  await Promise.resolve();
  await Promise.resolve();
}

// Test lifecycle
beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

// CORS / Auth

describe('CORS and authentication', () => {
  it('returns 200 for OPTIONS preflight', async () => {
    const res = await handler(makeEvent({ httpMethod: 'OPTIONS' }));
    expect(res.statusCode).toBe(200);
  });

  it('returns 401 when no auth claims present', async () => {
    const res = await handler(makeEvent({
      httpMethod:     'POST',
      path:           '/api/v1/analytics/reports',
      resource:       '/api/v1/analytics/reports',
      requestContext: { authorizer: undefined } as never,
    }));
    expect(res.statusCode).toBe(401);
  });

  it('returns 404 for unknown routes', async () => {
    const res = await handler(makeEvent({
      httpMethod: 'DELETE',
      path:       '/api/v1/analytics/unknown',
      resource:   '/api/v1/analytics/unknown',
    }));
    expect(res.statusCode).toBe(404);
  });
});

// POST /api/v1/analytics/reports

describe('POST /api/v1/analytics/reports — generateReport', () => {
  const postEvent = (body: string | null) =>
    makeEvent({
      httpMethod: 'POST',
      path:       '/api/v1/analytics/reports',
      resource:   '/api/v1/analytics/reports',
      body,
    });

  it('creates a PENDING report and returns 202', async () => {
    mockDynamoSend.mockResolvedValueOnce({});
    mockAthenaSend.mockRejectedValue(new Error('async ignored'));

    const res  = await handler(postEvent(makeReportBody()));
    const body = JSON.parse(res.body);
    expect(res.statusCode).toBe(202);
    expect(body.reportId).toBe('01HTEST000000000000000000');
    expect(body.status).toBe('PENDING');
  });

  it('returns 400 for invalid body — missing required fields', async () => {
    const res = await handler(postEvent(JSON.stringify({ reportType: 'ATTENDANCE' })));
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for invalid reportType', async () => {
    const res = await handler(postEvent(makeReportBody({ reportType: 'INVALID_TYPE' })));
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for malformed JSON body', async () => {
    const res = await handler(postEvent('not-json'));
    expect(res.statusCode).toBe(400);
  });

  it('returns 400 for invalid periodStart format', async () => {
    const res = await handler(postEvent(makeReportBody({ periodStart: '2024-01-01' })));
    expect(res.statusCode).toBe(400);
  });

  it('writes to DynamoDB with correct key structure', async () => {
    mockDynamoSend.mockResolvedValueOnce({});
    mockAthenaSend.mockRejectedValue(new Error('async ignored'));

    await handler(postEvent(makeReportBody()));

    const putCall = mockDynamoSend.mock.calls[0][0];
    expect(putCall.input.Item).toMatchObject({
      PK:         'REPORT#01HTEST000000000000000000',
      SK:         'METADATA',
      GSI1PK:     'USER#user-123',
      GSI2PK:     'EVENT#event-abc',
      reportType: 'ATTENDANCE',
      eventId:    'event-abc',
      status:     'PENDING',
    });
  });

  it('accepts optional booth filters', async () => {
    mockDynamoSend.mockResolvedValueOnce({});
    mockAthenaSend.mockRejectedValue(new Error('async ignored'));

    const res = await handler(postEvent(makeReportBody({
      filters: { boothIds: ['booth-1', 'booth-2'] },
    })));
    expect(res.statusCode).toBe(202);
  });

  it('accepts CUSTOM report type with customQuery parameter', async () => {
    mockDynamoSend.mockResolvedValueOnce({});
    mockAthenaSend.mockRejectedValue(new Error('async ignored'));

    const res = await handler(postEvent(makeReportBody({
      reportType: 'CUSTOM',
      parameters: { customQuery: 'SELECT 1' },
    })));
    expect(res.statusCode).toBe(202);
  });
});

// GET /api/v1/analytics/reports/{reportId}

describe('GET /api/v1/analytics/reports/{reportId} — getReport', () => {
  const getEvent = (reportId: string, userId = 'user-123') =>
    makeEvent({
      httpMethod:     'GET',
      path:           `/api/v1/analytics/reports/${reportId}`,
      resource:       '/api/v1/analytics/reports/{reportId}',
      pathParameters: { reportId },
      requestContext: { authorizer: { claims: { sub: userId } } } as never,
    });

  it('returns the report item for the owner', async () => {
    mockDynamoSend.mockResolvedValueOnce({
      Item: { PK: 'REPORT#report-1', SK: 'METADATA', requestedBy: 'user-123', status: 'COMPLETED' },
    });
    const res = await handler(getEvent('report-1'));
    expect(res.statusCode).toBe(200);
  });

  it('returns 404 when report does not exist', async () => {
    mockDynamoSend.mockResolvedValueOnce({ Item: undefined });
    const res = await handler(getEvent('nonexistent'));
    expect(res.statusCode).toBe(404);
  });

  it('returns 403 when report belongs to another user', async () => {
    mockDynamoSend.mockResolvedValueOnce({
      Item: { PK: 'REPORT#report-1', SK: 'METADATA', requestedBy: 'other-user' },
    });
    const res = await handler(getEvent('report-1'));
    expect(res.statusCode).toBe(403);
  });
});

// GET /api/v1/analytics/reports/{reportId}/download

describe('GET /api/v1/analytics/reports/{reportId}/download — downloadReport', () => {
  const downloadEvent = (reportId: string) =>
    makeEvent({
      httpMethod:     'GET',
      path:           `/api/v1/analytics/reports/${reportId}/download`,
      resource:       '/api/v1/analytics/reports/{reportId}/download',
      pathParameters: { reportId },
    });

  const completedItem = {
    PK:          'REPORT#report-1',
    SK:          'METADATA',
    requestedBy: 'user-123',
    status:      'COMPLETED',
    s3Location:  's3://test-bucket/reports/event-abc/ATTENDANCE/report-1.json',
  };

  it('returns a signed download URL for a completed report', async () => {
    mockDynamoSend.mockResolvedValueOnce({ Item: completedItem });

    const res  = await handler(downloadEvent('report-1'));
    const body = JSON.parse(res.body);
    expect(res.statusCode).toBe(200);
    expect(body.downloadUrl).toContain('https://s3.example.com/signed-url');
    expect(body.expiresIn).toBe(3600);
  });

  it('returns 404 when report does not exist', async () => {
    mockDynamoSend.mockResolvedValueOnce({ Item: undefined });
    expect((await handler(downloadEvent('nonexistent'))).statusCode).toBe(404);
  });

  it('returns 403 for a different user', async () => {
    mockDynamoSend.mockResolvedValueOnce({ Item: { ...completedItem, requestedBy: 'other-user' } });
    expect((await handler(downloadEvent('report-1'))).statusCode).toBe(403);
  });

  it('returns 400 when report is still PENDING', async () => {
    mockDynamoSend.mockResolvedValueOnce({ Item: { ...completedItem, status: 'PENDING' } });
    expect((await handler(downloadEvent('report-1'))).statusCode).toBe(400);
  });

  it('returns 500 when s3Location is missing on a COMPLETED report', async () => {
    mockDynamoSend.mockResolvedValueOnce({ Item: { ...completedItem, s3Location: undefined } });
    expect((await handler(downloadEvent('report-1'))).statusCode).toBe(500);
  });
});

// GET /api/v1/analytics/events/{eventId}/reports

describe('GET /api/v1/analytics/events/{eventId}/reports — listReports', () => {
  const listEvent = (eventId: string) =>
    makeEvent({
      httpMethod:     'GET',
      path:           `/api/v1/analytics/events/${eventId}/reports`,
      resource:       '/api/v1/analytics/events/{eventId}/reports',
      pathParameters: { eventId },
    });

  it('returns only reports matching the requested eventId', async () => {
    mockDynamoSend.mockResolvedValueOnce({
      Items: [
        { reportId: 'r1', eventId: 'event-abc', requestedBy: 'user-123' },
        { reportId: 'r2', eventId: 'event-xyz', requestedBy: 'user-123' }, // filtered out
      ],
    });

    const res  = await handler(listEvent('event-abc'));
    const body = JSON.parse(res.body);
    expect(res.statusCode).toBe(200);
    expect(body.reports).toHaveLength(1);
    expect(body.reports[0].reportId).toBe('r1');
    expect(body.total).toBe(1);
  });

  it('returns empty list when user has no reports for the event', async () => {
    mockDynamoSend.mockResolvedValueOnce({ Items: [] });

    const res  = await handler(listEvent('event-abc'));
    const body = JSON.parse(res.body);
    expect(res.statusCode).toBe(200);
    expect(body.reports).toHaveLength(0);
    expect(body.total).toBe(0);
  });

  it('queries GSI1 with the correct user partition key', async () => {
    mockDynamoSend.mockResolvedValueOnce({ Items: [] });
    await handler(listEvent('event-abc'));

    const queryCall = mockDynamoSend.mock.calls[0][0];
    expect(queryCall.input.IndexName).toBe('GSI1');
    expect(queryCall.input.ExpressionAttributeValues[':pk']).toBe('USER#user-123');
  });
});

// processReport — background Athena pipeline

describe('processReport — background Athena pipeline', () => {
  const postEvent = () => makeEvent({
    httpMethod: 'POST',
    path:       '/api/v1/analytics/reports',
    resource:   '/api/v1/analytics/reports',
    body:       makeReportBody(),
  });

  it('transitions PENDING → PROCESSING → COMPLETED and uploads to S3', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({}) // PutCommand   — initial record
      .mockResolvedValueOnce({}) // UpdateCommand — PROCESSING
      .mockResolvedValueOnce({}); // UpdateCommand — COMPLETED

    mockAthenaSuccess([
      { event_type: 'TicketCheckedIn', event_count: '42', unique_users: '30' },
    ]);
    mockS3Send.mockResolvedValueOnce({});

    await handler(postEvent());
    await flushAsync();

    expect(mockS3Send).toHaveBeenCalledTimes(1);
    const s3Call = mockS3Send.mock.calls[0][0];
    expect(s3Call.input.Bucket).toBe('test-bucket');
    expect(s3Call.input.Key).toMatch(/^reports\/event-abc\/ATTENDANCE\//);
    expect(s3Call.input.ContentType).toBe('application/json');

    const updateCalls = mockDynamoSend.mock.calls.filter(
      (c) => c[0].input?.UpdateExpression !== undefined
    );
    expect(
      updateCalls[updateCalls.length - 1][0].input.ExpressionAttributeValues[':status']
    ).toBe('COMPLETED');
  });

  it('marks report as FAILED when Athena returns FAILED state', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-fail' })
      .mockResolvedValueOnce({
        QueryExecution: { Status: { State: QueryExecutionState.FAILED } },
      });

    await handler(postEvent());
    await flushAsync();

    const updateCalls = mockDynamoSend.mock.calls.filter(
      (c) => c[0].input?.UpdateExpression !== undefined
    );
    expect(
      updateCalls[updateCalls.length - 1][0].input.ExpressionAttributeValues[':status']
    ).toBe('FAILED');
  });

  it('marks report as FAILED when S3 upload throws', async () => {
    mockDynamoSend
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    mockAthenaSuccess([{ col: 'val' }]);
    mockS3Send.mockRejectedValueOnce(new Error('S3 unavailable'));

    await handler(postEvent());
    await flushAsync();

    const updateCalls = mockDynamoSend.mock.calls.filter(
      (c) => c[0].input?.UpdateExpression !== undefined
    );
    expect(
      updateCalls[updateCalls.length - 1][0].input.ExpressionAttributeValues[':status']
    ).toBe('FAILED');
  });
});

// buildAthenaQuery — SQL shape per report type

describe('buildAthenaQuery — SQL correctness per report type', () => {
  async function captureQuery(reportType: string, extraBody = {}): Promise<string> {
    mockDynamoSend.mockResolvedValue({});
    mockAthenaSend
      .mockResolvedValueOnce({ QueryExecutionId: 'exec-q' })
      .mockResolvedValueOnce({
        QueryExecution: { Status: { State: QueryExecutionState.SUCCEEDED } },
      })
      .mockResolvedValueOnce({ ResultSet: { Rows: [] } });
    mockS3Send.mockResolvedValueOnce({});

    await handler(makeEvent({
      httpMethod: 'POST',
      path:       '/api/v1/analytics/reports',
      resource:   '/api/v1/analytics/reports',
      body:       makeReportBody({ reportType, ...extraBody }),
    }));
    await flushAsync();

    return mockAthenaSend.mock.calls[0][0].input.QueryString as string;
  }

  it('ATTENDANCE — selects TicketCheckedIn, counts unique users and sessions', async () => {
    const sql = await captureQuery('ATTENDANCE');
    expect(sql).toContain('TicketCheckedIn');
    expect(sql).toContain('COUNT(DISTINCT user_id)');
    expect(sql).toContain('COUNT(DISTINCT session_id)');
  });

  it('REVENUE — selects OrderCreated, counts total_transactions', async () => {
    const sql = await captureQuery('REVENUE');
    expect(sql).toContain('OrderCreated');
    expect(sql).toContain('total_transactions');
  });

  it('ENGAGEMENT — groups by session_id, counts ChatMessageSent', async () => {
    const sql = await captureQuery('ENGAGEMENT');
    expect(sql).toContain('GROUP BY session_id');
    expect(sql).toContain('ChatMessageSent');
  });

  it('LEADS — groups by booth_id, counts LeadCaptured', async () => {
    const sql = await captureQuery('LEADS');
    expect(sql).toContain('GROUP BY booth_id');
    expect(sql).toContain('LeadCaptured');
  });

  it('EXHIBITOR_ROI — includes lead_conversion_rate with NULLIF guard', async () => {
    const sql = await captureQuery('EXHIBITOR_ROI');
    expect(sql).toContain('lead_conversion_rate');
    expect(sql).toContain('NULLIF');
  });

  it('SESSION_FEEDBACK — uses json_extract_scalar to compute avg_rating', async () => {
    const sql = await captureQuery('SESSION_FEEDBACK');
    expect(sql).toContain('json_extract_scalar');
    expect(sql).toContain('avg_rating');
  });

  it('NETWORKING — selects ConnectionAccepted and MeetingScheduled', async () => {
    const sql = await captureQuery('NETWORKING');
    expect(sql).toContain('ConnectionAccepted');
    expect(sql).toContain('MeetingScheduled');
  });

  it('CUSTOM — passes customQuery through verbatim', async () => {
    const sql = await captureQuery('CUSTOM', { parameters: { customQuery: 'SELECT 42 AS answer' } });
    expect(sql).toBe('SELECT 42 AS answer');
  });

  it('all queries scope to the correct eventId', async () => {
    const sql = await captureQuery('ATTENDANCE');
    expect(sql).toContain("event_context_id = 'event-abc'");
  });

  it('applies boothId filter when provided for LEADS', async () => {
    const sql = await captureQuery('LEADS', { filters: { boothIds: ['booth-A', 'booth-B'] } });
    expect(sql).toContain("booth_id IN ('booth-A', 'booth-B')");
  });

  it('applies sessionId filter when provided for ENGAGEMENT', async () => {
    const sql = await captureQuery('ENGAGEMENT', { filters: { sessionIds: ['session-1'] } });
    expect(sql).toContain("session_id IN ('session-1')");
  });
});

// Global error handler

describe('global error handler', () => {
  it('returns 500 when DynamoDB throws unexpectedly', async () => {
    mockDynamoSend.mockRejectedValueOnce(new Error('DynamoDB unavailable'));

    const res = await handler(makeEvent({
      httpMethod:     'GET',
      path:           '/api/v1/analytics/reports/report-1',
      resource:       '/api/v1/analytics/reports/{reportId}',
      pathParameters: { reportId: 'report-1' },
    }));

    expect(res.statusCode).toBe(500);
  });
});