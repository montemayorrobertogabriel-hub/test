// src/handlers/analytics/scheduled-aggregation.ts
import { ScheduledHandler } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient, QueryCommand, UpdateCommand, PutCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  AthenaClient,
  StartQueryExecutionCommand,
  GetQueryExecutionCommand,
  QueryExecutionState,
} from '@aws-sdk/client-athena';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const athenaClient = new AthenaClient({});

const MAIN_TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const ATHENA_WORKGROUP = process.env.ATHENA_WORKGROUP!;
const ENVIRONMENT = process.env.ENVIRONMENT!;
const GLUE_DB = `vem${ENVIRONMENT}analytics`;

export const handler: ScheduledHandler = async (_event) => {
  const now = new Date();
  const periodEnd = new Date(now);
  periodEnd.setMinutes(0, 0, 0);
  const periodStart = new Date(periodEnd);
  periodStart.setHours(periodStart.getHours() - 1);

  const periodStartISO = periodStart.toISOString();
  const periodEndISO = periodEnd.toISOString();

  process.stdout.write(`Running scheduled aggregation: ${periodStartISO} -> ${periodEndISO}
`);

  const results = await Promise.allSettled([
    aggregateEventAttendance(periodStartISO, periodEndISO),
    aggregateBoothEngagement(periodStartISO, periodEndISO),
    aggregateSessionEngagement(periodStartISO, periodEndISO),
    aggregateNetworkingActivity(periodStartISO, periodEndISO),
    runAthenaHourlyRollup(periodStartISO, periodEndISO),
  ]);

  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      process.stderr.write(`Aggregation task ${i} failed: ${String(r.reason)}
`);
    }
  });

  process.stdout.write('Scheduled aggregation completed');
};

async function aggregateEventAttendance(periodStart: string, periodEnd: string): Promise<void> {
  const hourBucket = periodStart.substring(0, 13);

  const result = await docClient.send(
    new QueryCommand({
      TableName: MAIN_TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': 'METRIC',
        ':sk': 'EVENT#',
      },
    })
  );

  const items = result.Items ?? [];
  process.stdout.write(`Aggregating ${items.length} event metric rows for attendance
`);

  for (const item of items) {
    const eventId = (item.PK as string).replace('EVENT#', '');

    await docClient.send(
      new UpdateCommand({
        TableName: MAIN_TABLE_NAME,
        Key: {
          PK: `EVENT#${eventId}`,
          SK: `HOURLY_SUMMARY#${hourBucket}`,
        },
        UpdateExpression:
          'SET check_ins = :checkIns, orders_created = :ordersCreated, ' +
          'booth_visits = :boothVisits, connections_made = :connections, ' +
          'session_attendances = :sessionAttendances, ' +
          'period_start = :ps, period_end = :pe, entityType = :type, updatedAt = :now, ' +
          'GSI1PK = :gsi1pk, GSI1SK = :gsi1sk',
        ExpressionAttributeValues: {
          ':checkIns':          Number(item.check_ins ?? 0),
          ':ordersCreated':     Number(item.orders_created ?? 0),
          ':boothVisits':       Number(item.booth_visits ?? 0),
          ':connections':       Number(item.connections_made ?? 0),
          ':sessionAttendances':Number(item.session_attendances ?? 0),
          ':ps':                periodStart,
          ':pe':                periodEnd,
          ':type':              'HOURLY_EVENT_SUMMARY',
          ':now':               new Date().toISOString(),
          ':gsi1pk':            `EVENT_HOURLY_SUMMARY#${eventId}`,
          ':gsi1sk':            hourBucket,
        },
      })
    );
  }
}

async function aggregateBoothEngagement(periodStart: string, periodEnd: string): Promise<void> {
  const hourBucket = periodStart.substring(0, 13);

  const result = await docClient.send(
    new QueryCommand({
      TableName: MAIN_TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': 'METRIC',
        ':sk': 'BOOTH#',
      },
    })
  );

  const items = result.Items ?? [];
  process.stdout.write(`Aggregating ${items.length} booth metric rows
`);

  for (const item of items) {
    const boothId = (item.PK as string).replace('BOOTH#', '');

    await docClient.send(
      new UpdateCommand({
        TableName: MAIN_TABLE_NAME,
        Key: {
          PK: `BOOTH#${boothId}`,
          SK: `HOURLY_SUMMARY#${hourBucket}`,
        },
        UpdateExpression:
          'SET visits = :visits, leads_captured = :leads, completed_visits = :completed, ' +
          'period_start = :ps, period_end = :pe, entityType = :type, updatedAt = :now, ' +
          'GSI1PK = :gsi1pk, GSI1SK = :gsi1sk',
        ExpressionAttributeValues: {
          ':visits':    Number(item.visits ?? 0),
          ':leads':     Number(item.leads_captured ?? 0),
          ':completed': Number(item.completed_visits ?? 0),
          ':ps':        periodStart,
          ':pe':        periodEnd,
          ':type':      'HOURLY_BOOTH_SUMMARY',
          ':now':       new Date().toISOString(),
          ':gsi1pk':    `BOOTH_HOURLY_SUMMARY#${boothId}`,
          ':gsi1sk':    hourBucket,
        },
      })
    );
  }
}

async function aggregateSessionEngagement(periodStart: string, periodEnd: string): Promise<void> {
  const hourBucket = periodStart.substring(0, 13);

  const result = await docClient.send(
    new QueryCommand({
      TableName: MAIN_TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': 'METRIC',
        ':sk': 'SESSION#',
      },
    })
  );

  const items = result.Items ?? [];
  process.stdout.write(`Aggregating ${items.length} session metric rows
`);

  for (const item of items) {
    const sessionId = (item.PK as string).replace('SESSION#', '');

    await docClient.send(
      new UpdateCommand({
        TableName: MAIN_TABLE_NAME,
        Key: {
          PK: `SESSION#${sessionId}`,
          SK: `HOURLY_SUMMARY#${hourBucket}`,
        },
        UpdateExpression:
          'SET attendees_joined = :attendees, messages_sent = :msgs, ' +
          'questions_submitted = :questions, poll_votes = :votes, ' +
          'period_start = :ps, period_end = :pe, entityType = :type, updatedAt = :now, ' +
          'GSI1PK = :gsi1pk, GSI1SK = :gsi1sk',
        ExpressionAttributeValues: {
          ':attendees': Number(item.attendees_joined ?? 0),
          ':msgs':      Number(item.messages_sent ?? 0),
          ':questions': Number(item.questions_submitted ?? 0),
          ':votes':     Number(item.poll_votes ?? 0),
          ':ps':        periodStart,
          ':pe':        periodEnd,
          ':type':      'HOURLY_SESSION_SUMMARY',
          ':now':       new Date().toISOString(),
          ':gsi1pk':    `SESSION_HOURLY_SUMMARY#${sessionId}`,
          ':gsi1sk':    hourBucket,
        },
      })
    );
  }
}

async function aggregateNetworkingActivity(periodStart: string, periodEnd: string): Promise<void> {
  const hourBucket = periodStart.substring(0, 13);

  const result = await docClient.send(
    new QueryCommand({
      TableName: MAIN_TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': 'GLOBAL#METRICS',
        ':sk': 'AGGREGATE#HOUR#',
      },
    })
  );

  const items = result.Items ?? [];
  const currentHourItem = items.find((i) => (i.SK as string).includes(hourBucket));
  if (!currentHourItem) return;

  await docClient.send(
    new PutCommand({
      TableName: MAIN_TABLE_NAME,
      Item: {
        PK:                 'GLOBAL#METRICS',
        SK:                 `HOURLY_SUMMARY#${hourBucket}`,
        connections_made:   Number(currentHourItem.connections_made ?? 0),
        meetings_scheduled: Number(currentHourItem.meetings_scheduled ?? 0),
        leads_captured:     Number(currentHourItem.leads_captured ?? 0),
        orders_created:     Number(currentHourItem.orders_created ?? 0),
        messages_sent:      Number(currentHourItem.messages_sent ?? 0),
        period_start:       periodStart,
        period_end:         periodEnd,
        entityType:         'GLOBAL_HOURLY_SUMMARY',
        updatedAt:          new Date().toISOString(),
        GSI1PK:             'GLOBAL_HOURLY_SUMMARY',
        GSI1SK:             hourBucket,
      },
    })
  );
}

async function runAthenaHourlyRollup(periodStart: string, periodEnd: string): Promise<void> {
  const hourBucket = periodStart.substring(0, 13);
  const [datePart] = hourBucket.split('T');
  const parts = datePart.split('-');
  const year  = parts[0];
  const month = parts[1];
  const day   = parts[2];
  const ps    = periodStart.replace('T', ' ').replace('Z', '');
  const pe    = periodEnd.replace('T', ' ').replace('Z', '');

  const query = [
    'SELECT',
    '  event_type,',
    '  source,',
    '  COUNT(*) AS event_count,',
    '  COUNT(DISTINCT user_id) AS unique_users,',
    '  COUNT(DISTINCT event_context_id) AS unique_events,',
    '  COUNT(DISTINCT session_id) AS unique_sessions,',
    '  COUNT(DISTINCT booth_id) AS unique_booths,',
    '  MIN(timestamp) AS period_start,',
    '  MAX(timestamp) AS period_end',
    `FROM "${GLUE_DB}"."events"`,
    `WHERE year = '${year}'`,
    `  AND month = '${month}'`,
    `  AND day = '${day}'`,
    `  AND timestamp >= TIMESTAMP '${ps}'`,
    `  AND timestamp <  TIMESTAMP '${pe}'`,
    'GROUP BY event_type, source',
    'ORDER BY event_count DESC',
  ].join('');

  const executionId = await startAthenaQuery(query);
  const state = await pollQueryExecution(executionId, 240_000);

  if (state === QueryExecutionState.SUCCEEDED) {
    process.stdout.write(`Athena rollup for hour ${hourBucket} (queryId: ${executionId}) succeeded
`);

    await docClient.send(
      new UpdateCommand({
        TableName: MAIN_TABLE_NAME,
        Key: {
          PK: 'ANALYTICS#ATHENA_JOBS',
          SK: `HOURLY#${hourBucket}`,
        },
        UpdateExpression:
          'SET query_execution_id = :qid, #status = :status, completed_at = :now, entityType = :type',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':qid':    executionId,
          ':status': 'SUCCEEDED',
          ':now':    new Date().toISOString(),
          ':type':   'ATHENA_JOB',
        },
      })
    );
  } else {
    throw new Error(`Athena query ${executionId} ended with state: ${state}`);
  }
}

async function startAthenaQuery(query: string): Promise<string> {
  const response = await athenaClient.send(
    new StartQueryExecutionCommand({
      QueryString:           query,
      WorkGroup:             ATHENA_WORKGROUP,
      QueryExecutionContext: { Database: GLUE_DB },
    })
  );
  return response.QueryExecutionId!;
}

async function pollQueryExecution(
  executionId: string,
  timeoutMs:   number
): Promise<QueryExecutionState> {
  const start         = Date.now();
  const POLL_INTERVAL = 5_000;

  while (Date.now() - start < timeoutMs) {
    await sleep(POLL_INTERVAL);
    const response = await athenaClient.send(
      new GetQueryExecutionCommand({ QueryExecutionId: executionId })
    );
    const state = response.QueryExecution?.Status?.State;
    if (
      state === QueryExecutionState.SUCCEEDED ||
      state === QueryExecutionState.FAILED    ||
      state === QueryExecutionState.CANCELLED
    ) return state;
  }
  throw new Error(`Athena query ${executionId} timed out after ${timeoutMs}ms`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}