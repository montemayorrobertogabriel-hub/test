// src/handlers/analytics/sync-quicksight.ts
import { ScheduledHandler, ScheduledEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  QuickSightClient,
  CreateIngestionCommand,
  DescribeDataSetCommand,
  UpdateDataSetCommand,
} from '@aws-sdk/client-quicksight';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';

// Initialize clients
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: {
    removeUndefinedValues: true,
  },
});
const quickSightClient = new QuickSightClient({});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.ANALYTICS_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;
const AWS_ACCOUNT_ID = process.env.AWS_ACCOUNT_ID!;
const QUICKSIGHT_DATASET_ID = process.env.QUICKSIGHT_DATASET_ID!;
const QUICKSIGHT_INGESTION_ID_PREFIX = process.env.QUICKSIGHT_INGESTION_ID_PREFIX || 'sync';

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

// Query aggregated metrics from DynamoDB for the past 24 hours
async function queryAggregatedMetrics() {
  const today = new Date().toISOString().split('T')[0];
  const yesterday = new Date(Date.now() - 86400000).toISOString().split('T')[0];

  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'begins_with(PK, :pk)',
      ExpressionAttributeValues: {
        ':pk': 'AGGREGATE#',
        ':today': `DATE#${today}`,
        ':yesterday': `DATE#${yesterday}`,
      },
      FilterExpression: 'SK = :today OR SK = :yesterday',
    })
  );

  return result.Items || [];
}

// Query recent analytics events from DynamoDB
async function queryRecentEvents() {
  const today = new Date().toISOString().split('T')[0];

  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk',
      ExpressionAttributeValues: {
        ':pk': `DATE#${today}`,
      },
      Limit: 1000,
      ScanIndexForward: false,
    })
  );

  return result.Items || [];
}

// Verify the QuickSight dataset exists before attempting ingestion
async function verifyDataset(): Promise<boolean> {
  try {
    await quickSightClient.send(
      new DescribeDataSetCommand({
        AwsAccountId: AWS_ACCOUNT_ID,
        DataSetId: QUICKSIGHT_DATASET_ID,
      })
    );
    return true;
  } catch (error: any) {
    if (error.name === 'ResourceNotFoundException') {
      console.error(`QuickSight dataset ${QUICKSIGHT_DATASET_ID} not found.`);
      return false;
    }
    throw error;
  }
}

// Trigger a QuickSight ingestion to refresh the dataset with latest data
async function triggerQuickSightIngestion(syncId: string) {
  const ingestionId = `${QUICKSIGHT_INGESTION_ID_PREFIX}-${syncId}`;

  await quickSightClient.send(
    new CreateIngestionCommand({
      AwsAccountId: AWS_ACCOUNT_ID,
      DataSetId: QUICKSIGHT_DATASET_ID,
      IngestionId: ingestionId,
      IngestionType: 'FULL_REFRESH',
    })
  );

  return ingestionId;
}

// Main scheduled handler
export const handler: ScheduledHandler = async (event: ScheduledEvent) => {
  const now = new Date().toISOString();
  const syncId = Date.now().toString();

  console.log(`Starting QuickSight sync at ${now}`);

  // POINT 1: Query aggregated metrics from DynamoDB for the past 24 hours
  const aggregatedMetrics = await queryAggregatedMetrics();
  console.log(`Fetched ${aggregatedMetrics.length} aggregated metric records`);

  // POINT 2: Query recent analytics events from DynamoDB for today
  const recentEvents = await queryRecentEvents();
  console.log(`Fetched ${recentEvents.length} recent analytics events`);

  // POINT 3: Verify the QuickSight dataset exists before triggering ingestion
  const datasetExists = await verifyDataset();
  if (!datasetExists) {
    console.error('QuickSight dataset not found. Aborting sync.');
    return;
  }

  // POINT 4: Trigger QuickSight ingestion to refresh the dataset with latest data
  const ingestionId = await triggerQuickSightIngestion(syncId);
  console.log(`QuickSight ingestion triggered with ID: ${ingestionId}`);

  // POINT 5: Publish QuickSightSyncCompleted event to EventBridge for downstream consumers
  await publishDomainEvent('QuickSightSyncCompleted', 'vem.analytics.quicksight', {
    syncId,
    ingestionId,
    datasetId: QUICKSIGHT_DATASET_ID,
    aggregatedMetricsCount: aggregatedMetrics.length,
    recentEventsCount: recentEvents.length,
    syncedAt: now,
  });

  console.log(`QuickSight sync completed successfully at ${new Date().toISOString()}`);
};