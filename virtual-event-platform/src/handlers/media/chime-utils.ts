// chime utilities file contains shared clients, env variables, types,
// and helper functions

import { ChimeSDKMeetingsClient } from "@aws-sdk/client-chime-sdk-meetings";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";

// CLIENTS

export const chimeClient = new ChimeSDKMeetingsClient({});

const dynamoClient = new DynamoDBClient({});
export const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});

export const eventBridgeClient = new EventBridgeClient({});

// ENV VARIABLES

export const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
export const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;
export const ENVIRONMENT = process.env.ENVIRONMENT!;

// TYPES

export interface MeetingRecord {
  PK: string;
  SK: string;
  meetingId: string;
  externalMeetingId: string;
  mediaRegion: string;
  status: "ACTIVE" | "ENDED";
  createdAt: string;
  updatedAt: string;
}

// HELPERS

export function createResponse(statusCode: number, body: any) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
    body: JSON.stringify(body),
  };
}

export async function publishDomainEvent(
  eventType: string,
  source: string,
  detail: any,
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
    }),
  );
}
