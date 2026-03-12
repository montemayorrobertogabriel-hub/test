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
import { ulid } from 'ulid';
import { z } from 'zod';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

const CardDetailsSchema = z.object({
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
});

const QRCodeSchema = z.object({
  code: z.string().min(1),
  url: z.string().optional(),
});

const BusinessCardSchema = z.object({
  eventId: z.string().min(1),
  template: z.string().min(1).max(100),
  details: CardDetailsSchema,
});

const CardExchangeSchema = z.object({
  eventId: z.string().min(1),
  recipientId: z.string().min(1),
  context: z.string().max(100).default('PROFILE'),
  message: z.string().max(300).optional(),
  meetingId: z.string().max(100).optional(),
  connectionId: z.string().max(100).optional(),
});

const ExchangeDirectionSchema = z.enum(['SENT', 'RECEIVED', 'ALL']);

type CardDetails = z.infer<typeof CardDetailsSchema>;
type QRCode = z.infer<typeof QRCodeSchema>;
type ExchangeDirection = z.infer<typeof ExchangeDirectionSchema>;

interface BusinessCardRecord {
  PK: string;
  SK: string;
  entityType: 'BUSINESS_CARD';
  cardId: string;
  userId: string;
  eventId: string;
  template: string;
  details: CardDetails;
  qrCode: QRCode;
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
  ownerUserId: string;
  senderId: string;
  recipientId: string;
  senderCardId: string;
  recipientCardId: string;
  exchangedAt: string;
  context: string;
  message?: string;
  meetingId?: string;
  connectionId?: string;
  direction: 'SENT' | 'RECEIVED';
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

function buildExchangeKeys(
  ownerUserId: string,
  eventId: string,
  exchangedAt: string,
  exchangeId: string
) {
  return {
    PK: `USER#${ownerUserId}`,
    SK: `CARD_EXCHANGE#EVENT#${eventId}#${exchangedAt}#${exchangeId}`,
  };
}

function buildExchangeIndexes(
  eventId: string,
  ownerUserId: string,
  direction: 'SENT' | 'RECEIVED',
  exchangedAt: string
) {
  return {
    GSI1PK: `EVENT#${eventId}#CARD_EXCHANGE`,
    GSI1SK: `USER#${ownerUserId}#${direction}#${exchangedAt}`,
    GSI2PK: `CARD_EXCHANGE#USER#${ownerUserId}`,
    GSI2SK: `EVENT#${eventId}#${direction}#${exchangedAt}`,
  };
}

function buildQrCode(cardId: string, eventId: string): QRCode {
  return {
    code: `CARD#${cardId}`,
    url: `/api/v1/networking/business-card/${cardId}?eventId=${eventId}`,
  };
}

function toPublicBusinessCard(item: BusinessCardRecord) {
  return {
    cardId: item.cardId,
    userId: item.userId,
    eventId: item.eventId,
    template: item.template,
    details: item.details,
    qrCode: item.qrCode,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function toPublicExchange(item: CardExchangeRecord) {
  return {
    exchangeId: item.exchangeId,
    senderId: item.senderId,
    recipientId: item.recipientId,
    senderCardId: item.senderCardId,
    recipientCardId: item.recipientCardId,
    exchangedAt: item.exchangedAt,
    context: item.context,
    message: item.message,
    meetingId: item.meetingId,
    connectionId: item.connectionId,
    direction: item.direction,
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
  const cardId = existing?.cardId ?? ulid();

  const item: BusinessCardRecord = {
    ...buildBusinessCardKeys(userId, input.eventId),
    ...buildBusinessCardIndexes(userId, input.eventId),
    entityType: 'BUSINESS_CARD',
    cardId,
    userId,
    eventId: input.eventId,
    template: input.template,
    details: input.details,
    qrCode: existing?.qrCode ?? buildQrCode(cardId, input.eventId),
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
    template: item.template,
    updatedAt: item.updatedAt,
  });

  return item;
}

async function createCardExchange(
  senderId: string,
  input: z.infer<typeof CardExchangeSchema>
): Promise<CardExchangeRecord> {
  if (senderId === input.recipientId) {
    throw new Error('Cannot exchange a business card with yourself');
  }

  const [senderCard, recipientCard] = await Promise.all([
    getBusinessCard(senderId, input.eventId),
    getBusinessCard(input.recipientId, input.eventId),
  ]);

  if (!senderCard) {
    throw new Error('Your business card does not exist for this event');
  }

  if (!recipientCard) {
    throw new Error('Target user business card does not exist for this event');
  }

  const exchangeId = ulid();
  const exchangedAt = new Date().toISOString();

  const senderView: CardExchangeRecord = {
    ...buildExchangeKeys(senderId, input.eventId, exchangedAt, exchangeId),
    ...buildExchangeIndexes(input.eventId, senderId, 'SENT', exchangedAt),
    entityType: 'CARD_EXCHANGE',
    exchangeId,
    ownerUserId: senderId,
    senderId,
    recipientId: input.recipientId,
    senderCardId: senderCard.cardId,
    recipientCardId: recipientCard.cardId,
    exchangedAt,
    context: input.context,
    message: input.message,
    meetingId: input.meetingId,
    connectionId: input.connectionId,
    direction: 'SENT',
  };

  const recipientView: CardExchangeRecord = {
    ...buildExchangeKeys(input.recipientId, input.eventId, exchangedAt, exchangeId),
    ...buildExchangeIndexes(input.eventId, input.recipientId, 'RECEIVED', exchangedAt),
    entityType: 'CARD_EXCHANGE',
    exchangeId,
    ownerUserId: input.recipientId,
    senderId,
    recipientId: input.recipientId,
    senderCardId: senderCard.cardId,
    recipientCardId: recipientCard.cardId,
    exchangedAt,
    context: input.context,
    message: input.message,
    meetingId: input.meetingId,
    connectionId: input.connectionId,
    direction: 'RECEIVED',
  };

  await Promise.all([
    docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: senderView,
      })
    ),
    docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: recipientView,
      })
    ),
  ]);

  await publishDomainEvent('BusinessCardExchanged', 'vem.networking.business-card', {
    exchangeId,
    eventId: input.eventId,
    senderId,
    recipientId: input.recipientId,
    senderCardId: senderCard.cardId,
    recipientCardId: recipientCard.cardId,
    exchangedAt,
    context: input.context,
    meetingId: input.meetingId,
    connectionId: input.connectionId,
  });

  return senderView;
}

async function listCardExchanges(
  userId: string,
  eventId: string,
  direction: ExchangeDirection,
  limit: number
): Promise<CardExchangeRecord[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :skPrefix)',
      FilterExpression: direction !== 'ALL' ? '#direction = :direction' : undefined,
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
    if (
      path.match(/\/api\/v1\/networking\/business-card\/exchanges$/) &&
      method === 'GET'
    ) {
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

      return createResponse(200, {
        items: items.map(toPublicExchange),
      });
    }

    // POST /api/v1/networking/business-card/exchange
    if (
      path.match(/\/api\/v1\/networking\/business-card\/exchange$/) &&
      method === 'POST'
    ) {
      const body = JSON.parse(event.body || '{}');
      const validated = CardExchangeSchema.parse(body);

      const exchange = await createCardExchange(userId, validated);

      return createResponse(201, toPublicExchange(exchange));
    }

    // GET /api/v1/networking/business-card/{userId}?eventId=...
    if (
      path.match(/\/api\/v1\/networking\/business-card\/[\w-]+$/) &&
      method === 'GET'
    ) {
      const targetUserId = path.split('/').pop()!;
      const eventId = event.queryStringParameters?.eventId;

      if (!eventId) {
        return createResponse(400, { error: 'eventId query parameter required' });
      }

      const item = await getBusinessCard(targetUserId, eventId);

      if (!item) {
        return createResponse(404, { error: 'Business card not found' });
      }

      return createResponse(200, toPublicBusinessCard(item));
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

      return createResponse(200, toPublicBusinessCard(item));
    }

    // PUT/PATCH /api/v1/networking/business-card
    if (
      path.match(/\/api\/v1\/networking\/business-card$/) &&
      (method === 'PUT' || method === 'PATCH')
    ) {
      const body = JSON.parse(event.body || '{}');
      const validated = BusinessCardSchema.parse(body);
      const item = await upsertBusinessCard(userId, validated);

      return createResponse(200, toPublicBusinessCard(item));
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

    if (
      error?.message?.includes('does not exist') ||
      error?.message?.includes('not found')
    ) {
      return createResponse(404, { error: error.message });
    }

    if (error?.message?.includes('Cannot exchange')) {
      return createResponse(400, { error: error.message });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};