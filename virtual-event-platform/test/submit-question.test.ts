/// <reference types="jest" />

// test/submit-question.test.ts

// ── Mocks ──────────────────────────────────────────────────────────────────
const mockSend = jest.fn();

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn(() => ({ send: mockSend })),
  },
  GetCommand: jest.fn(),
  QueryCommand: jest.fn(),
  PutCommand: jest.fn(),
  UpdateCommand: jest.fn(),
  TransactWriteCommand: jest.fn(),
}));

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));

jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: jest.fn(() => ({ send: mockSend })),
  PutEventsCommand: jest.fn(),
}));

jest.mock('ulid', () => ({
  ulid: jest.fn(() => 'mock-question-id-001'),
}));

// ── Test Setup ─────────────────────────────────────────────────────────────
process.env.MAIN_TABLE_NAME = 'mock-main-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'mock-event-bus';

import { handler } from '../src/handlers/communication/qa';

// ── Mock Data ──────────────────────────────────────────────────────────────
const mockQASession = {
  qaSessionId: 'qa-session-001',
  sessionId: 'session-001',
  eventId: 'event-001',
  moderatorIds: ['moderator-001'],
  settings: {
    requireModeration: false,
    allowAnonymous: true,
    maxQuestionsPerUser: 3,
    upvotingEnabled: true,
  },
  questionCount: 0,
  status: 'OPEN',
  createdAt: '2026-03-13T00:00:00.000Z',
};

const mockUserProfile = {
  userId: 'user-001',
  firstName: 'Hintay',
  lastName: 'Intern',
  avatarUrl: 'https://example.com/avatar.png',
};

function createMockEvent(overrides: any = {}) {
  return {
    requestContext: {
      http: {
        method: 'POST',
      },
      authorizer: {
        jwt: {
          claims: {
            sub: 'user-001',
          },
        },
      },
    },
    rawPath: '/api/v1/sessions/session-001/qa',
    pathParameters: {
      sessionId: 'session-001',
    },
    body: JSON.stringify({
      text: 'What is the agenda for today?',
      anonymous: false,
    }),
    ...overrides,
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────
describe('submitQuestion', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // POINT 1: Successfully submit a question without moderation
  it('should submit a question successfully and assign APPROVED status when moderation is not required', async () => {
    mockSend
      .mockResolvedValueOnce({ Items: [{ PK: 'QASESSION#qa-session-001', SK: 'METADATA', ...mockQASession }] }) // getQASession - QueryCommand
      .mockResolvedValueOnce({ Items: [] })              // user question count check - QueryCommand
      .mockResolvedValueOnce({ Item: mockUserProfile })  // getUserProfile - GetCommand
      .mockResolvedValueOnce({})                         // PutCommand - save question
      .mockResolvedValueOnce({})                         // UpdateCommand - increment count
      .mockResolvedValueOnce({});                        // EventBridge publish

    const response = await handler(createMockEvent(), {} as any, {} as any) as any;

    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.status).toBe('APPROVED');
    expect(body.questionId).toBe('mock-question-id-001');
  });

  // POINT 2: Successfully submit a question with moderation required
  it('should assign PENDING status when session requires moderation', async () => {
    const sessionWithModeration = {
      ...mockQASession,
      settings: { ...mockQASession.settings, requireModeration: true },
    };

    mockSend
      .mockResolvedValueOnce({ Items: [{ PK: 'QASESSION#qa-session-001', SK: 'METADATA', ...sessionWithModeration }] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Item: mockUserProfile })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    const response = await handler(createMockEvent(), {} as any, {} as any) as any;

    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.status).toBe('PENDING');
  });

  // POINT 3: Successfully submit an anonymous question
  it('should submit an anonymous question and set askerName to Anonymous', async () => {
    mockSend
      .mockResolvedValueOnce({ Items: [{ PK: 'QASESSION#qa-session-001', SK: 'METADATA', ...mockQASession }] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Item: mockUserProfile })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    const response = await handler(
      createMockEvent({ body: JSON.stringify({ text: 'What is the agenda for today?', anonymous: true }) }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.askerName).toBe('Anonymous');
    expect(body.askerAvatar).toBeUndefined();
    expect(body.isAnonymous).toBe(true);
  });

  // POINT 4: Fail when Q&A session does not exist
  it('should return 404 when Q&A session is not found', async () => {
    mockSend.mockResolvedValueOnce({ Items: [] }); // getQASession returns empty

    const response = await handler(createMockEvent(), {} as any, {} as any) as any;

    expect(response.statusCode).toBe(404);
    const body = JSON.parse(response.body);
    expect(body.error).toContain('not found');
  });

  // POINT 5: Fail when Q&A session is not open
  it('should return 400 when Q&A session is not open', async () => {
    const closedSession = { ...mockQASession, status: 'CLOSED' };
    mockSend.mockResolvedValueOnce({ Items: [{ PK: 'QASESSION#qa-session-001', SK: 'METADATA', ...closedSession }] });

    const response = await handler(createMockEvent(), {} as any, {} as any) as any;

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body);
    expect(body.error).toContain('not accepting questions');
  });

  // POINT 6: Fail when user exceeds question limit
  it('should return 400 when user has reached the maximum question limit', async () => {
    mockSend
      .mockResolvedValueOnce({ Items: [{ PK: 'QASESSION#qa-session-001', SK: 'METADATA', ...mockQASession }] })
      .mockResolvedValueOnce({
        Items: [
          { questionId: 'q1' },
          { questionId: 'q2' },
          { questionId: 'q3' },
        ],
      });

    const response = await handler(createMockEvent(), {} as any, {} as any) as any;

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body);
    expect(body.error).toContain('Maximum');
  });

  // POINT 7: Fail when user profile is not found and question is not anonymous
  it('should return 404 when user profile is not found and question is not anonymous', async () => {
    mockSend
      .mockResolvedValueOnce({ Items: [{ PK: 'QASESSION#qa-session-001', SK: 'METADATA', ...mockQASession }] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Item: undefined });

    const response = await handler(createMockEvent(), {} as any, {} as any) as any;

    expect(response.statusCode).toBe(404);
    const body = JSON.parse(response.body);
    expect(body.error).toContain('User profile not found');
  });

  // POINT 8: Fail when question text is too short
  it('should return 400 when question text is less than 10 characters', async () => {
    const response = await handler(
      createMockEvent({ body: JSON.stringify({ text: 'Short', anonymous: false }) }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });

  // POINT 9: Fail when question text exceeds maximum length
  it('should return 400 when question text exceeds 500 characters', async () => {
    const response = await handler(
      createMockEvent({ body: JSON.stringify({ text: 'a'.repeat(501), anonymous: false }) }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });

  // POINT 10: Fail when required fields are missing
  it('should return 400 when required fields are missing from the request body', async () => {
    const response = await handler(
      createMockEvent({ body: JSON.stringify({}) }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });
});