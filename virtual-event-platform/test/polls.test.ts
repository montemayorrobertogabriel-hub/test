import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  PutCommand,
  UpdateCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { mockClient } from 'aws-sdk-client-mock';
import 'aws-sdk-client-mock-jest';
import type { APIGatewayProxyHandlerV2 } from 'aws-lambda';
 
// Set env vars BEFORE requiring handler 
process.env.MAIN_TABLE_NAME = 'test-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'test-event-bus';
 
// Mock clients BEFORE requiring handler
const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
 
 
const { handler } = require('../src/handlers/communication/polls') as { handler: APIGatewayProxyHandlerV2 };
 
// Mock Data 
const mockPoll = {
  pollId: 'poll-123',
  sessionId: 'session-123',
  eventId: 'event-123',
  creatorId: 'user-123',
  question: 'What is your favorite color?',
  options: [
    { optionId: 'opt_1', text: 'Red', voteCount: 0, percentage: 0 },
    { optionId: 'opt_2', text: 'Blue', voteCount: 0, percentage: 0 },
  ],
  settings: { allowMultipleVotes: false, showResultsBeforeClose: true },
  totalVotes: 0,
  status: 'DRAFT',
  showResults: false,
  createdAt: '2025-01-01T00:00:00.000Z',
};
 
const mockActivePoll = { ...mockPoll, status: 'ACTIVE', showResults: true };
const mockSession = { sessionId: 'session-123', eventId: 'event-123', title: 'Test Session' };
 
// Helper: Build API Gateway Event 
function buildEvent(method: string, path: string, body?: any, userId = 'user-123') {
  return {
    requestContext: {
      http: { method },
      authorizer: { jwt: { claims: { sub: userId } } },
    },
    rawPath: path,
    body: body ? JSON.stringify(body) : undefined,
  } as any;
}
 
// Helper: Mock getPoll 
function setupGetPollMock(poll: any, userVote: any = undefined) {
  ddbMock
    .on(GetCommand)
    .resolvesOnce({ Item: undefined })   // 1. getPoll direct get - miss
    .resolvesOnce({ Item: userVote });   // 3. getUserVote
  ddbMock
    .on(QueryCommand)
    .resolvesOnce({ Items: poll ? [poll] : [] }); // 2. GSI fallback
}
 
// UNIT TESTS
describe('UNIT TESTS - polls.ts', () => {
 
  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
  });
 
  // getPoll 
  describe('getPoll - GET /api/v1/polls/:pollId', () => {
 
    test('✅ returns 200 and poll data when found via GSI', async () => {
      setupGetPollMock(mockPoll);
 
      const response = await handler(
        buildEvent('GET', '/api/v1/polls/poll-123'),
        {} as any, {} as any
      ) as any;
 
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).pollId).toBe('poll-123');
      expect(JSON.parse(response.body).question).toBe('What is your favorite color?');
    });
 
    test('❌ returns 404 when poll does not exist', async () => {
      setupGetPollMock(null);
 
      const response = await handler(
        buildEvent('GET', '/api/v1/polls/nonexistent'),
        {} as any, {} as any
      ) as any;
 
      expect(response.statusCode).toBe(404);
      expect(JSON.parse(response.body).error).toBe('Poll not found');
    });
 
    test('✅ returns hasVoted true and selectedOptionId when user has voted', async () => {
      const mockVote = {
        voteId: 'v1', pollId: 'poll-123',
        optionId: 'opt_1', userId: 'user-123',
        votedAt: '2025-01-01T00:00:00.000Z',
      };
      setupGetPollMock(mockPoll, mockVote);
 
      const response = await handler(
        buildEvent('GET', '/api/v1/polls/poll-123'),
        {} as any, {} as any
      ) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.hasVoted).toBe(true);
      expect(body.selectedOptionId).toBe('opt_1');
    });
 
  });
 
  // listPolls
  describe('listPolls - GET /api/v1/sessions/:sessionId/polls', () => {
 
    test('✅ returns 200 with list of polls for session', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [mockPoll] });
      ddbMock.on(GetCommand).resolves({ Item: undefined }); // getUserVote
 
      const response = await handler(
        buildEvent('GET', '/api/v1/sessions/session-123/polls'),
        {} as any, {} as any
      ) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.items).toHaveLength(1);
      expect(body.items[0].pollId).toBe('poll-123');
    });
 
    test('✅ returns empty array when session has no polls', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });
 
      const response = await handler(
        buildEvent('GET', '/api/v1/sessions/session-123/polls'),
        {} as any, {} as any
      ) as any;
 
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).items).toHaveLength(0);
    });
 
    test('✅ zeroes out vote counts when ACTIVE and showResultsBeforeClose is false', async () => {
      const hiddenPoll = {
        ...mockActivePoll,
        options: [
          { optionId: 'opt_1', text: 'Red', voteCount: 5, percentage: 50 },
          { optionId: 'opt_2', text: 'Blue', voteCount: 5, percentage: 50 },
        ],
        settings: { allowMultipleVotes: false, showResultsBeforeClose: false },
      };
      ddbMock.on(QueryCommand).resolves({ Items: [hiddenPoll] });
      ddbMock.on(GetCommand).resolves({ Item: undefined });
 
      const response = await handler(
        buildEvent('GET', '/api/v1/sessions/session-123/polls'),
        {} as any, {} as any
      ) as any;
      const body = JSON.parse(response.body);
 
      body.items[0].options.forEach((opt: any) => {
        expect(opt.voteCount).toBe(0);
        expect(opt.percentage).toBe(0);
      });
    });
 
  });
 
  // createPoll
  describe('createPoll - POST /api/v1/sessions/:sessionId/polls', () => {
 
    test('✅ creates poll with DRAFT status and zero votes', async () => {
      ddbMock.on(GetCommand).resolves({ Item: mockSession });
      ddbMock.on(PutCommand).resolves({});
 
      const response = await handler(
        buildEvent('POST', '/api/v1/sessions/session-123/polls', {
          question: 'What is your favorite color?',
          options: [{ text: 'Red' }, { text: 'Blue' }],
        }),
        {} as any, {} as any
      ) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(201);
      expect(body.status).toBe('DRAFT');
      expect(body.totalVotes).toBe(0);
      expect(body.showResults).toBe(false);
      expect(body.options).toHaveLength(2);
      expect(body.options[0].optionId).toBe('opt_1');
      expect(body.options[1].optionId).toBe('opt_2');
    });
 
    test('❌ returns 400 when question is too short (min 5 chars)', async () => {
      const response = await handler(
        buildEvent('POST', '/api/v1/sessions/session-123/polls', {
          question: 'Hi',
          options: [{ text: 'Red' }, { text: 'Blue' }],
        }),
        {} as any, {} as any
      ) as any;
 
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error).toBe('Validation error');
    });
 
    test('✅ PutCommand sent with ConditionExpression to prevent overwrites', async () => {
      ddbMock.on(GetCommand).resolves({ Item: mockSession });
      ddbMock.on(PutCommand).resolves({});
 
      await handler(
        buildEvent('POST', '/api/v1/sessions/session-123/polls', {
          question: 'What is your favorite color?',
          options: [{ text: 'Red' }, { text: 'Blue' }],
        }),
        {} as any, {} as any
      );
 
      // Verify PutCommand was called with the correct ConditionExpression
      const putCalls = ddbMock.commandCalls(PutCommand);
      expect(putCalls.length).toBeGreaterThan(0);
      expect(putCalls[0].args[0].input.ConditionExpression).toBe('attribute_not_exists(PK)');
    });
 
  });
 
  // activatePoll
  describe('activatePoll - POST /api/v1/polls/:pollId/activate', () => {
 
    test('✅ changes poll status from DRAFT to ACTIVE', async () => {
      setupGetPollMock(mockPoll);
      ddbMock.on(UpdateCommand).resolves({});
 
      const response = await handler(
        buildEvent('POST', '/api/v1/polls/poll-123/activate', {}, 'user-123'),
        {} as any, {} as any
      ) as any;
 
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).status).toBe('ACTIVE');
    });
 
    test('❌ returns 403 when non-creator tries to activate', async () => {
      setupGetPollMock(mockPoll);
 
      const response = await handler(
        buildEvent('POST', '/api/v1/polls/poll-123/activate', {}, 'other-user'),
        {} as any, {} as any
      ) as any;
 
      expect(response.statusCode).toBe(403);
    });
 
  });
 
  // closePoll 
  describe('closePoll - POST /api/v1/polls/:pollId/close', () => {
 
    test('✅ closes ACTIVE poll and sets showResults to true', async () => {
      setupGetPollMock(mockActivePoll);
      ddbMock.on(UpdateCommand).resolves({});
 
      const response = await handler(
        buildEvent('POST', '/api/v1/polls/poll-123/close', {}, 'user-123'),
        {} as any, {} as any
      ) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.status).toBe('CLOSED');
      expect(body.showResults).toBe(true);
    });
 
    test('❌ returns 400 when trying to close a DRAFT poll', async () => {
      setupGetPollMock(mockPoll);
 
      const response = await handler(
        buildEvent('POST', '/api/v1/polls/poll-123/close', {}, 'user-123'),
        {} as any, {} as any
      ) as any;
 
      expect(response.statusCode).toBe(400);
    });
 
  });
 
  // votePoll 
  describe('votePoll - POST /api/v1/polls/:pollId/vote', () => {
 
    test('✅ records vote and recalculates percentages correctly', async () => {
      const pollWith4Votes = {
        ...mockActivePoll,
        totalVotes: 4,
        options: [
          { optionId: 'opt_1', text: 'Red', voteCount: 2, percentage: 50 },
          { optionId: 'opt_2', text: 'Blue', voteCount: 2, percentage: 50 },
        ],
      };
      setupGetPollMock(pollWith4Votes, undefined);
      ddbMock.on(TransactWriteCommand).resolves({});
 
      const response = await handler(
        buildEvent('POST', '/api/v1/polls/poll-123/vote', { optionId: 'opt_1' }),
        {} as any, {} as any
      ) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.hasVoted).toBe(true);
      expect(body.selectedOptionId).toBe('opt_1');
      expect(body.totalVotes).toBe(5);
      expect(body.options[0].voteCount).toBe(3);
      expect(body.options[0].percentage).toBe(60);
      expect(body.options[1].percentage).toBe(40);
    });
 
    test('❌ returns 409 when user has already voted', async () => {
      const mockVote = {
        voteId: 'v1', pollId: 'poll-123',
        optionId: 'opt_1', userId: 'user-123',
        votedAt: '2025-01-01T00:00:00.000Z',
      };
      setupGetPollMock(mockActivePoll, mockVote);
 
      const response = await handler(
        buildEvent('POST', '/api/v1/polls/poll-123/vote', { optionId: 'opt_1' }),
        {} as any, {} as any
      ) as any;
 
      expect(response.statusCode).toBe(409);
      expect(JSON.parse(response.body).error).toContain('already voted');
    });
 
  });
 
});

// INTEGRATION TESTS 

describe('INTEGRATION TESTS - polls.ts', () => {
 
  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
  });
 
  test('✅ full poll lifecycle: create → activate → vote → close', async () => {
    // Step 1: Create
    ddbMock.on(GetCommand).resolves({ Item: mockSession });
    ddbMock.on(PutCommand).resolves({});
 
    const createRes = await handler(
      buildEvent('POST', '/api/v1/sessions/session-123/polls', {
        question: 'What is your favorite color?',
        options: [{ text: 'Red' }, { text: 'Blue' }],
      }),
      {} as any, {} as any
    ) as any;
    expect(createRes.statusCode).toBe(201);
    const poll = JSON.parse(createRes.body);
    expect(poll.status).toBe('DRAFT');
 
    // Step 2: Activate
    ddbMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    setupGetPollMock({ ...poll, status: 'DRAFT' });
    ddbMock.on(UpdateCommand).resolves({});
 
    const activateRes = await handler(
      buildEvent('POST', `/api/v1/polls/${poll.pollId}/activate`, {}, 'user-123'),
      {} as any, {} as any
    ) as any;
    expect(activateRes.statusCode).toBe(200);
    expect(JSON.parse(activateRes.body).status).toBe('ACTIVE');
 
    // Step 3: Vote
    ddbMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    setupGetPollMock({ ...poll, status: 'ACTIVE', showResults: true }, undefined);
    ddbMock.on(TransactWriteCommand).resolves({});
 
    const voteRes = await handler(
      buildEvent('POST', `/api/v1/polls/${poll.pollId}/vote`, { optionId: 'opt_1' }, 'voter-user'),
      {} as any, {} as any
    ) as any;
    expect(voteRes.statusCode).toBe(200);
    expect(JSON.parse(voteRes.body).hasVoted).toBe(true);
    expect(JSON.parse(voteRes.body).totalVotes).toBe(1);
 
    // Step 4: Close
    ddbMock.reset();
    ebMock.on(PutEventsCommand).resolves({});
    setupGetPollMock({ ...poll, status: 'ACTIVE', showResults: true });
    ddbMock.on(UpdateCommand).resolves({});
 
    const closeRes = await handler(
      buildEvent('POST', `/api/v1/polls/${poll.pollId}/close`, {}, 'user-123'),
      {} as any, {} as any
    ) as any;
    expect(closeRes.statusCode).toBe(200);
    expect(JSON.parse(closeRes.body).status).toBe('CLOSED');
    expect(JSON.parse(closeRes.body).showResults).toBe(true);
  });
 
  test('❌ cannot vote on a DRAFT poll', async () => {
    setupGetPollMock(mockPoll);
 
    const response = await handler(
      buildEvent('POST', '/api/v1/polls/poll-123/vote', { optionId: 'opt_1' }),
      {} as any, {} as any
    ) as any;
 
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toBe('Poll is not active');
  });
 
  test('❌ cannot activate an already ACTIVE poll', async () => {
    setupGetPollMock(mockActivePoll);
 
    const response = await handler(
      buildEvent('POST', '/api/v1/polls/poll-123/activate', {}, 'user-123'),
      {} as any, {} as any
    ) as any;
 
    expect(response.statusCode).toBe(400);
  });
 
  test('❌ cannot close a DRAFT poll', async () => {
    setupGetPollMock(mockPoll);
 
    const response = await handler(
      buildEvent('POST', '/api/v1/polls/poll-123/close', {}, 'user-123'),
      {} as any, {} as any
    ) as any;
 
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error).toBe('Poll is not active');
  });
 
  test('❌ returns 404 when creating poll for non-existent session', async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });
 
    const response = await handler(
      buildEvent('POST', '/api/v1/sessions/bad-session/polls', {
        question: 'What is your favorite color?',
        options: [{ text: 'Red' }, { text: 'Blue' }],
      }),
      {} as any, {} as any
    ) as any;
 
    expect(response.statusCode).toBe(404);
  });
 
  test('❌ non-creator cannot close a poll', async () => {
    setupGetPollMock(mockActivePoll);
 
    const response = await handler(
      buildEvent('POST', '/api/v1/polls/poll-123/close', {}, 'other-user'),
      {} as any, {} as any
    ) as any;
 
    expect(response.statusCode).toBe(403);
  });
 
  test('❌ non-creator cannot activate a poll', async () => {
    setupGetPollMock(mockPoll);
 
    const response = await handler(
      buildEvent('POST', '/api/v1/polls/poll-123/activate', {}, 'other-user'),
      {} as any, {} as any
    ) as any;
 
    expect(response.statusCode).toBe(403);
  });
 
  test('✅ EventBridge PollVoted event is published when vote is cast', async () => {
    setupGetPollMock(mockActivePoll, undefined);
    ddbMock.on(TransactWriteCommand).resolves({});
 
    await handler(
      buildEvent('POST', '/api/v1/polls/poll-123/vote', { optionId: 'opt_1' }),
      {} as any, {} as any
    );
 
    const ebCalls = ebMock.commandCalls(PutEventsCommand);
    expect(ebCalls.length).toBeGreaterThan(0);
    const entries = ebCalls[0].args[0].input.Entries ?? [];
    expect(entries[0].DetailType).toBe('PollVoted');
    expect(entries[0].Source).toBe('vem.communication.polls');
  });
 
  test('✅ EventBridge PollCreated event is published when poll is created', async () => {
    ddbMock.on(GetCommand).resolves({ Item: mockSession });
    ddbMock.on(PutCommand).resolves({});
 
    await handler(
      buildEvent('POST', '/api/v1/sessions/session-123/polls', {
        question: 'What is your favorite color?',
        options: [{ text: 'Red' }, { text: 'Blue' }],
      }),
      {} as any, {} as any
    );
 
    const ebCalls = ebMock.commandCalls(PutEventsCommand);
    expect(ebCalls.length).toBeGreaterThan(0);
    const entries = ebCalls[0].args[0].input.Entries ?? [];
    expect(entries[0].DetailType).toBe('PollCreated');
    expect(entries[0].Source).toBe('vem.communication.polls');
  });
 
  test('✅ responses include correct CORS headers', async () => {
    ddbMock.on(GetCommand).resolves({ Item: mockSession });
    ddbMock.on(PutCommand).resolves({});
 
    const response = await handler(
      buildEvent('POST', '/api/v1/sessions/session-123/polls', {
        question: 'What is your favorite color?',
        options: [{ text: 'Red' }, { text: 'Blue' }],
      }),
      {} as any, {} as any
    ) as any;
 
    expect(response.headers['Access-Control-Allow-Origin']).toBe('*');
    expect(response.headers['Access-Control-Allow-Headers']).toBe('Content-Type,Authorization');
  });
 
});
 