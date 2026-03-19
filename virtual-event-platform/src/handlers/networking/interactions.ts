import {
  APIGatewayProxyEventV2WithJWTAuthorizer,
  APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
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

type InteractionType =
  | 'MATCH_VIEWED'
  | 'PROFILE_VIEWED'
  | 'BUSINESS_CARD_VIEWED'
  | 'CONNECTION_REQUESTED'
  | 'MEETING_REQUESTED'
  | 'CARD_EXCHANGED';

interface NetworkingInteraction {
  interactionId: string;
  userId: string;
  eventId: string;
  interactionType: InteractionType;
  targetUserId?: string;
  matchId?: string;
  metadata?: Record<string, unknown>;
  recordedAt: string;
}

const ALLOWED_INTERACTION_TYPES: InteractionType[] = [
  'MATCH_VIEWED',
  'PROFILE_VIEWED',
  'BUSINESS_CARD_VIEWED',
  'CONNECTION_REQUESTED',
  'MEETING_REQUESTED',
  'CARD_EXCHANGED',
];

function isValidInteractionType(value: unknown): value is InteractionType {
  return (
    typeof value === 'string' &&
    ALLOWED_INTERACTION_TYPES.includes(value as InteractionType)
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

function buildInteractionSk(
  eventId: string,
  recordedAt: string,
  interactionId: string
): string {
  return `INTERACTION#${eventId}#${recordedAt}#${interactionId}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiresTargetUserId(interactionType: InteractionType): boolean {
  return (
    interactionType === 'PROFILE_VIEWED' ||
    interactionType === 'BUSINESS_CARD_VIEWED' ||
    interactionType === 'CONNECTION_REQUESTED' ||
    interactionType === 'MEETING_REQUESTED' ||
    interactionType === 'CARD_EXCHANGED'
  );
}

function requiresMatchId(interactionType: InteractionType): boolean {
  return interactionType === 'MATCH_VIEWED';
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

async function matchExists(
  userId: string,
  eventId: string,
  matchId: string
): Promise<boolean> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: `MATCH#${eventId}#${matchId}`,
      },
    })
  );

  return Boolean(result.Item);
}

async function markMatchViewed(
  userId: string,
  eventId: string,
  matchId: string,
  viewedAt: string
): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: `MATCH#${eventId}#${matchId}`,
      },
      UpdateExpression:
        'SET #status = :status, viewedAt = :viewedAt',
      ExpressionAttributeNames: {
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':status': 'VIEWED',
        ':viewedAt': viewedAt,
      },
    })
  );
}

async function recordInteraction(
  interaction: NetworkingInteraction
): Promise<NetworkingInteraction> {
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `USER#${interaction.userId}`,
        SK: buildInteractionSk(
          interaction.eventId,
          interaction.recordedAt,
          interaction.interactionId
        ),
        GSI1PK: `EVENT#${interaction.eventId}`,
        GSI1SK: `INTERACTION#${interaction.interactionType}#${interaction.recordedAt}#${interaction.interactionId}`,
        entityType: 'INTERACTION',
        ...interaction,
        TTL: Math.floor(Date.now() / 1000) + 86400 * 90,
      },
    })
  );

  return interaction;
}

async function getInteractions(
  userId: string,
  eventId: string,
  interactionType?: string,
  limit: number = 20
): Promise<NetworkingInteraction[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `USER#${userId}`,
        ':sk': `INTERACTION#${eventId}#`,
      },
      ScanIndexForward: false,
      Limit: limit,
    })
  );

  const items = (result.Items || []) as NetworkingInteraction[];

  if (!interactionType) {
    return items;
  }

  return items.filter((item) => item.interactionType === interactionType);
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

    if (path === '/api/v1/networking/interactions' && method === 'GET') {
      const eventId = event.queryStringParameters?.eventId;
      const interactionType = event.queryStringParameters?.interactionType;
      const limit = parseInt(event.queryStringParameters?.limit || '20', 10);

      if (!eventId) {
        return createResponse(400, { error: 'eventId query parameter required' });
      }

      if (interactionType && !isValidInteractionType(interactionType)) {
        return createResponse(400, {
          error:
            'interactionType must be one of MATCH_VIEWED, PROFILE_VIEWED, BUSINESS_CARD_VIEWED, CONNECTION_REQUESTED, MEETING_REQUESTED, CARD_EXCHANGED',
        });
      }

      const items = await getInteractions(
        userId,
        eventId,
        interactionType,
        Math.min(Math.max(limit, 1), 100)
      );

      return createResponse(200, { items });
    }

    if (path === '/api/v1/networking/interactions' && method === 'POST') {
      const body = safeJsonParse(event.body);

      const eventId = body.eventId;
      const interactionType = body.interactionType;
      const targetUserId = body.targetUserId;
      const matchId = body.matchId;
      const metadata = body.metadata;

      if (!eventId || typeof eventId !== 'string') {
        return createResponse(400, { error: 'eventId is required' });
      }

      if (!isValidInteractionType(interactionType)) {
        return createResponse(400, {
          error:
            'interactionType must be one of MATCH_VIEWED, PROFILE_VIEWED, BUSINESS_CARD_VIEWED, CONNECTION_REQUESTED, MEETING_REQUESTED, CARD_EXCHANGED',
        });
      }

      if (requiresTargetUserId(interactionType)) {
        if (!targetUserId || typeof targetUserId !== 'string') {
          return createResponse(400, {
            error: `targetUserId is required for ${interactionType}`,
          });
        }

        if (targetUserId === userId) {
          return createResponse(400, {
            error: 'targetUserId cannot be the same as the current user',
          });
        }
      }

      if (requiresMatchId(interactionType)) {
        if (!matchId || typeof matchId !== 'string') {
          return createResponse(400, {
            error: `matchId is required for ${interactionType}`,
          });
        }

        const exists = await matchExists(userId, eventId, matchId);
        if (!exists) {
          return createResponse(404, { error: 'Match suggestion not found' });
        }
      }

      if (metadata !== undefined && !isPlainObject(metadata)) {
        return createResponse(400, {
          error: 'metadata must be an object if provided',
        });
      }

      const recordedAt = new Date().toISOString();

      const interaction: NetworkingInteraction = {
        interactionId: ulid(),
        userId,
        eventId,
        interactionType,
        targetUserId,
        matchId,
        metadata,
        recordedAt,
      };

      await recordInteraction(interaction);

      if (interactionType === 'MATCH_VIEWED' && matchId) {
        await markMatchViewed(userId, eventId, matchId, recordedAt);
      }

      await publishDomainEvent('NetworkingInteractionRecorded', 'vem.networking', {
        userId,
        eventId,
        interactionId: interaction.interactionId,
        interactionType,
        targetUserId,
        matchId,
        recordedAt,
      });

      return createResponse(201, { item: interaction });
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