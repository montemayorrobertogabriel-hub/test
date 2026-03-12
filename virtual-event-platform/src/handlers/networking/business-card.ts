import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import { z } from 'zod';
import { ulid } from 'ulid';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

const BusinessCardSchema = z.object({
  eventId: z.string().min(1),
  fullName: z.string().min(1).max(150),
  jobTitle: z.string().max(150).optional(),
  company: z.string().max(150).optional(),
  email: z.string().email().optional(),
  phone: z.string().max(50).optional(),
  websiteUrl: z.string().url().optional(),
  linkedinUrl: z.string().url().optional(),
  bio: z.string().max(1000).optional(),
  skills: z.array(z.string().min(1).max(50)).max(20).default([]),
  interests: z.array(z.string().min(1).max(50)).max(20).default([]),
  isPublic: z.boolean().default(true),
});

const CardExchangeSchema = z.object({
  eventId: z.string().min(1),
  targetUserId: z.string().min(1),
  channel: z.enum(['PROFILE', 'CHAT', 'MEETING', 'BOOTH', 'MANUAL']).default('PROFILE'),
  message: z.string().max(300).optional(),
  meetingId: z.string().max(100).optional(),
  connectionId: z.string().max(100).optional(),
});

const ExchangeDirectionSchema = z.enum(['SENT', 'RECEIVED', 'ALL']);

type ExchangeDirection = z.infer<typeof ExchangeDirectionSchema>;

interface BusinessCardRecord {
  PK: string;
  SK: string;
  entityType: 'BUSINESS_CARD';
  cardId: string;
  userId: string;
  eventId: string;
  fullName: string;
  jobTitle?: string;
  company?: string;
  email?: string;
  phone?: string;
  websiteUrl?: string;
  linkedinUrl?: string;
  bio?: string;
  skills: string[];
  interests: string[];
  isPublic: boolean;
  createdAt: string;
  updatedAt: string;
  GSI1PK: string;
  GSI1SK: string;
  GSI2PK: string;
  GSI2SK: string;
}

interface CardExchangeRecord {
  PK: string;
  SK: string;
  entityType: 'CARD_EXCHANGE';
  exchangeId: string;
  eventId: string;
  ownerUserId: string;
  otherUserId: string;
  ownerCardId: string;
  otherCardId: string;
  direction: 'SENT' | 'RECEIVED';
  channel: 'PROFILE' | 'CHAT' | 'MEETING' | 'BOOTH' | 'MANUAL';
  message?: string;
  meetingId?: string;
  connectionId?: string;
  createdAt: string;
  GSI1PK: string;
  GSI1SK: string;
  GSI2PK: string;
  GSI2SK: string;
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

function getUserIdFromEvent(event: any): string | undefined {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  return claims?.sub || claims?.['cognito:username'];
}

function buildBusinessCardKeys(userId: string, eventId: string) {
  return {
    PK: `USER#${userId}`,
    SK: `BUSINESS_CARD#EVENT#${eventId}`,
  };
}

function buildBusinessCardIndexes(userId: string, eventId: string) {
  return {
    GSI1PK: `EVENT#${eventId}#BUSINESS_CARD`,
    GSI1SK: `USER#${userId}`,
    GSI2PK: `BUSINESS_CARD#USER#${userId}`,
    GSI2SK: `EVENT#${eventId}`,
  };
}

function buildExchangeKeys(userId: string, eventId: string, exchangeId: string, createdAt: string) {
  return {
    PK: `USER#${userId}`,
    SK: `CARD_EXCHANGE#EVENT#${eventId}#${createdAt}#${exchangeId}`,
  };
}

function buildExchangeIndexes(eventId: string, userId: string, direction: 'SENT' | 'RECEIVED') {
  return {
    GSI1PK: `EVENT#${eventId}#CARD_EXCHANGE`,
    GSI1SK: `USER#${userId}#${direction}`,
    GSI2PK: `CARD_EXCHANGE#USER#${userId}`,
    GSI2SK: `EVENT#${eventId}#${direction}`,
  };
}

async function publishDomainEvent(
  detailType: string,
  source: string,
  detail: Record<string, unknown>
) {
  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS_NAME,
          Source: source,
          DetailType: detailType,
          Detail: JSON.stringify(detail),
          Time: new Date(),
        },
      ],
    })
  );
}

async function getBusinessCard(
  userId: string,
  eventId: string
): Promise<BusinessCardRecord | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: buildBusinessCardKeys(userId, eventId),
    })
  );

  return (result.Item as BusinessCardRecord | undefined) ?? null;
}

async function upsertBusinessCard(
  userId: string,
  input: z.infer<typeof BusinessCardSchema>
): Promise<BusinessCardRecord> {
  const existing = await getBusinessCard(userId, input.eventId);
  const now = new Date().toISOString();

  const item: BusinessCardRecord = {
    ...buildBusinessCardKeys(userId, input.eventId),
    ...buildBusinessCardIndexes(userId, input.eventId),
    entityType: 'BUSINESS_CARD',
    cardId: existing?.cardId ?? ulid(),
    userId,
    eventId: input.eventId,
    fullName: input.fullName,
    jobTitle: input.jobTitle,
    company: input.company,
    email: input.email,
    phone: input.phone,
    websiteUrl: input.websiteUrl,
    linkedinUrl: input.linkedinUrl,
    bio: input.bio,
    skills: input.skills,
    interests: input.interests,
    isPublic: input.isPublic,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: item,
    })
  );

  await publishDomainEvent('BusinessCardUpdated', 'vem.networking.business-card', {
    cardId: item.cardId,
    userId: item.userId,
    eventId: item.eventId,
    updatedAt: item.updatedAt,
    isPublic: item.isPublic,
  });

  return item;
}

function toPublicBusinessCard(
  item: BusinessCardRecord,
  requesterUserId?: string
) {
  const isOwner = requesterUserId === item.userId;

  if (!item.isPublic && !isOwner) {
    return {
      cardId: item.cardId,
      userId: item.userId,
      eventId: item.eventId,
      fullName: item.fullName,
      jobTitle: item.jobTitle,
      company: item.company,
      bio: item.bio,
      skills: item.skills,
      interests: item.interests,
      isPublic: item.isPublic,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  return {
    cardId: item.cardId,
    userId: item.userId,
    eventId: item.eventId,
    fullName: item.fullName,
    jobTitle: item.jobTitle,
    company: item.company,
    email: item.email,
    phone: item.phone,
    websiteUrl: item.websiteUrl,
    linkedinUrl: item.linkedinUrl,
    bio: item.bio,
    skills: item.skills,
    interests: item.interests,
    isPublic: item.isPublic,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

async function createCardExchange(
  ownerUserId: string,
  input: z.infer<typeof CardExchangeSchema>
): Promise<CardExchangeRecord> {
  if (ownerUserId === input.targetUserId) {
    throw new Error('Cannot exchange a business card with yourself');
  }

  const [ownerCard, targetCard] = await Promise.all([
    getBusinessCard(ownerUserId, input.eventId),
    getBusinessCard(input.targetUserId, input.eventId),
  ]);

  if (!ownerCard) {
    throw new Error('Your business card does not exist for this event');
  }

  if (!targetCard) {
    throw new Error('Target user business card does not exist for this event');
  }

  const exchangeId = ulid();
  const createdAt = new Date().toISOString();

  const ownerExchange: CardExchangeRecord = {
    ...buildExchangeKeys(ownerUserId, input.eventId, exchangeId, createdAt),
    ...buildExchangeIndexes(input.eventId, ownerUserId, 'SENT'),
    entityType: 'CARD_EXCHANGE',
    exchangeId,
    eventId: input.eventId,
    ownerUserId,
    otherUserId: input.targetUserId,
    ownerCardId: ownerCard.cardId,
    otherCardId: targetCard.cardId,
    direction: 'SENT',
    channel: input.channel,
    message: input.message,
    meetingId: input.meetingId,
    connectionId: input.connectionId,
    createdAt,
  };

  const targetExchange: CardExchangeRecord = {
    ...buildExchangeKeys(input.targetUserId, input.eventId, exchangeId, createdAt),
    ...buildExchangeIndexes(input.eventId, input.targetUserId, 'RECEIVED'),
    entityType: 'CARD_EXCHANGE',
    exchangeId,
    eventId: input.eventId,
    ownerUserId: input.targetUserId,
    otherUserId: ownerUserId,
    ownerCardId: targetCard.cardId,
    otherCardId: ownerCard.cardId,
    direction: 'RECEIVED',
    channel: input.channel,
    message: input.message,
    meetingId: input.meetingId,
    connectionId: input.connectionId,
    createdAt,
  };

  await Promise.all([
    docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: ownerExchange,
      })
    ),
    docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: targetExchange,
      })
    ),
  ]);

  await publishDomainEvent('BusinessCardExchanged', 'vem.networking.business-card', {
    exchangeId,
    eventId: input.eventId,
    fromUserId: ownerUserId,
    toUserId: input.targetUserId,
    channel: input.channel,
    meetingId: input.meetingId,
    connectionId: input.connectionId,
    createdAt,
  });

  return ownerExchange;
}

async function listCardExchanges(
  userId: string,
  eventId: string,
  direction: ExchangeDirection = 'ALL',
  limit = 50
): Promise<CardExchangeRecord[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      FilterExpression:
        direction !== 'ALL' ? '#direction = :direction' : undefined,
      ExpressionAttributeNames:
        direction !== 'ALL'
          ? {
              '#direction': 'direction',
            }
          : undefined,
      ExpressionAttributeValues:
        direction !== 'ALL'
          ? {
              ':pk': `USER#${userId}`,
              ':skPrefix': `CARD_EXCHANGE#EVENT#${eventId}#`,
              ':direction': direction,
            }
          : {
              ':pk': `USER#${userId}`,
              ':skPrefix': `CARD_EXCHANGE#EVENT#${eventId}#`,
            },
      ScanIndexForward: false,
      Limit: limit,
    })
  );

  return (result.Items as CardExchangeRecord[] | undefined) ?? [];
}

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const path = event.rawPath;
    const userId = getUserIdFromEvent(event);

    if (!userId) {
      return createResponse(401, { error: 'Unauthorized' });
    }

    // GET /api/v1/networking/business-card/exchanges?eventId=...&direction=...
    if (path.match(/\/api\/v1\/networking\/business-card\/exchanges$/) && method === 'GET') {
      const eventId = event.queryStringParameters?.eventId;
      const directionRaw = event.queryStringParameters?.direction ?? 'ALL';
      const limit = Number.parseInt(event.queryStringParameters?.limit || '50', 10);

      if (!eventId) {
        return createResponse(400, { error: 'eventId query parameter required' });
      }

      if (Number.isNaN(limit) || limit < 1 || limit > 100) {
        return createResponse(400, { error: 'limit must be between 1 and 100' });
      }

      const direction = ExchangeDirectionSchema.parse(directionRaw);
      const items = await listCardExchanges(userId, eventId, direction, limit);

      return createResponse(200, { items });
    }

    // POST /api/v1/networking/business-card/exchange
    if (path.match(/\/api\/v1\/networking\/business-card\/exchange$/) && method === 'POST') {
      const body = JSON.parse(event.body || '{}');
      const validated = CardExchangeSchema.parse(body);

      const exchange = await createCardExchange(userId, validated);

      return createResponse(201, exchange);
    }

    // GET /api/v1/networking/business-card/{userId}?eventId=...
    if (path.match(/\/api\/v1\/networking\/business-card\/[\w-]+$/) && method === 'GET') {
      const targetUserId = path.split('/').pop()!;
      const eventId = event.queryStringParameters?.eventId;

      if (!eventId) {
        return createResponse(400, { error: 'eventId query parameter required' });
      }

      const item = await getBusinessCard(targetUserId, eventId);

      if (!item) {
        return createResponse(404, { error: 'Business card not found' });
      }

      return createResponse(200, toPublicBusinessCard(item, userId));
    }

    // GET /api/v1/networking/business-card?eventId=...
    if (path.match(/\/api\/v1\/networking\/business-card$/) && method === 'GET') {
      const eventId = event.queryStringParameters?.eventId;

      if (!eventId) {
        return createResponse(400, { error: 'eventId query parameter required' });
      }

      const item = await getBusinessCard(userId, eventId);

      if (!item) {
        return createResponse(404, { error: 'Business card not found' });
      }

      return createResponse(200, toPublicBusinessCard(item, userId));
    }

    // PUT/PATCH /api/v1/networking/business-card
    if (
      path.match(/\/api\/v1\/networking\/business-card$/) &&
      (method === 'PUT' || method === 'PATCH')
    ) {
      const body = JSON.parse(event.body || '{}');
      const validated = BusinessCardSchema.parse(body);
      const item = await upsertBusinessCard(userId, validated);

      return createResponse(200, toPublicBusinessCard(item, userId));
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

    if (error?.message?.includes('not found') || error?.message?.includes('does not exist')) {
      return createResponse(404, { error: error.message });
    }

    if (error?.message?.includes('Cannot exchange')) {
      return createResponse(400, { error: error.message });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};