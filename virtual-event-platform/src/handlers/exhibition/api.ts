// src/handlers/exhibition/api.ts
import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';

const dynamoClient = new DynamoDBClient({});

const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});

const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

// ─── Types ───────────────────────────────────────────────────────────

interface Position3D {
  x: number;
  y: number;
  z: number;
}

interface Dimensions3D {
  width: number;
  height: number;
  depth: number;
}

interface Hall {
  hallId: string;
  eventId: string;
  name: string;
  category: string;
  position: Position3D;
  dimensions: Dimensions3D;
  boothCount: number;
  modelUrl: string;
  createdAt: string;
  updatedAt: string;
}

// ─── Helper Functions ────────────────────────────────────────────────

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

// ─── Hall Operations ─────────────────────────────────────────────────

async function listHalls(eventId: string): Promise<Hall[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `EVENT#${eventId}`,
        ':sk': 'HALL#',
      },
      ScanIndexForward: true,
    })
  );

  return (result.Items || []).map((item: any) => ({
    hallId: item.hallId,
    eventId: item.eventId,
    name: item.name,
    category: item.category,
    position: item.position,
    dimensions: item.dimensions,
    boothCount: item.boothCount,
    modelUrl: item.modelUrl,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }));
}

// ─── Main Handler ────────────────────────────────────────────────────

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const userId = getUserIdFromEvent(event);
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    // GET /api/v1/events/{eventId}/halls — List virtual halls
    if (path.match(/\/api\/v1\/events\/[\w-]+\/halls$/) && method === 'GET') {
      const eventId = path.split('/')[4];

      if (!eventId) {
        return createResponse(400, {
          error: 'eventId is required',
        });
      }

      const halls = await listHalls(eventId);

      // Publish domain event for analytics
      await publishDomainEvent('HallsViewed', 'vem.exhibition', {
        userId,
        eventId,
        hallCount: halls.length,
        viewedAt: new Date().toISOString(),
      });

      return createResponse(200, { items: halls });
    }

    return createResponse(404, { error: 'Not found' });
  } catch (error: any) {
    console.error('Error:', error);

    if (
      error.message.includes('not found') ||
      error.message.includes('Not found')
    ) {
      return createResponse(404, { error: error.message });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};