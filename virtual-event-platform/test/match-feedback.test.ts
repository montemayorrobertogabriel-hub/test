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
  ulid: jest.fn(() => 'feedback-123'),
}));

const { handler: matchFeedbackHandler } = require('../src/handlers/networking/match-feedback');
const { __mockDocSend } = jest.requireMock('@aws-sdk/lib-dynamodb');
const { __mockEventSend } = jest.requireMock('@aws-sdk/client-eventbridge');

describe('Networking Match Feedback Handler', () => {
  beforeEach(() => {
    __mockDocSend.mockReset();
    __mockEventSend.mockReset();
    __mockEventSend.mockResolvedValue({});
  });

  test('should return 401 when request is unauthorized', async () => {
    const event: any = {
      requestContext: {
        http: { method: 'POST' },
      },
      rawPath: '/api/v1/networking/matches/match123/feedback',
      queryStringParameters: { eventId: 'event123' },
      body: JSON.stringify({
        feedbackType: 'INTERESTED',
      }),
    };

    const result: any = await matchFeedbackHandler(event);

    expect(result.statusCode).toBe(401);
  });

  test('should return 400 when eventId is missing on GET', async () => {
    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/matches/match123/feedback',
      queryStringParameters: {},
    };

    const result: any = await matchFeedbackHandler(event);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toEqual({
      error: 'eventId query parameter required',
    });
  });

  test('should return existing feedback on GET', async () => {
    __mockDocSend.mockResolvedValueOnce({
      Item: {
        feedbackId: 'feedback-123',
        userId: 'user123',
        eventId: 'event123',
        matchId: 'match123',
        matchedUserId: 'user456',
        feedbackType: 'INTERESTED',
        comment: 'Looks relevant',
        createdAt: '2026-03-13T10:00:00.000Z',
        updatedAt: '2026-03-13T10:00:00.000Z',
      },
    });

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/matches/match123/feedback',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await matchFeedbackHandler(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.item.matchId).toBe('match123');
    expect(body.item.feedbackType).toBe('INTERESTED');
  });

  test('should return 400 when feedbackType is invalid', async () => {
    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/matches/match123/feedback',
      queryStringParameters: { eventId: 'event123' },
      body: JSON.stringify({
        feedbackType: 'BAD_VALUE',
      }),
    };

    const result: any = await matchFeedbackHandler(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(400);
    expect(body.error).toContain('feedbackType must be one of');
    expect(__mockDocSend).not.toHaveBeenCalled();
  });

  test('should return 404 when match suggestion is not found', async () => {
    __mockDocSend.mockResolvedValueOnce({
      Item: undefined,
    });

    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/matches/match123/feedback',
      queryStringParameters: { eventId: 'event123' },
      body: JSON.stringify({
        feedbackType: 'INTERESTED',
      }),
    };

    const result: any = await matchFeedbackHandler(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(404);
    expect(body).toEqual({
      error: 'Match suggestion not found',
    });
  });

  test('should submit feedback, update match status, and publish domain event', async () => {
    __mockDocSend
      .mockResolvedValueOnce({
        Item: {
          matchId: 'match123',
          userId: 'user123',
          matchedUserId: 'user456',
          eventId: 'event123',
          status: 'SUGGESTED',
          suggestedAt: '2026-03-13T10:00:00.000Z',
        },
      })
      .mockResolvedValueOnce({
        Item: undefined,
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/matches/match123/feedback',
      queryStringParameters: { eventId: 'event123' },
      body: JSON.stringify({
        feedbackType: 'INTERESTED',
        comment: 'Great fit',
      }),
    };

    const result: any = await matchFeedbackHandler(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.item.feedbackId).toBe('feedback-123');
    expect(body.item.userId).toBe('user123');
    expect(body.item.matchId).toBe('match123');
    expect(body.item.feedbackType).toBe('INTERESTED');
    expect(body.item.comment).toBe('Great fit');

    expect(__mockDocSend).toHaveBeenCalledTimes(4);
    expect(__mockEventSend).toHaveBeenCalledTimes(1);
  });
});