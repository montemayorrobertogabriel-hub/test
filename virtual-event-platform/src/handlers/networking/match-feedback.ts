import {
  APIGatewayProxyEventV2WithJWTAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import { ulid } from 'ulid';
import { createResponse, getUserIdFromEvent } from '../../shared/utils/http';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

type MatchSuggestionStatus = 'SUGGESTED' | 'VIEWED' | 'DISMISSED' | 'CONNECTED';

type MatchFeedbackType =
  | 'INTERESTED'
  | 'NOT_INTERESTED'
  | 'RELEVANT'
  | 'NOT_RELEVANT'
  | 'REQUESTED_MEETING';

interface MatchFeedback {
  feedbackId: string;
  userId: string;
  eventId: string;
  matchId: string;
  matchedUserId: string;
  feedbackType: MatchFeedbackType;
  comment?: string;
  createdAt: string;
  updatedAt: string;
}

interface MatchSuggestion {
  matchId: string;
  userId: string;
  matchedUserId: string;
  eventId: string;
  status: MatchSuggestionStatus;
  reasons?: string[];
  score?: {
    overall: number;
    interestMatch: number;
    goalAlignment: number;
    industryMatch: number;
  };
  suggestedAt: string;
}

const ALLOWED_FEEDBACK_TYPES: MatchFeedbackType[] = [
  'INTERESTED',
  'NOT_INTERESTED',
  'RELEVANT',
  'NOT_RELEVANT',
  'REQUESTED_MEETING',
];

function isValidFeedbackType(value: unknown): value is MatchFeedbackType {
  return (
    typeof value === 'string' &&
    ALLOWED_FEEDBACK_TYPES.includes(value as MatchFeedbackType)
  );
}

function safeJsonParse(body?: string | null): any {
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('Invalid JSON body');
  }
}

function extractMatchIdFromPath(path: string): string | undefined {
  const segments = path.split('/');
  return segments.length >= 7 ? segments[5] : undefined;
}

function getFeedbackSk(eventId: string, matchId: string): string {
  return `MATCHFEEDBACK#${eventId}#${matchId}`;
}

function getMatchSk(eventId: string, matchId: string): string {
  return `MATCH#${eventId}#${matchId}`;
}

function deriveNextMatchStatus(
  currentStatus: MatchSuggestionStatus | undefined,
  feedbackType: MatchFeedbackType
): MatchSuggestionStatus {
  if (
    feedbackType === 'NOT_INTERESTED' ||
    feedbackType === 'NOT_RELEVANT'
  ) {
    return 'DISMISSED';
  }

  if (currentStatus === 'CONNECTED') {
    return 'CONNECTED';
  }

  return 'VIEWED';
}

async function publishDomainEvent(
  eventType: string,
  source: string,
  detail: unknown
): Promise<void> {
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

async function getMatchSuggestion(
  userId: string,
  eventId: string,
  matchId: string
): Promise<MatchSuggestion | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: getMatchSk(eventId, matchId),
      },
    })
  );

  return (result.Item as MatchSuggestion) || null;
}

async function getExistingFeedback(
  userId: string,
  eventId: string,
  matchId: string
): Promise<MatchFeedback | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: getFeedbackSk(eventId, matchId),
      },
    })
  );

  return (result.Item as MatchFeedback) || null;
}

async function upsertMatchFeedback(
  userId: string,
  match: MatchSuggestion,
  feedbackType: MatchFeedbackType,
  comment?: string
): Promise<MatchFeedback> {
  const now = new Date().toISOString();
  const existingFeedback = await getExistingFeedback(userId, match.eventId, match.matchId);

  const feedback: MatchFeedback = {
    feedbackId: existingFeedback?.feedbackId || ulid(),
    userId,
    eventId: match.eventId,
    matchId: match.matchId,
    matchedUserId: match.matchedUserId,
    feedbackType,
    comment: comment?.trim() || undefined,
    createdAt: existingFeedback?.createdAt || now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `USER#${userId}`,
        SK: getFeedbackSk(match.eventId, match.matchId),
        GSI1PK: `EVENT#${match.eventId}`,
        GSI1SK: `MATCHFEEDBACK#${feedbackType}#${now}#${feedback.feedbackId}`,
        entityType: 'MATCHFEEDBACK',
        ...feedback,
        TTL: Math.floor(Date.now() / 1000) + 86400 * 90,
      },
    })
  );

  return feedback;
}

async function updateMatchSuggestionState(
  userId: string,
  match: MatchSuggestion,
  feedbackType: MatchFeedbackType,
  updatedAt: string
): Promise<void> {
  const nextStatus = deriveNextMatchStatus(match.status, feedbackType);

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: getMatchSk(match.eventId, match.matchId),
      },
      UpdateExpression:
        'SET #status = :status, lastFeedbackType = :feedbackType, lastFeedbackAt = :updatedAt',
      ExpressionAttributeNames: {
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':status': nextStatus,
        ':feedbackType': feedbackType,
        ':updatedAt': updatedAt,
      },
    })
  );
}

export const handler = async (
  event: APIGatewayProxyEventV2WithJWTAuthorizer
): Promise<APIGatewayProxyStructuredResultV2> => {
  try {
    const userId = getUserIdFromEvent(event);

    if (!userId) {
      return createResponse(401, { error: 'Unauthorized' });
    }

    const method = event.requestContext.http.method;
    const path = event.rawPath;
    const eventId = event.queryStringParameters?.eventId;
    const matchId = extractMatchIdFromPath(path);

    if (
      path.match(/\/api\/v1\/networking\/matches\/[\w-]+\/feedback$/) &&
      method === 'GET'
    ) {
      if (!eventId) {
        return createResponse(400, { error: 'eventId query parameter required' });
      }

      if (!matchId) {
        return createResponse(400, { error: 'matchId path parameter required' });
      }

      const feedback = await getExistingFeedback(userId, eventId, matchId);

      return createResponse(200, { item: feedback });
    }

    if (
      path.match(/\/api\/v1\/networking\/matches\/[\w-]+\/feedback$/) &&
      method === 'POST'
    ) {
      if (!eventId) {
        return createResponse(400, { error: 'eventId query parameter required' });
      }

      if (!matchId) {
        return createResponse(400, { error: 'matchId path parameter required' });
      }

      const body = safeJsonParse(event.body);
      const feedbackType = body.feedbackType;
      const comment = body.comment;

      if (!isValidFeedbackType(feedbackType)) {
        return createResponse(400, {
          error:
            'feedbackType must be one of INTERESTED, NOT_INTERESTED, RELEVANT, NOT_RELEVANT, REQUESTED_MEETING',
        });
      }

      if (comment !== undefined && typeof comment !== 'string') {
        return createResponse(400, { error: 'comment must be a string' });
      }

      if (typeof comment === 'string' && comment.length > 500) {
        return createResponse(400, {
          error: 'comment must not exceed 500 characters',
        });
      }

      const match = await getMatchSuggestion(userId, eventId, matchId);

      if (!match) {
        return createResponse(404, { error: 'Match suggestion not found' });
      }

      const feedback = await upsertMatchFeedback(
        userId,
        match,
        feedbackType,
        comment
      );

      await updateMatchSuggestionState(
        userId,
        match,
        feedbackType,
        feedback.updatedAt
      );

      await publishDomainEvent('MatchFeedbackSubmitted', 'vem.networking', {
        userId,
        eventId,
        matchId,
        matchedUserId: match.matchedUserId,
        feedbackType,
        submittedAt: feedback.updatedAt,
      });

      return createResponse(200, { item: feedback });
    }

    return createResponse(404, { error: 'Not found' });
  } catch (error: any) {
    console.error('Error:', error);

    if (error.message === 'Invalid JSON body') {
      return createResponse(400, { error: error.message });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};