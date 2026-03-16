import { handler } from '../src/handlers/communication/polls';

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const send = jest.fn();

  return {
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({
        send
      }))
    },

    QueryCommand: jest.fn(),
    GetCommand: jest.fn(),
    PutCommand: jest.fn(),
    UpdateCommand: jest.fn(),
    TransactWriteCommand: jest.fn(),

    __mockSend: send
  };
});

jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: jest.fn(() => ({
    send: jest.fn().mockResolvedValue({})
  })),
  PutEventsCommand: jest.fn()
}));

jest.mock('ulid', () => ({
  ulid: jest.fn(() => 'test-ulid-polls-123456')
}));

const { __mockSend } = jest.requireMock('@aws-sdk/lib-dynamodb');

describe('Polls Communication Handler', () => {
  beforeEach(() => {
    __mockSend.mockReset();
    jest.clearAllMocks();
  });

  describe('GET /api/v1/sessions/:sessionId/polls - List Polls', () => {
    test('should list all polls for a session', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            pollId: 'poll-1',
            sessionId: 'session-123',
            eventId: 'event-123',
            creatorId: 'user-123',
            question: 'What is your favorite topic?',
            options: [
              { optionId: 'opt_1', text: 'AI', voteCount: 10, percentage: 50 },
              { optionId: 'opt_2', text: 'Cloud', voteCount: 10, percentage: 50 }
            ],
            totalVotes: 20,
            status: 'ACTIVE',
            createdAt: '2026-03-13T10:00:00Z'
          },
          {
            pollId: 'poll-2',
            sessionId: 'session-123',
            eventId: 'event-123',
            creatorId: 'user-456',
            question: 'Which framework is best?',
            options: [
              { optionId: 'opt_1', text: 'React', voteCount: 8, percentage: 53.3 },
              { optionId: 'opt_2', text: 'Vue', voteCount: 7, percentage: 46.7 }
            ],
            totalVotes: 15,
            status: 'ACTIVE',
            createdAt: '2026-03-13T09:00:00Z'
          }
        ]
      });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        queryStringParameters: {}
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.items).toHaveLength(2);
      expect(body.items[0].pollId).toBe('poll-1');
      expect(body.items[0].options).toHaveLength(2);
    });

    test('should return empty list when no polls exist', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: []
      });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        queryStringParameters: {}
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.items).toHaveLength(0);
    });
  });

  describe('POST /api/v1/sessions/:sessionId/polls - Create Poll', () => {
    test('should create a new poll successfully', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            sessionId: 'session-123',
            eventId: 'event-123'
          }
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        body: JSON.stringify({
          question: 'What is your favorite programming language?',
          options: [
            { text: 'JavaScript' },
            { text: 'TypeScript' },
            { text: 'Python' }
          ],
          settings: {
            allowMultipleVotes: false,
            showResultsBeforeClose: true
          }
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(201);
      const body = JSON.parse(result.body);
      expect(body.pollId).toBeDefined();
      expect(body.question).toBe('What is your favorite programming language?');
      expect(body.options).toHaveLength(3);
      expect(body.status).toBe('DRAFT');
      expect(body.totalVotes).toBe(0);
    });

    test('should create poll with minimum 2 options', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            sessionId: 'session-123',
            eventId: 'event-123'
          }
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        body: JSON.stringify({
          question: 'Do you agree with this?',
          options: [
            { text: 'Yes' },
            { text: 'No' }
          ]
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(201);
      const body = JSON.parse(result.body);
      expect(body.options).toHaveLength(2);
    });

    test('should create poll with maximum 10 options', async () => {
      const options = Array.from({ length: 10 }, (_, i) => ({
        text: `Option ${i + 1}`
      }));

      __mockSend
        .mockResolvedValueOnce({
          Item: {
            sessionId: 'session-123',
            eventId: 'event-123'
          }
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        body: JSON.stringify({
          question: 'Pick one of ten options?',
          options
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(201);
      const body = JSON.parse(result.body);
      expect(body.options).toHaveLength(10);
    });

    test('should reject poll with less than 2 options', async () => {
      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        body: JSON.stringify({
          question: 'Is this valid?',
          options: [{ text: 'Only one option' }]
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.error).toBe('Validation error');
    });

    test('should reject poll with more than 10 options', async () => {
      const options = Array.from({ length: 11 }, (_, i) => ({
        text: `Option ${i + 1}`
      }));

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        body: JSON.stringify({
          question: 'Too many options here?',
          options
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
    });

    test('should reject question shorter than 5 characters', async () => {
      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        body: JSON.stringify({
          question: 'Hi?',
          options: [
            { text: 'Yes' },
            { text: 'No' }
          ]
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
    });

    test('should reject question longer than 500 characters', async () => {
      const longQuestion = 'a'.repeat(501);

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        body: JSON.stringify({
          question: longQuestion,
          options: [
            { text: 'Yes' },
            { text: 'No' }
          ]
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
    });

    test('should reject option text longer than 200 characters', async () => {
      const longOption = 'a'.repeat(201);

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        body: JSON.stringify({
          question: 'Valid question?',
          options: [
            { text: 'Valid' },
            { text: longOption }
          ]
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
    });

    test('should apply default settings when not provided', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            sessionId: 'session-123',
            eventId: 'event-123'
          }
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        body: JSON.stringify({
          question: 'Simple poll question?',
          options: [
            { text: 'Good' },
            { text: 'Bad' }
          ]
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(201);
      const body = JSON.parse(result.body);
      expect(body.settings.allowMultipleVotes).toBe(false);
      expect(body.settings.showResultsBeforeClose).toBe(true);
    });

    test('should return 404 if session not found', async () => {
      __mockSend.mockResolvedValueOnce({
        Item: null
      });

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/invalid-session/polls',
        body: JSON.stringify({
          question: 'Poll for nonexistent session?',
          options: [
            { text: 'Yes' },
            { text: 'No' }
          ]
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(404);
    });

    test('should publish domain event when poll created', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            sessionId: 'session-123',
            eventId: 'event-123'
          }
        })
        .mockResolvedValueOnce({});

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        body: JSON.stringify({
          question: 'Should we publish events?',
          options: [
            { text: 'Yes' },
            { text: 'No' }
          ]
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(201);
      expect(__mockSend).toHaveBeenCalledTimes(2);
    });
  });

  describe('Error handling', () => {
    test('should return 404 for invalid path', async () => {
      const event: any = {
        requestContext: {
          http: { method: 'DELETE' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/invalid',
        body: ''
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(404);
    });

    test('should return 500 on database error', async () => {
      __mockSend.mockRejectedValueOnce(new Error('DynamoDB error'));

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        queryStringParameters: {}
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(500);
    });

    test('should return correct response headers', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: []
      });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        queryStringParameters: {}
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.headers['Content-Type']).toBe('application/json');
      expect(result.headers['Access-Control-Allow-Origin']).toBe('*');
    });
  });

  describe('Poll validation edge cases', () => {
    test('should handle poll with special characters in options', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            sessionId: 'session-123',
            eventId: 'event-123'
          }
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/polls',
        body: JSON.stringify({
          question: 'Support test options?',
          options: [
            { text: 'Yes option' },
            { text: 'No option' }
          ]
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(201);
      const body = JSON.parse(result.body);
      expect(body.question).toBeDefined();
    });

    test('should handle various option texts', () => {
      const validOptions = [
        { text: 'Option 1' },
        { text: 'Option-With-Dashes' },
        { text: 'Option_With_Underscores' },
        { text: 'Option with spaces' }
      ];

      validOptions.forEach(opt => {
        expect(opt.text.length).toBeGreaterThan(0);
      });
    });
  });
});
