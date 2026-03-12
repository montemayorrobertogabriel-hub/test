import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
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
import { z } from 'zod';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

const PRESENCE_STALE_SECONDS = 5 * 60;
const PRESENCE_TTL_SECONDS = 24 * 60 * 60;

const PresenceStatusSchema = z.enum(['ONLINE', 'AWAY', 'BUSY', 'OFFLINE']);
const ConnectionTypeSchema = z.enum(['WEB', 'MOBILE', 'VIDEO', 'CHAT']);

const UpsertPresenceSchema = z.object({
  eventId: z.string().min(1),
  status: PresenceStatusSchema,
  roomId: z.string().max(100).optional(),
  connectionType: ConnectionTypeSchema.default('WEB'),
  deviceId: z.string().max(100).optional(),
  metadata: z.record(z.string()).optional(),
});

type PresenceStatus = z.infer<typeof PresenceStatusSchema>;
type ConnectionType = z.infer<typeof ConnectionTypeSchema>;

interface PresenceRecord {
  PK: string;
  SK: string;
  entityType: 'PRESENCE';
  presenceId: string;
  userId: string;
  eventId: string;
  status: PresenceStatus;
  roomId?: string;
  connectionType?: ConnectionType;
  deviceId?: string;
  metadata?: Record<string, string>;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
  TTL: number;
  GSI1PK: string;
  GSI1SK: string;
  GSI2PK: string;
  GSI2SK: string;
}

function getUserIdFromEvent(event: any): string | undefined {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  return claims?.sub || claims?.['cognito:username'];
}

function createResponse(statusCode: number, body: unknown) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    },
    body: JSON.stringify(body),
  };
}

function buildPresenceKeys(userId: string, eventId: string) {
  return {
    PK: `USER#${userId}`,
    SK: `PRESENCE#EVENT#${eventId}`,
  };
}

function buildPresenceIndexes(
  userId: string,
  eventId: string,
  updatedAt: string,
  status: PresenceStatus
) {
  return {
    GSI1PK: `EVENT#${eventId}#PRESENCE`,
    GSI1SK: `UPDATED#${updatedAt}#USER#${userId}`,
    GSI2PK: `PRESENCE#USER#${userId}`,
    GSI2SK: `EVENT#${eventId}#STATUS#${status}`,
  };
}

function isStale(updatedAt: string): boolean {
  const updated = new Date(updatedAt).getTime();
  const now = Date.now();
  return now - updated > PRESENCE_STALE_SECONDS * 1000;
}

function toPublicPresence(item: PresenceRecord | undefined | null) {
  if (!item) {
    return null;
  }

  return {
    presenceId: item.presenceId,
    userId: item.userId,
    eventId: item.eventId,
    status: item.status,
    effectiveStatus:
      item.status !== 'OFFLINE' && isStale(item.updatedAt) ? 'OFFLINE' : item.status,
    roomId: item.roomId,
    connectionType: item.connectionType,
    deviceId: item.deviceId,
    metadata: item.metadata,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    lastSeenAt: item.lastSeenAt,
    isStale: isStale(item.updatedAt),
  };
}

async function publishDomainEvent(
  eventType: string,
  source: string,
  detail: Record<string, unknown>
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

async function getPresence(userId: string, eventId: string): Promise<PresenceRecord | null> {
  const keys = buildPresenceKeys(userId, eventId);

  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: keys,
    })
  );

  return (result.Item as PresenceRecord | undefined) ?? null;
}

async function upsertPresence(
  userId: string,
  input: z.infer<typeof UpsertPresenceSchema>
): Promise<PresenceRecord> {
  const now = new Date().toISOString();
  const ttl = Math.floor(Date.now() / 1000) + PRESENCE_TTL_SECONDS;

  const existing = await getPresence(userId, input.eventId);
  const presenceId = existing?.presenceId ?? ulid();

  const keys = buildPresenceKeys(userId, input.eventId);
  const indexes = buildPresenceIndexes(userId, input.eventId, now, input.status);

  const item: PresenceRecord = {
    ...keys,
    ...indexes,
    entityType: 'PRESENCE',
    presenceId,
    userId,
    eventId: input.eventId,
    status: input.status,
    roomId: input.roomId,
    connectionType: input.connectionType,
    deviceId: input.deviceId,
    metadata: input.metadata,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    lastSeenAt: now,
    TTL: ttl,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: item,
    })
  );

  await publishDomainEvent('PresenceUpdated', 'vem.networking.presence', {
    presenceId: item.presenceId,
    userId: item.userId,
    eventId: item.eventId,
    status: item.status,
    roomId: item.roomId,
    connectionType: item.connectionType,
    updatedAt: item.updatedAt,
  });

  return item;
}

async function markOffline(userId: string, eventId: string): Promise<PresenceRecord> {
  const existing = await getPresence(userId, eventId);

  if (!existing) {
    throw new Error('Presence record not found');
  }

  const now = new Date().toISOString();
  const ttl = Math.floor(Date.now() / 1000) + PRESENCE_TTL_SECONDS;
  const indexes = buildPresenceIndexes(userId, eventId, now, 'OFFLINE');

  const result = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: buildPresenceKeys(userId, eventId),
      UpdateExpression: `
        SET #status = :status,
            updatedAt = :updatedAt,
            lastSeenAt = :lastSeenAt,
            TTL = :ttl,
            GSI1PK = :gsi1pk,
            GSI1SK = :gsi1sk,
            GSI2PK = :gsi2pk,
            GSI2SK = :gsi2sk
      `,
      ExpressionAttributeNames: {
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':status': 'OFFLINE',
        ':updatedAt': now,
        ':lastSeenAt': now,
        ':ttl': ttl,
        ':gsi1pk': indexes.GSI1PK,
        ':gsi1sk': indexes.GSI1SK,
        ':gsi2pk': indexes.GSI2PK,
        ':gsi2sk': indexes.GSI2SK,
      },
      ReturnValues: 'ALL_NEW',
    })
  );

  const updated = result.Attributes as PresenceRecord;

  await publishDomainEvent('PresenceOffline', 'vem.networking.presence', {
    presenceId: updated.presenceId,
    userId: updated.userId,
    eventId: updated.eventId,
    status: updated.status,
    updatedAt: updated.updatedAt,
  });

  return updated;
}

async function listPresenceByEvent(
  eventId: string,
  status?: PresenceStatus,
  limit = 50
): Promise<PresenceRecord[]> {
  const queryResult = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :gsi1pk',
      FilterExpression: status ? '#status = :status' : undefined,
      ExpressionAttributeNames: status
        ? {
            '#status': 'status',
          }
        : undefined,
      ExpressionAttributeValues: status
        ? {
            ':gsi1pk': `EVENT#${eventId}#PRESENCE`,
            ':status': status,
          }
        : {
            ':gsi1pk': `EVENT#${eventId}#PRESENCE`,
          },
      ScanIndexForward: false,
      Limit: limit,
    })
  );

  return (queryResult.Items as PresenceRecord[] | undefined) ?? [];
}

async function listPresenceByUsers(
  eventId: string,
  userIds: string[]
): Promise<PresenceRecord[]> {
  const items = await Promise.all(userIds.map((userId) => getPresence(userId, eventId)));
  return items.filter((item): item is PresenceRecord => Boolean(item));
}

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const path = event.rawPath;
    const userId = getUserIdFromEvent(event);

    if (!userId) {
      return createResponse(401, { error: 'Unauthorized' });
    }

    // GET /api/v1/networking/presence?eventId=...&status=...&userIds=u1,u2
    if (path.match(/\/api\/v1\/networking\/presence$/) && method === 'GET') {
      const eventId = event.queryStringParameters?.eventId;
      const status = event.queryStringParameters?.status as PresenceStatus | undefined;
      const userIdsParam = event.queryStringParameters?.userIds;
      const limit = Number.parseInt(event.queryStringParameters?.limit || '50', 10);

      if (!eventId) {
        return createResponse(400, { error: 'eventId query parameter required' });
      }

      if (Number.isNaN(limit) || limit < 1 || limit > 100) {
        return createResponse(400, { error: 'limit must be between 1 and 100' });
      }

      let items: PresenceRecord[];

      if (userIdsParam) {
        const userIds = userIdsParam
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean);

        if (userIds.length === 0 || userIds.length > 50) {
          return createResponse(400, { error: 'userIds must contain 1 to 50 values' });
        }

        items = await listPresenceByUsers(eventId, userIds);
      } else {
        items = await listPresenceByEvent(eventId, status, limit);
      }

      return createResponse(200, {
        items: items.map(toPublicPresence),
      });
    }

    // GET /api/v1/networking/presence/{userId}?eventId=...
    if (path.match(/\/api\/v1\/networking\/presence\/[\w-]+$/) && method === 'GET') {
      const targetUserId = path.split('/').pop()!;
      const eventId = event.queryStringParameters?.eventId;

      if (!eventId) {
        return createResponse(400, { error: 'eventId query parameter required' });
      }

      const item = await getPresence(targetUserId, eventId);

      if (!item) {
        return createResponse(404, { error: 'Presence record not found' });
      }

      return createResponse(200, toPublicPresence(item));
    }

    // PUT/PATCH /api/v1/networking/presence
    if (
      path.match(/\/api\/v1\/networking\/presence$/) &&
      (method === 'PUT' || method === 'PATCH')
    ) {
      const body = JSON.parse(event.body || '{}');
      const validated = UpsertPresenceSchema.parse(body);
      const item = await upsertPresence(userId, validated);

      return createResponse(200, toPublicPresence(item));
    }

    // DELETE /api/v1/networking/presence?eventId=...
    if (path.match(/\/api\/v1\/networking\/presence$/) && method === 'DELETE') {
      const eventId = event.queryStringParameters?.eventId;

      if (!eventId) {
        return createResponse(400, { error: 'eventId query parameter required' });
      }

      const item = await markOffline(userId, eventId);

      return createResponse(200, toPublicPresence(item));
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

    if (error?.name === 'ConditionalCheckFailedException') {
      return createResponse(409, { error: 'Conflict - resource was modified' });
    }

    if (error?.message?.includes('not found')) {
      return createResponse(404, { error: error.message });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};