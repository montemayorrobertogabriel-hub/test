// src/handlers/analytics/stream.ts
import { KinesisStreamEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { ulid } from 'ulid';
import { z } from 'zod';

// Initialize clients
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: {
    removeUndefinedValues: true,
  },
});
const eventBridgeClient = new EventBridgeClient({});
const s3Client = new S3Client({});

const TABLE_NAME = process.env.ANALYTICS_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;
const S3_DATA_LAKE_BUCKET = process.env.S3_DATA_LAKE_BUCKET!;

// Validation schema for incoming analytics events
const AnalyticsEventSchema = z.object({
  eventId: z.string().min(1),
  eventType: z.string().min(1),
  source: z.string().min(1),
  userId: z.string().optional(),
  sessionId: z.string().optional(),
  eventId_ref: z.string().optional(),
  properties: z.record(z.string(), z.any()).optional(),
  timestamp: z.string().min(1),
});

// Types
interface AnalyticsEvent {
  eventId: string;
  eventType: string;
  source: string;
  userId?: string;
  sessionId?: string;
  eventId_ref?: string;
  properties?: Record<string, any>;
  timestamp: string;
}

interface EnrichedEvent extends AnalyticsEvent {
  processedAt: string;
  analyticsId: string;
  date: string;
  hour: string;
}

// Helper functions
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

// Enrich event with additional context and metadata
function enrichEvent(event: AnalyticsEvent): EnrichedEvent {
  const now = new Date().toISOString();
  const date = now.split('T')[0];
  const hour = now.split('T')[1].split(':')[0];

  return {
    ...event,
    processedAt: now,
    analyticsId: ulid(),
    date,
    hour,
  };
}

// Store enriched event to DynamoDB for querying
async function storeToAnalyticsTable(enrichedEvent: EnrichedEvent) {
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `EVENT#${enrichedEvent.eventType}`,
        SK: `${enrichedEvent.date}#${enrichedEvent.analyticsId}`,
        GSI1PK: enrichedEvent.userId ? `USER#${enrichedEvent.userId}` : `SYSTEM#ANONYMOUS`,
        GSI1SK: `EVENT#${enrichedEvent.timestamp}`,
        GSI2PK: `DATE#${enrichedEvent.date}`,
        GSI2SK: `HOUR#${enrichedEvent.hour}#${enrichedEvent.analyticsId}`,
        entityType: 'ANALYTICS_EVENT',
        ...enrichedEvent,
      },
    })
  );
}

// Update aggregated metrics for the event type per day
async function updateAggregateMetrics(enrichedEvent: EnrichedEvent) {
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `AGGREGATE#${enrichedEvent.eventType}`,
        SK: `DATE#${enrichedEvent.date}`,
      },
      UpdateExpression:
        'ADD #count :one SET lastUpdated = :lastUpdated, eventType = :eventType, #date = :date',
      ExpressionAttributeNames: {
        '#count': 'count',
        '#date': 'date',
      },
      ExpressionAttributeValues: {
        ':one': 1,
        ':lastUpdated': enrichedEvent.processedAt,
        ':eventType': enrichedEvent.eventType,
        ':date': enrichedEvent.date,
      },
    })
  );
}

// Archive raw event to S3 Data Lake for long-term storage
async function archiveToS3(enrichedEvent: EnrichedEvent) {
  const key = `analytics/${enrichedEvent.date}/${enrichedEvent.hour}/${enrichedEvent.eventType}/${enrichedEvent.analyticsId}.json`;

  await s3Client.send(
    new PutObjectCommand({
      Bucket: S3_DATA_LAKE_BUCKET,
      Key: key,
      Body: JSON.stringify(enrichedEvent),
      ContentType: 'application/json',
    })
  );
}

// Process a single analytics event through the full pipeline
async function processEvent(event: AnalyticsEvent): Promise<void> {
  // POINT 1: Enrich the incoming event with metadata, date, hour, and analytics ID
  const enrichedEvent = enrichEvent(event);

  // POINT 2: Store enriched event to DynamoDB analytics table with GSI keys
  await storeToAnalyticsTable(enrichedEvent);

  // POINT 3: Update aggregated metrics count for the event type per day
  await updateAggregateMetrics(enrichedEvent);

  // POINT 4: Archive raw event to S3 Data Lake for long-term storage and querying
  await archiveToS3(enrichedEvent);

  // POINT 5: Publish enriched event to EventBridge for downstream consumers
  await publishDomainEvent('AnalyticsEventProcessed', 'vem.analytics.stream', {
    analyticsId: enrichedEvent.analyticsId,
    eventType: enrichedEvent.eventType,
    source: enrichedEvent.source,
    userId: enrichedEvent.userId,
    date: enrichedEvent.date,
    processedAt: enrichedEvent.processedAt,
  });
}

// Main Kinesis stream handler
export const handler = async (event: KinesisStreamEvent) => {
  const results = await Promise.allSettled(
    event.Records.map(async (record) => {
      try {
        // POINT 1: Decode base64 Kinesis record data
        const payload = Buffer.from(record.kinesis.data, 'base64').toString('utf-8');
        const rawEvent = JSON.parse(payload);

        // POINT 2: Validate incoming event against schema
        const validated = AnalyticsEventSchema.parse(rawEvent);

        // POINT 3: Process the validated event through the full analytics pipeline
        await processEvent(validated as AnalyticsEvent);

        console.log(`Successfully processed event: ${validated.eventType} - ${validated.eventId}`);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          console.error('Validation error for record:', record.kinesis.sequenceNumber, error.issues);
        } else {
          console.error('Error processing record:', record.kinesis.sequenceNumber, error.message);
          throw error;
        }
      }
    })
  );

  // POINT 4: Log summary of processed and failed records
  const succeeded = results.filter((r) => r.status === 'fulfilled').length;
  const failed = results.filter((r) => r.status === 'rejected').length;
  console.log(`Processed ${succeeded} records successfully, ${failed} failed.`);
};