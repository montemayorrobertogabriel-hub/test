import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  GetCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import { z } from 'zod';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

interface Booth {
  boothId: string;
  eventId: string;
  hallId: string;
  exhibitorId: string;
  exhibitorName: string;
  boothType: 'STANDARD' | 'PREMIUM' | 'PLATINUM' | 'CUSTOM';
  status: 'DRAFT' | 'PUBLISHED' | 'LIVE';
  design?: {
    modelUrl?: string;
    brandColors?: string[];
    logoUrl?: string;
    bannerUrls?: string[];
  };
  products?: Array<{
    productId: string;
    name: string;
    description?: string;
    model3dUrl?: string;
    images?: string[];
  }>;
  updatedAt?: string;
  updatedBy?: string;
}

const UpdateBoothSchema = z.object({
  design: z
    .object({
      modelUrl: z.string().url().optional(),
      brandColors: z.array(z.string()).optional(),
      logoUrl: z.string().url().optional(),
      bannerUrls: z.array(z.string().url()).optional(),
    })
    .optional(),
  products: z
    .array(
      z.object({
        productId: z.string(),
        name: z.string(),
        description: z.string().optional(),
        model3dUrl: z.string().url().optional(),
        images: z.array(z.string().url()).optional(),
      })
    )
    .optional(),
});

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

function getUserIdFromEvent(event: any): string {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  return claims?.sub || claims?.['cognito:username'];
}

async function publishDomainEvent(eventType: string, source: string, detail: any) {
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

async function getBooth(eventId: string, boothId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${eventId}`,
        SK: `BOOTH#${boothId}`,
      },
    })
  );

  return result.Item;
}

async function updateBooth(
  eventId: string,
  boothId: string,
  updates: any,
  userId: string
) {
  const now = new Date().toISOString();

  const result = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${eventId}`,
        SK: `BOOTH#${boothId}`,
      },
      UpdateExpression:
        'SET design = if_not_exists(design, :emptyDesign), products = if_not_exists(products, :emptyProducts), updatedAt = :updatedAt, updatedBy = :updatedBy',
      ExpressionAttributeValues: {
        ':emptyDesign': updates.design || {},
        ':emptyProducts': updates.products || [],
        ':updatedAt': now,
        ':updatedBy': userId,
      },
      ReturnValues: 'ALL_NEW',
    })
  );

  await publishDomainEvent('BoothUpdated', 'vem.exhibition', {
    eventId,
    boothId,
    updatedBy: userId,
    updatedAt: now,
  });

  return result.Attributes;
}

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const path = event.rawPath;
    const userId = getUserIdFromEvent(event);

    if (path.match(/\/api\/v1\/exhibition\/booths\/[\w-]+$/) && method === 'GET') {
      const boothId = path.split('/')[5];
      const eventId = event.queryStringParameters?.eventId;

      if (!eventId) {
        return createResponse(400, { error: 'eventId required' });
      }

      const booth = await getBooth(eventId, boothId);

      if (!booth) {
        return createResponse(404, { error: 'Booth not found' });
      }

      return createResponse(200, booth);
    }

    if (path.match(/\/api\/v1\/exhibition\/booths\/[\w-]+$/) && method === 'PUT') {
      const boothId = path.split('/')[5];
      const eventId = event.queryStringParameters?.eventId;

      if (!eventId) {
        return createResponse(400, { error: 'eventId required' });
      }

      const body = JSON.parse(event.body || '{}');
      const validated = UpdateBoothSchema.parse(body);

      const updatedBooth = await updateBooth(eventId, boothId, validated, userId);

      return createResponse(200, updatedBooth);
    }

    return createResponse(404, { error: 'Not found' });
  } catch (error: any) {
    console.error(error);

    if (error.name === 'ZodError') {
      return createResponse(400, { error: 'Invalid request body', details: error.errors });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};