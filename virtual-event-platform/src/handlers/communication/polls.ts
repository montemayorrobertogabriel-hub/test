// src/handlers/communication/polls.ts

import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  PutCommand,
  UpdateCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import { ulid } from 'ulid';
import { z } from 'zod';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

/* ----------------------------- Validation Schemas ----------------------------- */

const CreatePollSchema = z.object({
  question: z.string().min(5).max(500),
  options: z
    .array(
      z.object({
        text: z.string().min(1).max(200),
      })
    )
    .min(2)
    .max(10),
  settings: z
    .object({
      allowMultipleVotes: z.boolean().default(false),
      showResultsBeforeClose: z.boolean().default(true),
      autoCloseAfterMinutes: z.number().optional(),
    })
    .optional(),
});

const VoteSchema = z.object({
  optionId: z.string().min(1),
});

/* ---------------------------------- Types ---------------------------------- */

interface Poll {
  pollId: string;
  sessionId: string;
  eventId: string;
  creatorId: string;
  question: string;
  options: PollOption[];
  settings: PollSettings;
  totalVotes: number;
  status: 'DRAFT' | 'ACTIVE' | 'CLOSED';
  showResults: boolean;
  createdAt: string;
  closedAt?: string;
}

interface PollOption {
  optionId: string;
  text: string;
  voteCount: number;
  percentage: number;
}

interface PollSettings {
  allowMultipleVotes: boolean;
  showResultsBeforeClose: boolean;
  autoCloseAfterMinutes?: number;
}

interface PollVote {
  voteId: string;
  pollId: string;
  optionId: string;
  userId: string;
  votedAt: string;
}

/* ------------------------------ Helper Methods ------------------------------ */

function getUserIdFromEvent(event: any): string {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  return claims?.sub || claims?.['cognito:username'];
}

function createResponse(statusCode: number, body: any) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
    body: JSON.stringify(body),
  };
}

async function publishDomainEvent(
  eventType: string,
  source: string,
  detail: any
) {
  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS_NAME,
          Source: source,
          DetailType: eventType,
          Detail: JSON.stringify(detail),
          Time: new Date(),
        },
      ],
    })
  );
}

/* ------------------------------ Session Lookup ------------------------------ */

async function getSession(sessionId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `SESSION#${sessionId}`,
        SK: 'METADATA',
      },
    })
  );

  return result.Item;
}

/* ------------------------------- Poll Create ------------------------------- */

async function createPoll(
  sessionId: string,
  userId: string,
  input: z.infer<typeof CreatePollSchema>
): Promise<Poll> {
  const now = new Date().toISOString();
  const pollId = ulid();

  const session = await getSession(sessionId);
  if (!session) {
    throw new Error('Session not found');
  }

  const options: PollOption[] = input.options.map((opt, index) => ({
    optionId: `opt_${index + 1}`,
    text: opt.text,
    voteCount: 0,
    percentage: 0,
  }));

  const poll: Poll = {
    pollId,
    sessionId,
    eventId: session.eventId,
    creatorId: userId,
    question: input.question,
    options,
    settings: input.settings || {
      allowMultipleVotes: false,
      showResultsBeforeClose: true,
    },
    totalVotes: 0,
    status: 'DRAFT',
    showResults: false,
    createdAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `SESSION#${sessionId}`,
        SK: `POLL#${pollId}`,
        GSI1PK: `POLL#${pollId}`,
        GSI1SK: 'METADATA',
        entityType: 'POLL',
        ...poll,
      },
    })
  );

  await publishDomainEvent('PollCreated', 'vem.communication.polls', {
    pollId,
    sessionId,
    eventId: session.eventId,
    question: input.question,
    optionCount: options.length,
    createdAt: now,
  });

  return poll;
}

/* ------------------------------- List Polls ------------------------------- */

async function listPolls(sessionId: string, userId: string): Promise<Poll[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `SESSION#${sessionId}`,
        ':sk': 'POLL#',
      },
    })
  );

  const items = (result.Items as Poll[]) || [];
  return items;

}

/* -------------------------------- Get Poll -------------------------------- */

async function getPoll(pollId: string): Promise<Poll | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `POLL#${pollId}`,
        SK: 'METADATA',
      },
    })
  );

  if (!result.Item) {
    const gsiResult = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: 'GSI1',
        KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK = :sk',
        ExpressionAttributeValues: {
          ':pk': `POLL#${pollId}`,
          ':sk': 'METADATA',
        },
      })
    );

    return (gsiResult.Items?.[0] as Poll) || null;
  }

  return result.Item as Poll;
}

/* ----------------------------- Get User Vote ----------------------------- */

async function getUserVote(
  pollId: string,
  userId: string
): Promise<PollVote | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `POLL#${pollId}`,
        SK: `VOTE#${userId}`,
      },
    })
  );

  return result.Item as PollVote | null;
}

/* ------------------------------- Vote Poll ------------------------------- */

async function votePoll(
  pollId: string,
  userId: string,
  input: z.infer<typeof VoteSchema>
): Promise<Poll> {
  const now = new Date().toISOString();
  const voteId = ulid();

  const poll = await getPoll(pollId);
  if (!poll) {
    throw new Error('Poll not found');
  }

  if (poll.status !== 'ACTIVE') {
    throw new Error('Poll is not active');
  }

  const optionIndex = poll.options.findIndex(
    (opt) => opt.optionId === input.optionId
  );

  if (optionIndex === -1) {
    throw new Error('Invalid option');
  }

  const existingVote = await getUserVote(pollId, userId);

  if (existingVote && !poll.settings.allowMultipleVotes) {
    throw new Error('You have already voted on this poll');
  }

  await docClient.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              PK: `POLL#${pollId}`,
              SK: `VOTE#${userId}`,
              GSI1PK: `USER#${userId}`,
              GSI1SK: `VOTE#${pollId}`,
              entityType: 'POLLVOTE',
              voteId,
              pollId,
              optionId: input.optionId,
              userId,
              votedAt: now,
            },
            ConditionExpression: poll.settings.allowMultipleVotes
              ? undefined
              : 'attribute_not_exists(PK)',
          },
        },
        {
          Update: {
            TableName: TABLE_NAME,
            Key: {
              PK: `SESSION#${poll.sessionId}`,
              SK: `POLL#${pollId}`,
            },
            UpdateExpression: `SET totalVotes = totalVotes + :one,
            options[${optionIndex}].voteCount = options[${optionIndex}].voteCount + :one`,
            ExpressionAttributeValues: {
              ':one': 1,
            },
          },
        },
      ],
    })
  );

  const newTotalVotes = poll.totalVotes + 1;

  const updatedOptions = poll.options.map((opt, idx) => {
    const newVoteCount = idx === optionIndex ? opt.voteCount + 1 : opt.voteCount;

    return {
      ...opt,
      voteCount: newVoteCount,
      percentage: Math.round((newVoteCount / newTotalVotes) * 100),
    };
  });

  await publishDomainEvent('PollVoted', 'vem.communication.polls', {
    pollId,
    sessionId: poll.sessionId,
    eventId: poll.eventId,
    optionId: input.optionId,
    totalVotes: newTotalVotes,
    results: poll.settings.showResultsBeforeClose ? updatedOptions : undefined,
    votedAt: now,
  });

  return {
    ...poll,
    totalVotes: newTotalVotes,
    options: poll.settings.showResultsBeforeClose
      ? updatedOptions
      : poll.options,
  } as Poll;
}

/* -------------------------------- Handler -------------------------------- */

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const userId = getUserIdFromEvent(event);
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/polls$/) && method === 'GET') {
      const sessionId = path.split('/')[4];
      const polls = await listPolls(sessionId, userId);
      return createResponse(200, { items: polls });
    }

    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/polls$/) && method === 'POST') {
      const sessionId = path.split('/')[4];
      const body = JSON.parse(event.body || '{}');

      const validated = CreatePollSchema.parse(body);

      const poll = await createPoll(sessionId, userId, validated);

      return createResponse(201, poll);
    }

    return createResponse(404, { error: 'Not found' });

  } catch (error: any) {
    console.error('Error:', error);

    if (error instanceof z.ZodError) {
      return createResponse(400, {
        error: 'Validation error',
        details: error.errors,
      });
    }

    if (error.message.includes('not found')) {
      return createResponse(404, { error: error.message });
    }

    if (error.message.includes('already voted')) {
      return createResponse(409, { error: error.message });
    }

    if (error.message.includes('Only the poll creator')) {
      return createResponse(403, { error: error.message });
    }

    if (error.name === 'TransactionCanceledException') {
      return createResponse(409, {
        error: 'Vote already recorded or poll modified',
      });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};