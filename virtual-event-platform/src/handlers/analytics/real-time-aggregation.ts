// src/handlers/analytics/real-time-aggregation.ts
import { KinesisStreamEvent, KinesisStreamHandler, KinesisStreamBatchResponse } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});

const MAIN_TABLE_NAME = process.env.MAIN_TABLE_NAME!;

interface AnalyticsRecord {
  event_id: string;
  event_type: string;
  source: string;
  timestamp: string;
  user_id?: string;
  event_context_id?: string;
  session_id?: string;
  booth_id?: string;
  detail: string;
  environment: string;
}

const EVENT_METRIC_MAP: Record<string, Array<{ pk: (r: AnalyticsRecord) => string; metric: string }>> = {
  OrderCreated: [
    { pk: (r) => `EVENT#${r.event_context_id}`, metric: 'orders_created' },
    { pk: () => 'GLOBAL#METRICS',               metric: 'orders_created' },
  ],
  TicketCheckedIn: [
    { pk: (r) => `EVENT#${r.event_context_id}`, metric: 'check_ins' },
    { pk: () => 'GLOBAL#METRICS',               metric: 'check_ins' },
  ],
  BoothVisitStarted: [
    { pk: (r) => `BOOTH#${r.booth_id}`,         metric: 'visits' },
    { pk: (r) => `EVENT#${r.event_context_id}`, metric: 'booth_visits' },
  ],
  BoothVisitEnded: [
    { pk: (r) => `BOOTH#${r.booth_id}`,         metric: 'completed_visits' },
  ],
  LeadCaptured: [
    { pk: (r) => `BOOTH#${r.booth_id}`,         metric: 'leads_captured' },
    { pk: (r) => `EVENT#${r.event_context_id}`, metric: 'total_leads' },
    { pk: () => 'GLOBAL#METRICS',               metric: 'leads_captured' },
  ],
  ConnectionAccepted: [
    { pk: (r) => `EVENT#${r.event_context_id}`, metric: 'connections_made' },
    { pk: () => 'GLOBAL#METRICS',               metric: 'connections_made' },
  ],
  MeetingScheduled: [
    { pk: (r) => `EVENT#${r.event_context_id}`, metric: 'meetings_scheduled' },
    { pk: () => 'GLOBAL#METRICS',               metric: 'meetings_scheduled' },
  ],
  ChatMessageSent: [
    { pk: (r) => `SESSION#${r.session_id}`,     metric: 'messages_sent' },
    { pk: () => 'GLOBAL#METRICS',               metric: 'messages_sent' },
  ],
  QuestionSubmitted: [
    { pk: (r) => `SESSION#${r.session_id}`,     metric: 'questions_submitted' },
    { pk: (r) => `EVENT#${r.event_context_id}`, metric: 'questions_submitted' },
  ],
  PollVoted: [
    { pk: (r) => `SESSION#${r.session_id}`,     metric: 'poll_votes' },
    { pk: (r) => `EVENT#${r.event_context_id}`, metric: 'poll_votes' },
  ],
  SessionStarted: [
    { pk: (r) => `SESSION#${r.session_id}`,     metric: 'session_started' },
    { pk: (r) => `EVENT#${r.event_context_id}`, metric: 'sessions_started' },
  ],
  AttendeeJoinedSession: [
    { pk: (r) => `SESSION#${r.session_id}`,     metric: 'attendees_joined' },
    { pk: (r) => `EVENT#${r.event_context_id}`, metric: 'session_attendances' },
  ],
};

export const handler: KinesisStreamHandler = async (
  event: KinesisStreamEvent
): Promise<KinesisStreamBatchResponse> => {
  const failures: string[] = [];

  for (const record of event.Records) {
    try {
      const payload = JSON.parse(
        Buffer.from(record.kinesis.data, 'base64').toString('utf-8')
      ) as AnalyticsRecord;
      await processRecord(payload);
    } catch (err) {
      process.stderr.write(`Failed to process record ${record.kinesis.sequenceNumber}: ${String(err)}\n`);
      failures.push(record.kinesis.sequenceNumber);
    }
  }

  return {
    batchItemFailures: failures.map((seq) => ({ itemIdentifier: seq })),
  };
};

async function processRecord(record: AnalyticsRecord): Promise<void> {
  const metricConfigs = Object.prototype.hasOwnProperty.call(EVENT_METRIC_MAP, record.event_type)
    ? EVENT_METRIC_MAP[record.event_type]
    : undefined;

  if (!metricConfigs || metricConfigs.length === 0) {
    await incrementMetric('GLOBAL#METRICS', 'AGGREGATE#EVENTS', 'total_events', record.timestamp);
    return;
  }

  const hourBucket = getHourBucket(record.timestamp);

  const updates = metricConfigs.flatMap((cfg) => {
    const pk = cfg.pk(record);
    if (!pk || pk.includes('#undefined')) return [];
    return [
      incrementMetric(pk, 'AGGREGATE#ALL_TIME', cfg.metric, record.timestamp),
      incrementMetric(pk, `AGGREGATE#HOUR#${hourBucket}`, cfg.metric, record.timestamp),
    ];
  });

  if (record.user_id && record.event_context_id) {
    updates.push(trackUniqueUser(record.event_context_id, record.user_id, hourBucket));
  }
  await Promise.all(updates);
}

async function incrementMetric(
  pk: string,
  sk: string,
  metric: string,
  timestamp: string
): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: pk, SK: sk },
      UpdateExpression:
        'ADD #metric :one SET entityType = :entityType, GSI1PK = :gsi1pk, GSI1SK = :gsi1sk, updatedAt = :updatedAt',
      ExpressionAttributeNames: { '#metric': metric },
      ExpressionAttributeValues: {
        ':one':        1,
        ':entityType': 'METRIC',
        ':gsi1pk':     'METRIC',
        ':gsi1sk':     `${pk}#${sk}`,
        ':updatedAt':  timestamp,
      },
    })
  );
}

async function trackUniqueUser(
  eventId: string,
  userId: string,
  hourBucket: string
): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: MAIN_TABLE_NAME,
      Key: {
        PK: `EVENT#${eventId}`,
        SK: `UNIQUE_USERS#HOUR#${hourBucket}`,
      },
      UpdateExpression:
        'ADD user_ids :userId SET entityType = :entityType, updatedAt = :now',
      ExpressionAttributeValues: {
        ':userId':     new Set([userId]),
        ':entityType': 'UNIQUE_USERS',
        ':now':        new Date().toISOString(),
      },
    })
  );
}

function getHourBucket(timestamp: string): string {
  const d = new Date(timestamp);
  const yyyy = d.getUTCFullYear();
  const MM   = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd   = String(d.getUTCDate()).padStart(2, '0');
  const HH   = String(d.getUTCHours()).padStart(2, '0');
  return `${yyyy}-${MM}-${dd}T${HH}`;
}
