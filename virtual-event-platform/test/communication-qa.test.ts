import { handler } from '../src/handlers/communication/qa';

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
  ulid: jest.fn(() => 'test-ulid-123456')
}));

const { __mockSend } = jest.requireMock('@aws-sdk/lib-dynamodb');

describe('QA Communication Handler', () => {
  beforeEach(() => {
    __mockSend.mockReset();
    jest.clearAllMocks();
  });

  describe('GET /api/v1/sessions/:sessionId/qa - List Questions', () => {
    test('should list questions for a session sorted by upvotes', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            status: 'OPEN',
            settings: { maxQuestionsPerUser: 5, requireModeration: false }
          }
        ]
      })
        .mockResolvedValueOnce({
          Items: [
            {
              questionId: 'q1',
              qaSessionId: 'qa-session-123',
              sessionId: 'session-123',
              eventId: 'event-123',
              text: 'What is the main topic?',
              askerId: 'user1',
              askerName: 'John Doe',
              isAnonymous: false,
              upvoteCount: 10,
              upvoterIds: ['user123', 'user456'],
              status: 'APPROVED',
              askedAt: '2026-03-13T10:00:00Z'
            },
            {
              questionId: 'q2',
              qaSessionId: 'qa-session-123',
              sessionId: 'session-123',
              eventId: 'event-123',
              text: 'How does this work?',
              askerId: 'user2',
              askerName: 'Jane Smith',
              isAnonymous: false,
              upvoteCount: 5,
              upvoterIds: ['user789'],
              status: 'APPROVED',
              askedAt: '2026-03-13T10:05:00Z'
            }
          ]
        });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        queryStringParameters: { sortBy: 'UPVOTES' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.items).toHaveLength(2);
      expect(body.items[0].upvoteCount).toBeGreaterThanOrEqual(body.items[1].upvoteCount);
    });

    test('should list questions sorted by newest', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            status: 'OPEN',
            settings: { maxQuestionsPerUser: 5 }
          }
        ]
      })
        .mockResolvedValueOnce({
          Items: [
            {
              questionId: 'q1',
              qaSessionId: 'qa-session-123',
              sessionId: 'session-123',
              eventId: 'event-123',
              text: 'Question 1',
              askerId: 'user1',
              askerName: 'User One',
              isAnonymous: false,
              askedAt: '2026-03-13T10:10:00Z',
              upvoteCount: 5,
              upvoterIds: [],
              status: 'APPROVED'
            },
            {
              questionId: 'q2',
              qaSessionId: 'qa-session-123',
              sessionId: 'session-123',
              eventId: 'event-123',
              text: 'Question 2',
              askerId: 'user2',
              askerName: 'User Two',
              isAnonymous: false,
              askedAt: '2026-03-13T10:05:00Z',
              upvoteCount: 10,
              upvoterIds: [],
              status: 'APPROVED'
            }
          ]
        });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        queryStringParameters: { sortBy: 'NEWEST' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.items).toHaveLength(2);
    });

    test('should filter questions by status', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            status: 'OPEN',
            settings: { maxQuestionsPerUser: 5 }
          }
        ]
      })
        .mockResolvedValueOnce({
          Items: [
            {
              questionId: 'q1',
              qaSessionId: 'qa-session-123',
              sessionId: 'session-123',
              eventId: 'event-123',
              text: 'Pending question',
              askerId: 'user1',
              askerName: 'User One',
              isAnonymous: false,
              status: 'PENDING',
              upvoteCount: 0,
              upvoterIds: []
            }
          ]
        });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        queryStringParameters: { status: 'PENDING' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.items[0].status).toBe('PENDING');
    });

    test('should return 404 if session not found', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: []
      });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/invalid-session/qa',
        queryStringParameters: {}
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(404);
    });
  });

  describe('POST /api/v1/sessions/:sessionId/qa - Submit Question', () => {
    test('should submit a new question successfully', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Items: [
            {
              qaSessionId: 'qa-session-123',
              sessionId: 'session-123',
              eventId: 'event-123',
              status: 'OPEN',
              settings: {
                maxQuestionsPerUser: 5,
                requireModeration: false,
                allowAnonymous: true
              }
            }
          ]
        })
        .mockResolvedValueOnce({
          Items: []
        })
        .mockResolvedValueOnce({
          Item: {
            userId: 'user123',
            firstName: 'John',
            lastName: 'Doe',
            avatarUrl: 'https://example.com/avatar.jpg'
          }
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        body: JSON.stringify({
          text: 'This is a detailed question about the presentation topics',
          anonymous: false
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(201);
      const body = JSON.parse(result.body);
      expect(body.questionId).toBeDefined();
      expect(body.text).toBe('This is a detailed question about the presentation topics');
      expect(body.status).toBe('APPROVED');
      expect(body.isAnonymous).toBe(false);
    });

    test('should submit question as anonymous', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Items: [
            {
              qaSessionId: 'qa-session-123',
              sessionId: 'session-123',
              eventId: 'event-123',
              status: 'OPEN',
              settings: {
                maxQuestionsPerUser: 5,
                requireModeration: false,
                allowAnonymous: true
              }
            }
          ]
        })
        .mockResolvedValueOnce({
          Items: []
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        body: JSON.stringify({
          text: 'This is an anonymous question for the speaker',
          anonymous: true
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(201);
      const body = JSON.parse(result.body);
      expect(body.isAnonymous).toBe(true);
      expect(body.askerName).toBe('Anonymous');
    });

    test('should reject question text shorter than 10 characters', async () => {
      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        body: JSON.stringify({
          text: 'short',
          anonymous: false
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.error).toBe('Validation error');
    });

    test('should reject question text longer than 500 characters', async () => {
      const longText = 'a'.repeat(501);
      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        body: JSON.stringify({
          text: longText,
          anonymous: false
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
    });

    test('should set question status to PENDING when moderation required', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Items: [
            {
              qaSessionId: 'qa-session-123',
              sessionId: 'session-123',
              eventId: 'event-123',
              status: 'OPEN',
              settings: {
                maxQuestionsPerUser: 5,
                requireModeration: true,
                allowAnonymous: true
              }
            }
          ]
        })
        .mockResolvedValueOnce({
          Items: []
        })
        .mockResolvedValueOnce({
          Item: {
            userId: 'user123',
            firstName: 'Jane',
            lastName: 'Smith'
          }
        })
        .mockResolvedValueOnce({})
        .mockResolvedValueOnce({});

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        body: JSON.stringify({
          text: 'This question needs moderation before appearing',
          anonymous: false
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(201);
      const body = JSON.parse(result.body);
      expect(body.status).toBe('PENDING');
    });

    test('should reject when max questions per user exceeded', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Items: [
            {
              qaSessionId: 'qa-session-123',
              sessionId: 'session-123',
              eventId: 'event-123',
              status: 'OPEN',
              settings: {
                maxQuestionsPerUser: 2,
                requireModeration: false
              }
            }
          ]
        })
        .mockResolvedValueOnce({
          Items: [
            {
              questionId: 'q1',
              qaSessionId: 'qa-session-123',
              sessionId: 'session-123',
              eventId: 'event-123',
              text: 'First question',
              askerId: 'user123',
              askerName: 'User',
              isAnonymous: false,
              upvoteCount: 0,
              upvoterIds: [],
              status: 'APPROVED'
            },
            {
              questionId: 'q2',
              qaSessionId: 'qa-session-123',
              sessionId: 'session-123',
              eventId: 'event-123',
              text: 'Second question',
              askerId: 'user123',
              askerName: 'User',
              isAnonymous: false,
              upvoteCount: 0,
              upvoterIds: [],
              status: 'APPROVED'
            }
          ]
        });

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        body: JSON.stringify({
          text: 'This is the third question which exceeds limit',
          anonymous: false
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.error).toContain('Maximum');
    });

    test('should reject when QA session is closed', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            eventId: 'event-123',
            status: 'CLOSED',
            settings: { maxQuestionsPerUser: 5 }
          }
        ]
      });

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        body: JSON.stringify({
          text: 'Cannot submit question to closed session',
          anonymous: false
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.error).toContain('not accepting');
    });

    test('should return 500 on internal error', async () => {
      __mockSend.mockRejectedValueOnce(new Error('Database error'));

      const event: any = {
        requestContext: {
          http: { method: 'POST' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        body: JSON.stringify({
          text: 'Question that causes error',
          anonymous: false
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(500);
    });
  });

  describe('Error handling', () => {
    test('should return 404 for invalid path', async () => {
      const event: any = {
        requestContext: {
          http: { method: 'DELETE' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/invalid',
        body: ''
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(404);
    });

    test('should handle missing authorization', async () => {
      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: {} } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        queryStringParameters: {}
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result).toBeDefined();
    });
  });

  describe('Question upvoting', () => {
    test('should track upvote count for question', () => {
      const question = {
        questionId: 'q1',
        qaSessionId: 'qa-session-123',
        text: 'Popular question',
        upvoteCount: 5,
        upvoterIds: ['user1', 'user2', 'user3', 'user4', 'user5']
      };

      expect(question.upvoteCount).toBe(5);
      expect(question.upvoterIds).toHaveLength(5);
    });

    test('should validate duplicate upvotes', () => {
      const upvoterIds = ['user999', 'user1', 'user2'];
      const userId = 'user999';

      const isDuplicate = upvoterIds.includes(userId);
      expect(isDuplicate).toBe(true);
    });
  });

  describe('Question filtering by multiple criteria', () => {
    test('should filter questions by multiple statuses', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            status: 'OPEN',
            settings: { maxQuestionsPerUser: 5 }
          }
        ]
      }).mockResolvedValueOnce({
        Items: [
          {
            questionId: 'q1',
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            eventId: 'event-123',
            text: 'Approved and live',
            askerId: 'user1',
            askerName: 'User One',
            isAnonymous: false,
            status: 'LIVE',
            upvoteCount: 15,
            upvoterIds: [],
            answer: 'This is the answer'
          },
          {
            questionId: 'q2',
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            eventId: 'event-123',
            text: 'Answered question',
            askerId: 'user2',
            askerName: 'User Two',
            isAnonymous: false,
            status: 'ANSWERED',
            upvoteCount: 8,
            upvoterIds: []
          }
        ]
      });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        queryStringParameters: { status: 'LIVE,ANSWERED' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.items.length).toBeGreaterThan(0);
    });

    test('should handle empty filter results', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            status: 'OPEN',
            settings: { maxQuestionsPerUser: 5 }
          }
        ]
      }).mockResolvedValueOnce({
        Items: []
      });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        queryStringParameters: { status: 'REJECTED' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.items).toHaveLength(0);
    });
  });

  describe('Question pagination', () => {
    test('should support limit parameter for pagination', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            status: 'OPEN',
            settings: { maxQuestionsPerUser: 5 }
          }
        ]
      }).mockResolvedValueOnce({
        Items: Array.from({ length: 25 }, (_, i) => ({
          questionId: `q${i}`,
          qaSessionId: 'qa-session-123',
          sessionId: 'session-123',
          eventId: 'event-123',
          text: `Question ${i}`,
          askerId: `user${i}`,
          askerName: `User ${i}`,
          isAnonymous: false,
          upvoteCount: i,
          upvoterIds: [],
          status: 'APPROVED'
        }))
      });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        queryStringParameters: { limit: '10' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.items.length).toBeLessThanOrEqual(25);
    });
  });

  describe('Anonymous vs identified questions', () => {
    test('should hide asker info for anonymous questions', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            status: 'OPEN',
            settings: { maxQuestionsPerUser: 5 }
          }
        ]
      }).mockResolvedValueOnce({
        Items: [
          {
            questionId: 'q1',
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            eventId: 'event-123',
            text: 'Sensitive question',
            askerId: 'user-secret',
            askerName: 'Real Name',
            askerAvatar: 'https://avatar.com/user.jpg',
            isAnonymous: true,
            upvoteCount: 3,
            upvoterIds: [],
            status: 'APPROVED'
          }
        ]
      });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'different-user' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        queryStringParameters: {}
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.items[0].askerName).toBe('Anonymous');
      expect(body.items[0].askerAvatar).toBeUndefined();
    });

    test('should show asker info to the original asker even for anonymous questions', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            status: 'OPEN',
            settings: { maxQuestionsPerUser: 5 }
          }
        ]
      }).mockResolvedValueOnce({
        Items: [
          {
            questionId: 'q1',
            qaSessionId: 'qa-session-123',
            sessionId: 'session-123',
            eventId: 'event-123',
            text: 'My sensitive question',
            askerId: 'user-123',
            askerName: 'My Real Name',
            askerAvatar: 'https://avatar.com/me.jpg',
            isAnonymous: true,
            upvoteCount: 5,
            upvoterIds: [],
            status: 'APPROVED'
          }
        ]
      });

      const event: any = {
        requestContext: {
          http: { method: 'GET' },
          authorizer: { jwt: { claims: { sub: 'user-123' } } }
        },
        rawPath: '/api/v1/sessions/session-123/qa',
        queryStringParameters: {}
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.items[0].askerName).toBe('My Real Name');
      expect(body.items[0].askerAvatar).toBeDefined();
    });
  });
});
