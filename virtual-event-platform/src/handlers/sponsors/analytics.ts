import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import { ulid } from 'ulid';
import { z } from 'zod';
import { createResponse } from '../../shared/utils/http';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

const schema = z.object({
  sponsorId: z.string(),
  eventId: z.string(),
  action: z.enum(['VIEW', 'CLICK', 'INTEREST', 'LEAD']),
  email: z.string().email().optional(),
  name: z.string().optional(),
});

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const body = JSON.parse(event.body || '{}');
    const data = schema.parse(body);

    const id = ulid();
    const timestamp = new Date().toISOString();

    // Analytics item
    const item = {
      PK: `SPONSOR#${data.sponsorId}`,
      SK: `ANALYTICS#${timestamp}#${id}`,
      entityType: 'SPONSOR_ANALYTICS',
      sponsorId: data.sponsorId,
      eventId: data.eventId,
      action: data.action,
      createdAt: timestamp,
    };

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: item,
      })
    );

    // Lead generation (only if LEAD action)
    if (data.action === 'LEAD') {
      const leadItem = {
        PK: `SPONSOR#${data.sponsorId}`,
        SK: `LEAD#${timestamp}#${id}`,
        entityType: 'SPONSOR_LEAD',
        sponsorId: data.sponsorId,
        eventId: data.eventId,
        email: data.email,
        name: data.name,
        createdAt: timestamp,
      };

      await docClient.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: leadItem,
        })
      );
    }

    // Emit event
    await eventBridgeClient.send(
      new PutEventsCommand({
        Entries: [
          {
            EventBusName: EVENT_BUS_NAME,
            Source: 'sponsor.analytics',
            DetailType: 'SponsorAnalyticsCreated',
            Detail: JSON.stringify(item),
          },
        ],
      })
    );

    return createResponse(200, {
      success: true,
      data: item,
    });
  } catch (error: any) {
    return createResponse(400, {
      success: false,
      message: error.message,
    });
  }
};