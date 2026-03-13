// src/handlers/communication/qa.ts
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

// Initialize clients
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

// Validation Schemas
const SubmitQuestionSchema = z.object({
  text: z.string().min(10).max(500),
  anonymous: z.boolean().default(false),
});

const AnswerQuestionSchema = z.object({
  answer: z.string().min(1).max(2000),
});

const ModerateQuestionSchema = z.object({
  action: z.enum(['APPROVE', 'REJECT']),
  reason: z.string().optional(),
});

// Types
interface QASession {
  qaSessionId: string;
  sessionId: string;
  eventId: string;
  moderatorIds: string[];
  settings: QASettings;
  questionCount: number;
  status: 'DRAFT' | 'OPEN' | 'CLOSED';
  createdAt: string;
}

interface QASettings {
  requireModeration: boolean;
  allowAnonymous: boolean;
  maxQuestionsPerUser: number;
  upvotingEnabled: boolean;
}

interface Question {
  questionId: string;
  qaSessionId: string;
  sessionId: string;
  eventId: string;
  askerId: string;
  askerName: string;
  askerAvatar?: string;
  isAnonymous: boolean;
  text: string;
  upvoteCount: number;
  upvoterIds: string[];
  status: 'PENDING' | 'APPROVED' | 'ANSWERED' | 'REJECTED' | 'LIVE';
  answer?: string;
  answeredBy?: string;
  answeredAt?: string;
  moderatedBy?: string;
  moderatedAt?: string;
  rejectionReason?: string;
  askedAt: string;
}

// Helper functions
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

async function publishDomainEvent(eventType: string, source: string, detail: any) {
  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [{
        EventBusName: EVENT_BUS_NAME,
        Source: source,
        DetailType: eventType,
        Detail: JSON.stringify(detail),
        Time: new Date(),
      }],
    })
  );
}

async function getUserProfile(userId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: 'PROFILE',
      },
    })
  );
  return result.Item;
}

async function getQASession(sessionId: string): Promise<QASession | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `SESSION#${sessionId}`,
        ':sk': 'QASESSION#',
      },
      Limit: 1,
    })
  );
  return result.Items?.[0] as QASession | null;
}

async function submitQuestion(
  sessionId: string,
  userId: string,
  input: z.infer<typeof SubmitQuestionSchema>
): Promise<Question> {
  const now = new Date().toISOString();
  const questionId = ulid();

  // POINT 1: Get Q&A session and validate it exists and is open
  const qaSession = await getQASession(sessionId);
  if (!qaSession) {
    throw new Error('Q&A session not found');
  }
  if (qaSession.status !== 'OPEN') {
    throw new Error('Q&A session is not accepting questions');
  }

  // POINT 2: Check how many questions the user already submitted against the session limit
  const userQuestionsResult = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `USER#${userId}`,
        ':sk': `QUESTION#${sessionId}#`,
      },
    })
  );

  if ((userQuestionsResult.Items?.length || 0) >= qaSession.settings.maxQuestionsPerUser) {
    throw new Error(`Maximum ${qaSession.settings.maxQuestionsPerUser} questions per user allowed`);
  }

  // POINT 3: Fetch user profile to get their name and avatar
  const userProfile = await getUserProfile(userId);
  if (!userProfile && !input.anonymous) {
    throw new Error('User profile not found');
  }

  // POINT 4: Determine initial status — PENDING if moderation required, else APPROVED
  const initialStatus = qaSession.settings.requireModeration ? 'PENDING' : 'APPROVED';

  const question: Question = {
    questionId,
    qaSessionId: qaSession.qaSessionId,
    sessionId,
    eventId: qaSession.eventId,
    askerId: userId,
    askerName: input.anonymous ? 'Anonymous' : `${userProfile?.firstName} ${userProfile?.lastName}`,
    askerAvatar: input.anonymous ? undefined : userProfile?.avatarUrl,
    isAnonymous: input.anonymous,
    text: input.text,
    upvoteCount: 0,
    upvoterIds: [],
    status: initialStatus,
    askedAt: now,
  };

  // POINT 5: Save question to DynamoDB with GSI keys for querying by session, user, and status
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `QASESSION#${qaSession.qaSessionId}`,
        SK: `QUESTION#${initialStatus}#${questionId}`,
        GSI1PK: `SESSION#${sessionId}`,
        GSI1SK: `QUESTION#${initialStatus}#${now}`,
        GSI2PK: `USER#${userId}`,
        GSI2SK: `QUESTION#${sessionId}#${questionId}`,
        entityType: 'QUESTION',
        ...question,
      },
    })
  );

  // POINT 6: Increment the question count on the Q&A session record
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `QASESSION#${qaSession.qaSessionId}`,
        SK: 'METADATA',
      },
      UpdateExpression: 'ADD questionCount :one',
      ExpressionAttributeValues: {
        ':one': 1,
      },
    })
  );

  // POINT 7: Publish QuestionSubmitted event to EventBridge so other services can react
  await publishDomainEvent('QuestionSubmitted', 'vem.communication.qa', {
    questionId,
    qaSessionId: qaSession.qaSessionId,
    sessionId,
    eventId: qaSession.eventId,
    askerId: userId,
    isAnonymous: input.anonymous,
    status: initialStatus,
    askedAt: now,
  });

  return question;
}

async function getQuestions(
  sessionId: string,
  userId: string,
  status?: string,
  sortBy: 'NEWEST' | 'UPVOTES' = 'UPVOTES'
): Promise<Question[]> {
  const qaSession = await getQASession(sessionId);
  if (!qaSession) {
    throw new Error('Q&A session not found');
  }

  const statusFilter = status || 'APPROVED';
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `QASESSION#${qaSession.qaSessionId}`,
        ':sk': `QUESTION#${statusFilter}#`,
      },
    })
  );

  let questions = (result.Items || []) as Question[];

  // Add hasUpvoted flag for current user
  questions = questions.map(q => ({
    ...q,
    hasUpvoted: q.upvoterIds.includes(userId),
    // Hide asker info if anonymous (but show to asker themselves)
    askerName: q.isAnonymous && q.askerId !== userId ? 'Anonymous' : q.askerName,
    askerAvatar: q.isAnonymous && q.askerId !== userId ? undefined : q.askerAvatar,
  }));

  // Sort
  if (sortBy === 'UPVOTES') {
    questions.sort((a, b) => b.upvoteCount - a.upvoteCount);
  } else {
    questions.sort((a, b) => new Date(b.askedAt).getTime() - new Date(a.askedAt).getTime());
  }

  return questions;
}

async function upvoteQuestion(
  sessionId: string,
  questionId: string,
  userId: string
): Promise<Question> {
  const qaSession = await getQASession(sessionId);
  if (!qaSession) {
    throw new Error('Q&A session not found');
  }

  if (!qaSession.settings.upvotingEnabled) {
    throw new Error('Upvoting is not enabled for this Q&A session');
  }

  // Find the question
  const questionsResult = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      FilterExpression: 'questionId = :questionId',
      ExpressionAttributeValues: {
        ':pk': `QASESSION#${qaSession.qaSessionId}`,
        ':sk': 'QUESTION#',
        ':questionId': questionId,
      },
    })
  );

  if (!questionsResult.Items || questionsResult.Items.length === 0) {
    throw new Error('Question not found');
  }

  const question = questionsResult.Items[0] as Question & { SK: string };

  // Toggle upvote
  let newUpvoterIds = [...question.upvoterIds];
  let newUpvoteCount = question.upvoteCount;
  if (newUpvoterIds.includes(userId)) {
    // Remove upvote
    newUpvoterIds = newUpvoterIds.filter(id => id !== userId);
    newUpvoteCount--;
  } else {
    // Add upvote
    newUpvoterIds.push(userId);
    newUpvoteCount++;
  }

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `QASESSION#${qaSession.qaSessionId}`,
        SK: question.SK,
      },
      UpdateExpression: 'SET upvoterIds = :upvoterIds, upvoteCount = :upvoteCount',
      ExpressionAttributeValues: {
        ':upvoterIds': newUpvoterIds,
        ':upvoteCount': newUpvoteCount,
      },
    })
  );

  await publishDomainEvent('QuestionUpvoted', 'vem.communication.qa', {
    questionId,
    qaSessionId: qaSession.qaSessionId,
    sessionId,
    userId,
    newUpvoteCount,
    action: newUpvoterIds.includes(userId) ? 'UPVOTE' : 'REMOVE_UPVOTE',
  });

  return {
    ...question,
    upvoterIds: newUpvoterIds,
    upvoteCount: newUpvoteCount,
    hasUpvoted: newUpvoterIds.includes(userId),
  } as Question;
}

async function answerQuestion(
  sessionId: string,
  questionId: string,
  userId: string,
  input: z.infer<typeof AnswerQuestionSchema>
): Promise<Question> {
  const now = new Date().toISOString();
  const qaSession = await getQASession(sessionId);
  if (!qaSession) {
    throw new Error('Q&A session not found');
  }

  // Check if user is a moderator/speaker
  // In real implementation, check against session speakers or moderators
  // For now, allow any authenticated user (should be restricted)

  // Find the question
  const questionsResult = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      FilterExpression: 'questionId = :questionId',
      ExpressionAttributeValues: {
        ':pk': `QASESSION#${qaSession.qaSessionId}`,
        ':sk': 'QUESTION#APPROVED#',
        ':questionId': questionId,
      },
    })
  );

  if (!questionsResult.Items || questionsResult.Items.length === 0) {
    throw new Error('Question not found or not approved');
  }

  const question = questionsResult.Items[0] as Question & { SK: string; PK: string };

  // Delete old record and create new one with ANSWERED status
  await docClient.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Delete: {
            TableName: TABLE_NAME,
            Key: {
              PK: question.PK,
              SK: question.SK,
            },
          },
        },
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              ...question,
              SK: `QUESTION#ANSWERED#${questionId}`,
              GSI1SK: `QUESTION#ANSWERED#${question.askedAt}`,
              status: 'ANSWERED',
              answer: input.answer,
              answeredBy: userId,
              answeredAt: now,
            },
          },
        },
      ],
    })
  );

  await publishDomainEvent('QuestionAnswered', 'vem.communication.qa', {
    questionId,
    qaSessionId: qaSession.qaSessionId,
    sessionId,
    eventId: qaSession.eventId,
    answeredBy: userId,
    answeredAt: now,
  });

  return {
    ...question,
    status: 'ANSWERED',
    answer: input.answer,
    answeredBy: userId,
    answeredAt: now,
  };
}

// Main handler
export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const userId = getUserIdFromEvent(event);
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    // Get questions
    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/qa$/) && method === 'GET') {
      const sessionId = path.split('/')[4];
      const status = event.queryStringParameters?.status;
      const sortBy = (event.queryStringParameters?.sortBy as 'NEWEST' | 'UPVOTES') || 'UPVOTES';
      const questions = await getQuestions(sessionId, userId, status, sortBy);
      return createResponse(200, { items: questions });
    }

    // Submit question
    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/qa$/) && method === 'POST') {
      const sessionId = path.split('/')[4];
      const body = JSON.parse(event.body || '{}');
      const validated = SubmitQuestionSchema.parse(body);
      const question = await submitQuestion(sessionId, userId, validated);
      return createResponse(201, question);
    }

    // Upvote question
    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/qa\/[\w-]+\/upvote$/) && method === 'POST') {
      const pathParts = path.split('/');
      const sessionId = pathParts[4];
      const questionId = pathParts[6];
      const question = await upvoteQuestion(sessionId, questionId, userId);
      return createResponse(200, question);
    }

    // Answer question
    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/qa\/[\w-]+\/answer$/) && method === 'POST') {
      const pathParts = path.split('/');
      const sessionId = pathParts[4];
      const questionId = pathParts[6];
      const body = JSON.parse(event.body || '{}');
      const validated = AnswerQuestionSchema.parse(body);
      const question = await answerQuestion(sessionId, questionId, userId, validated);
      return createResponse(200, question);
    }

    return createResponse(404, { error: 'Not found' });
  } catch (error: any) {
    console.error('Error:', error);

    if (error instanceof z.ZodError) {
      return createResponse(400, { error: 'Validation error', details: error.issues });
    }

    if (error.message.includes('not found') || error.message.includes('Not found')) {
      return createResponse(404, { error: error.message });
    }

    if (error.message.includes('Maximum') || error.message.includes('not accepting')) {
      return createResponse(400, { error: error.message });
    }   

    return createResponse(500, { error: 'Internal server error' });
  }
};