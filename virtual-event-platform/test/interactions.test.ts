export {};

process.env.MAIN_TABLE_NAME = 'vem-test-main-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'vem-test-domain-events';

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const send = jest.fn();

  return {
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({
        send,
      })),
    },

    GetCommand: jest.fn(),
    PutCommand: jest.fn(),
    QueryCommand: jest.fn(),
    UpdateCommand: jest.fn(),

    __mockDocSend: send,
  };
});

jest.mock('@aws-sdk/client-eventbridge', () => {
  const send = jest.fn().mockResolvedValue({});

  return {
    EventBridgeClient: jest.fn(() => ({
      send,
    })),
    PutEventsCommand: jest.fn(),
    __mockEventSend: send,
  };
});

jest.mock('ulid', () => ({
  ulid: jest.fn(() => 'interaction-123'),
}));

const { handler: interactionsHandler } = require('../src/handlers/networking/interactions');
const { __mockDocSend } = jest.requireMock('@aws-sdk/lib-dynamodb');
const { __mockEventSend } = jest.requireMock('@aws-sdk/client-eventbridge');

describe('Networking Interactions Handler', () => {
  beforeEach(() => {
    __mockDocSend.mockReset();
    __mockEventSend.mockReset();
    __mockEventSend.mockResolvedValue({});
  });

  test('should return 401 when request is unauthorized', async () => {
    const event: any = {
      requestContext: {
        http: { method: 'GET' },
      },
      rawPath: '/api/v1/networking/interactions',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await interactionsHandler(event);

    expect(result.statusCode).toBe(401);
  });

  test('should return 400 when eventId is missing on GET', async () => {
    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/interactions',
      queryStringParameters: {},
    };

    const result: any = await interactionsHandler(event);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toEqual({
      error: 'eventId query parameter required',
    });
  });

  test('should return interactions list on GET', async () => {
    __mockDocSend.mockResolvedValueOnce({
      Items: [
        {
          interactionId: 'interaction-1',
          userId: 'user123',
          eventId: 'event123',
          interactionType: 'PROFILE_VIEWED',
          targetUserId: 'user456',
          recordedAt: '2026-03-13T10:00:00.000Z',
        },
      ],
    });

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/interactions',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await interactionsHandler(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].interactionType).toBe('PROFILE_VIEWED');
  });

  test('should return 400 when interactionType is invalid on POST', async () => {
    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/interactions',
      body: JSON.stringify({
        eventId: 'event123',
        interactionType: 'BAD_TYPE',
      }),
    };

    const result: any = await interactionsHandler(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(400);
    expect(body.error).toContain('interactionType must be one of');
    expect(__mockDocSend).not.toHaveBeenCalled();
  });

  test('should return 404 when MATCH_VIEWED references a missing match', async () => {
    __mockDocSend.mockResolvedValueOnce({
      Item: undefined,
    });

    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/interactions',
      body: JSON.stringify({
        eventId: 'event123',
        interactionType: 'MATCH_VIEWED',
        matchId: 'match123',
      }),
    };

    const result: any = await interactionsHandler(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(404);
    expect(body).toEqual({
      error: 'Match suggestion not found',
    });
  });

  test('should record MATCH_VIEWED interaction, update match status, and publish event', async () => {
    __mockDocSend
      .mockResolvedValueOnce({
        Item: {
          matchId: 'match123',
          userId: 'user123',
          eventId: 'event123',
          status: 'SUGGESTED',
        },
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/interactions',
      body: JSON.stringify({
        eventId: 'event123',
        interactionType: 'MATCH_VIEWED',
        matchId: 'match123',
      }),
    };

    const result: any = await interactionsHandler(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(201);
    expect(body.item.interactionId).toBe('interaction-123');
    expect(body.item.userId).toBe('user123');
    expect(body.item.eventId).toBe('event123');
    expect(body.item.interactionType).toBe('MATCH_VIEWED');
    expect(body.item.matchId).toBe('match123');

    expect(__mockDocSend).toHaveBeenCalledTimes(3);
    expect(__mockEventSend).toHaveBeenCalledTimes(1);
  });

  test('should record PROFILE_VIEWED interaction with target user', async () => {
    __mockDocSend.mockResolvedValueOnce({});

    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/interactions',
      body: JSON.stringify({
        eventId: 'event123',
        interactionType: 'PROFILE_VIEWED',
        targetUserId: 'user456',
        metadata: {
          source: 'match-card',
        },
      }),
    };

    const result: any = await interactionsHandler(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(201);
    expect(body.item.interactionId).toBe('interaction-123');
    expect(body.item.targetUserId).toBe('user456');
    expect(body.item.metadata.source).toBe('match-card');

    expect(__mockDocSend).toHaveBeenCalledTimes(1);
    expect(__mockEventSend).toHaveBeenCalledTimes(1);
  });
});