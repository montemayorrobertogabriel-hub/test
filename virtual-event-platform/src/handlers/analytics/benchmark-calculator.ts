// src/handlers/analytics/benchmark-calculator.ts
import { APIGatewayProxyEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  AthenaClient,
  StartQueryExecutionCommand,
  GetQueryExecutionCommand,
  GetQueryResultsCommand,
  QueryExecutionState,
} from '@aws-sdk/client-athena';
import { ulid } from 'ulid';
import { z } from 'zod';
import { ReportStatus, success, error } from '../../shared/utils/types';
const { getCorsHeaders } = require('../../shared/utils/types');

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const athenaClient = new AthenaClient({});

// ---------------------------------------------------------------------------
// Env vars
// ---------------------------------------------------------------------------
const MAIN_TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const ATHENA_WORKGROUP = process.env.ATHENA_WORKGROUP!;
const ENVIRONMENT = process.env.ENVIRONMENT!;
const GLUE_DB = `vem_${ENVIRONMENT}_analytics`;

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

/** All KPIs the benchmark calculator can produce. */
const BENCHMARK_METRICS = [
  'REGISTRATION_TO_ATTENDANCE_RATE',
  'SESSION_ATTENDANCE_RATE',
  'AVERAGE_SESSION_DWELL_TIME_MINUTES',
  'BOOTH_VISIT_RATE',
  'LEAD_CAPTURE_RATE',
  'ENGAGEMENT_SCORE',
  'NET_PROMOTER_SCORE',
  'CHAT_MESSAGES_PER_ATTENDEE',
  'POLL_PARTICIPATION_RATE',
  'QA_PARTICIPATION_RATE',
  'NETWORKING_CONNECTIONS_PER_ATTENDEE',
  'MEETING_CONVERSION_RATE',
  'REVENUE_PER_ATTENDEE',
  'REFUND_RATE',
] as const;

type BenchmarkMetric = (typeof BENCHMARK_METRICS)[number];

/** Percentile band used for industry benchmarks. */
interface BenchmarkBand {
  metric: BenchmarkMetric;
  /** Human-readable description */
  label: string;
  unit: 'PERCENTAGE' | 'MINUTES' | 'COUNT' | 'CURRENCY' | 'SCORE';
  /** Bottom of the "needs improvement" band */
  p25: number;
  /** Median */
  p50: number;
  /** Top of the "good" band */
  p75: number;
  /** Excellent performers */
  p90: number;
  /** Source / last updated */
  source: string;
  updatedAt: string;
}

/** Single metric result for one event */
interface MetricResult {
  metric: BenchmarkMetric;
  value: number | null;
  unit: BenchmarkBand['unit'];
  /** null when value is null */
  percentileBand: 'BELOW_P25' | 'P25_P50' | 'P50_P75' | 'P75_P90' | 'ABOVE_P90' | null;
  industryBenchmarks: Pick<BenchmarkBand, 'p25' | 'p50' | 'p75' | 'p90'> | null;
  /** Change vs the organiser's own previous event average (null if no history) */
  historicalDelta: number | null;
}

// ---------------------------------------------------------------------------
// Validation schemas
// ---------------------------------------------------------------------------

const CalculateBenchmarksSchema = z.object({
  eventId: z.string().min(1),
  periodStart: z.string().datetime(),
  periodEnd: z.string().datetime(),
  /** Restrict to a specific subset of metrics; all metrics computed when omitted. */
  metrics: z
    .array(z.enum(BENCHMARK_METRICS as unknown as [BenchmarkMetric, ...BenchmarkMetric[]]))
    .optional(),
  /** Include comparison against organiser's own historical average. Default: true. */
  includeHistoricalComparison: z.boolean().default(true),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getUserId(event: APIGatewayProxyEvent): string | undefined {
  const claims = event.requestContext.authorizer?.claims as
    | Record<string, string>
    | undefined;
  return claims?.['sub'] ?? claims?.['cognito:username'];
}

function buildResponse(
  statusCode: number,
  headers: Record<string, string>,
  body: unknown
) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

exports.handler = async (event: APIGatewayProxyEvent) => {
  const origin = event.headers?.origin || event.headers?.Origin;
  const corsHeaders = getCorsHeaders(origin);

  if (event.httpMethod === 'OPTIONS') {
    return buildResponse(200, corsHeaders, { message: 'CORS preflight successful.' });
  }

  try {
    const resourcePath =
      event.resource || event.path || event.requestContext?.resourcePath;
    const method = event.httpMethod;

    process.stdout.write(`Debug - Path: ${resourcePath ?? ''} Method: ${method}\n`);

    const userId = getUserId(event);
    if (!userId) {
      return buildResponse(401, corsHeaders, { error: 'Unauthorized' });
    }

    switch (true) {
      // POST — kick off a new benchmark calculation
      case method === 'POST' &&
        resourcePath === '/api/v1/analytics/benchmarks/calculate':
        return await calculateBenchmarks(userId, event.body ?? undefined);

      // GET — poll / retrieve a completed calculation
      case method === 'GET' &&
        (resourcePath === '/api/v1/analytics/benchmarks/{calculationId}' ||
          resourcePath?.match(/\/api\/v1\/analytics\/benchmarks\/[^/]+$/) != null): {
        const calculationId = event.pathParameters?.['calculationId'] ?? '';
        return await getCalculation(calculationId, userId);
      }

      // GET — list calculations for an event
      case method === 'GET' &&
        resourcePath === '/api/v1/analytics/events/{eventId}/benchmarks': {
        const eventId = event.pathParameters?.['eventId'] ?? '';
        return await listCalculations(eventId, userId);
      }

      // GET — return the seeded industry benchmark bands
      case method === 'GET' &&
        resourcePath === '/api/v1/analytics/benchmarks/industry-standards':
        return await getIndustryStandards();

      default:
        process.stdout.write(`No matching route found for: ${method} ${resourcePath ?? ''}\n`);
        return buildResponse(404, corsHeaders, {
          error: 'Endpoint not found',
          debug: { path: resourcePath, method },
        });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Benchmark calculator error: ${message}\n`);
    return buildResponse(500, corsHeaders, { error: 'Internal server error', message });
  }
};

// ---------------------------------------------------------------------------
// Route handlers
// ---------------------------------------------------------------------------

async function calculateBenchmarks(userId: string, body?: string) {
  let input: z.infer<typeof CalculateBenchmarksSchema>;
  try {
    input = CalculateBenchmarksSchema.parse(JSON.parse(body ?? '{}'));
  } catch (e) {
    return error('Invalid request body', 400, (e as z.ZodError).issues);
  }

  const calculationId = ulid();
  const now = new Date().toISOString();
  const metricsRequested = input.metrics ?? [...BENCHMARK_METRICS];

  await docClient.send(
    new PutCommand({
      TableName: MAIN_TABLE_NAME,
      Item: {
        PK: `BENCHMARK_CALC#${calculationId}`,
        SK: 'METADATA',
        GSI1PK: `USER#${userId}`,
        GSI1SK: `BENCHMARK_CALC#${now}`,
        GSI2PK: `EVENT#${input.eventId}`,
        GSI2SK: `BENCHMARK_CALC#${calculationId}`,
        entityType: 'BENCHMARK_CALC',
        calculationId,
        eventId: input.eventId,
        requestedBy: userId,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        metricsRequested,
        includeHistoricalComparison: input.includeHistoricalComparison,
        status: 'PENDING' as ReportStatus,
        requestedAt: now,
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    })
  );

  void processBenchmarkCalculation(calculationId, input, userId).catch((err: unknown) => {
    process.stderr.write(
      `Benchmark calculation ${calculationId} failed: ${String(err)}\n`
    );
    void updateCalculationStatus(calculationId, 'FAILED');
  });

  return success(
    {
      calculationId,
      status: 'PENDING',
      requestedAt: now,
      metricsRequested,
    },
    202
  );
}

async function getCalculation(calculationId: string, userId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `BENCHMARK_CALC#${calculationId}`, SK: 'METADATA' },
    })
  );
  if (!result.Item) return error('Calculation not found', 404);
  if (result.Item['requestedBy'] !== userId) return error('Forbidden', 403);
  return success(result.Item);
}

async function listCalculations(eventId: string, userId: string) {
  const result = await docClient.send(
    new QueryCommand({
      TableName: MAIN_TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `USER#${userId}`,
        ':sk': 'BENCHMARK_CALC#',
      },
      ScanIndexForward: false,
    })
  );

  const calculations = (result.Items ?? []).filter((r) => r['eventId'] === eventId);
  return success({ calculations, total: calculations.length });
}

async function getIndustryStandards() {
  // Fetch all seeded benchmark band records from DynamoDB
  const result = await docClient.send(
    new ScanCommand({
      TableName: MAIN_TABLE_NAME,
      FilterExpression: 'begins_with(PK, :prefix)',
      ExpressionAttributeValues: { ':prefix': 'BENCHMARK_BAND#' },
    })
  );

  const bands = (result.Items ?? []).map((item) => ({
    metric: item['metric'],
    label: item['label'],
    unit: item['unit'],
    p25: item['p25'],
    p50: item['p50'],
    p75: item['p75'],
    p90: item['p90'],
    source: item['source'],
    updatedAt: item['updatedAt'],
  }));

  return success({ bands, total: bands.length });
}

// ---------------------------------------------------------------------------
// Core calculation processing
// ---------------------------------------------------------------------------

async function processBenchmarkCalculation(
  calculationId: string,
  input: z.infer<typeof CalculateBenchmarksSchema>,
  userId: string
): Promise<void> {
  await updateCalculationStatus(calculationId, 'PROCESSING');

  const metricsRequested = (input.metrics ?? [...BENCHMARK_METRICS]) as BenchmarkMetric[];

  // 1. Fetch all industry benchmark bands in one query
  const bandsResult = await docClient.send(
    new ScanCommand({
      TableName: MAIN_TABLE_NAME,
      FilterExpression: 'begins_with(PK, :prefix)',
      ExpressionAttributeValues: { ':prefix': 'BENCHMARK_BAND#' },
    })
  );
  const bandMap = new Map<BenchmarkMetric, BenchmarkBand>();
  for (const item of bandsResult.Items ?? []) {
    bandMap.set(item['metric'] as BenchmarkMetric, item as unknown as BenchmarkBand);
  }

  // 2. Fetch historical average for this organiser (GSI2 on EVENT# keys)
  let historicalAverages: Map<BenchmarkMetric, number> | null = null;
  if (input.includeHistoricalComparison) {
    historicalAverages = await fetchHistoricalAverages(userId, input.eventId);
  }

  // 3. Run the Athena aggregation query
  const rawMetrics = await runMetricsQuery(
    input.eventId,
    input.periodStart,
    input.periodEnd
  );

  // 4. Compute each requested metric result
  const results: MetricResult[] = metricsRequested.map((metric) => {
    const value = rawMetrics.get(metric) ?? null;
    const band = bandMap.get(metric) ?? null;

    const percentileBand = computePercentileBand(value, band);
    const historicalDelta =
      historicalAverages && value !== null
        ? computeHistoricalDelta(metric, value, historicalAverages)
        : null;

    return {
      metric,
      value,
      unit: band?.unit ?? 'COUNT',
      percentileBand,
      industryBenchmarks: band
        ? { p25: band.p25, p50: band.p50, p75: band.p75, p90: band.p90 }
        : null,
      historicalDelta,
    };
  });

  // 5. Compute an overall composite score (0–100)
  const compositeScore = computeCompositeScore(results);

  // 6. Persist result
  await updateCalculationStatus(calculationId, 'COMPLETED', {
    results,
    compositeScore,
    summary: buildSummary(results),
    completedAt: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------
// Athena query — returns a single row of pre-computed KPIs
// ---------------------------------------------------------------------------

async function runMetricsQuery(
  eventId: string,
  periodStart: string,
  periodEnd: string
): Promise<Map<BenchmarkMetric, number>> {
  const ps = periodStart.replace('T', ' ').replace('Z', '');
  const pe = periodEnd.replace('T', ' ').replace('Z', '');
  const d = new Date(periodStart);
  const year = d.getUTCFullYear().toString();
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');

  /**
   * Single-pass aggregation query — computes all raw event counts needed to
   * derive every KPI in one Athena scan.  Downstream metric derivation happens
   * in-process to keep the SQL readable and maintainable.
   */
  const query = `
    SELECT
      -- Attendance
      COUNT(DISTINCT CASE WHEN event_type = 'TicketRegistered'   THEN user_id END) AS registrations,
      COUNT(DISTINCT CASE WHEN event_type = 'TicketCheckedIn'    THEN user_id END) AS checked_in,
      COUNT(DISTINCT CASE WHEN event_type = 'AttendeeJoinedSession' THEN user_id END) AS session_attendees,
      COUNT(DISTINCT CASE WHEN event_type IN ('TicketCheckedIn','AttendeeJoinedSession') THEN session_id END) AS unique_sessions_with_attendees,

      -- Dwell time (stored as seconds in detail JSON)
      AVG(CASE WHEN event_type = 'AttendeeLeftSession'
            THEN CAST(json_extract_scalar(detail, '$.dwellSeconds') AS double) / 60.0
          END) AS avg_session_dwell_minutes,

      -- Booth
      COUNT(DISTINCT CASE WHEN event_type = 'BoothVisitStarted' THEN user_id END) AS booth_visitors,
      COUNT(CASE WHEN event_type = 'LeadCaptured'              THEN 1 END) AS leads_captured,
      COUNT(CASE WHEN event_type = 'BoothVisitStarted'         THEN 1 END) AS total_booth_visits,

      -- Engagement
      COUNT(CASE WHEN event_type = 'ChatMessageSent'   THEN 1 END) AS chat_messages,
      COUNT(DISTINCT CASE WHEN event_type = 'PollVoted' THEN user_id END) AS poll_voters,
      COUNT(DISTINCT CASE WHEN event_type = 'QuestionSubmitted' THEN user_id END) AS qa_participants,

      -- Networking
      COUNT(CASE WHEN event_type = 'ConnectionAccepted'  THEN 1 END) AS connections,
      COUNT(CASE WHEN event_type = 'MeetingScheduled'    THEN 1 END) AS meetings_scheduled,
      COUNT(CASE WHEN event_type = 'ConnectionRequested' THEN 1 END) AS connection_requests,

      -- Revenue
      SUM(CASE WHEN event_type = 'OrderConfirmed'
            THEN CAST(json_extract_scalar(detail, '$.amount') AS double)
          END) AS total_revenue,
      COUNT(CASE WHEN event_type = 'RefundIssued'  THEN 1 END) AS refunds,
      COUNT(CASE WHEN event_type = 'OrderConfirmed' THEN 1 END) AS orders,

      -- NPS (detail.score expected to be 0–10)
      AVG(CASE WHEN event_type = 'NPSSurveySubmitted'
            THEN CAST(json_extract_scalar(detail, '$.score') AS double)
          END) AS avg_nps_score,
      COUNT(CASE WHEN event_type = 'NPSSurveySubmitted'
                  AND CAST(json_extract_scalar(detail, '$.score') AS integer) >= 9
                 THEN 1 END) AS nps_promoters,
      COUNT(CASE WHEN event_type = 'NPSSurveySubmitted'
                  AND CAST(json_extract_scalar(detail, '$.score') AS integer) <= 6
                 THEN 1 END) AS nps_detractors,
      COUNT(CASE WHEN event_type = 'NPSSurveySubmitted' THEN 1 END) AS nps_total

    FROM "${GLUE_DB}"."events"
    WHERE event_context_id = '${eventId}'
      AND year  = '${year}'
      AND month = '${month}'
      AND day   = '${day}'
      AND timestamp >= TIMESTAMP '${ps}'
      AND timestamp <  TIMESTAMP '${pe}'
  `;

  const execResponse = await athenaClient.send(
    new StartQueryExecutionCommand({
      QueryString: query,
      WorkGroup: ATHENA_WORKGROUP,
      QueryExecutionContext: { Database: GLUE_DB },
    })
  );
  const executionId = execResponse.QueryExecutionId!;

  const state = await pollQueryExecution(executionId, 540_000);
  if (state !== QueryExecutionState.SUCCEEDED) {
    throw new Error(`Athena metrics query ended with state: ${state}`);
  }

  const rows = await getAthenaResults(executionId);
  const raw = rows[0] ?? {};

  return deriveMetrics(raw);
}

/**
 * Derive all KPIs from the single aggregation row returned by Athena.
 * All division is safe-guarded against divide-by-zero with NULLIF-style checks.
 */
function deriveMetrics(raw: Record<string, unknown>): Map<BenchmarkMetric, number> {
  const n = (key: string): number => {
    // eslint-disable-next-line security/detect-object-injection
    const v = Object.prototype.hasOwnProperty.call(raw, key) ? raw[key] : undefined;
    return v !== null && v !== undefined && v !== '' ? Number(v) : 0;
  };

  const registrations = n('registrations');
  const checkedIn = n('checked_in');
  const sessionAttendees = n('session_attendees');
  const boothVisitors = n('booth_visitors');
  const totalBoothVisits = n('total_booth_visits');
  const leadsCaptured = n('leads_captured');
  const chatMessages = n('chat_messages');
  const pollVoters = n('poll_voters');
  const qaParticipants = n('qa_participants');
  const connections = n('connections');
  const meetingsScheduled = n('meetings_scheduled');
  const connectionRequests = n('connection_requests');
  const totalRevenue = n('total_revenue');
  const refunds = n('refunds');
  const orders = n('orders');
  const npsPromoters = n('nps_promoters');
  const npsDetractors = n('nps_detractors');
  const npsTotal = n('nps_total');

  const safe = (numerator: number, denominator: number): number =>
    denominator > 0 ? numerator / denominator : 0;

  // Composite engagement score: chat + poll + Q&A normalised per attendee, weighted
  const effectiveAttendees = checkedIn || sessionAttendees || registrations;
  const chatPerAttendee = safe(chatMessages, effectiveAttendees);
  const pollRate = safe(pollVoters, effectiveAttendees) * 100;
  const qaRate = safe(qaParticipants, effectiveAttendees) * 100;
  // Weighted composite (chat capped at 10 for normalisation)
  const engagementScore = Math.min(100, Math.round(
    Math.min(chatPerAttendee, 10) * 3 + pollRate * 0.35 + qaRate * 0.35
  ));

  const nps =
    npsTotal > 0
      ? Math.round((safe(npsPromoters, npsTotal) - safe(npsDetractors, npsTotal)) * 100)
      : 0;

  const map = new Map<BenchmarkMetric, number>();

  map.set('REGISTRATION_TO_ATTENDANCE_RATE', Math.round(safe(checkedIn, registrations) * 100 * 10) / 10);
  map.set('SESSION_ATTENDANCE_RATE', Math.round(safe(sessionAttendees, checkedIn) * 100 * 10) / 10);
  map.set('AVERAGE_SESSION_DWELL_TIME_MINUTES', Math.round((n('avg_session_dwell_minutes') || 0) * 10) / 10);
  map.set('BOOTH_VISIT_RATE', Math.round(safe(boothVisitors, checkedIn) * 100 * 10) / 10);
  map.set('LEAD_CAPTURE_RATE', Math.round(safe(leadsCaptured, totalBoothVisits) * 100 * 10) / 10);
  map.set('ENGAGEMENT_SCORE', engagementScore);
  map.set('NET_PROMOTER_SCORE', nps);
  map.set('CHAT_MESSAGES_PER_ATTENDEE', Math.round(chatPerAttendee * 10) / 10);
  map.set('POLL_PARTICIPATION_RATE', Math.round(pollRate * 10) / 10);
  map.set('QA_PARTICIPATION_RATE', Math.round(qaRate * 10) / 10);
  map.set('NETWORKING_CONNECTIONS_PER_ATTENDEE', Math.round(safe(connections, effectiveAttendees) * 100) / 100);
  map.set('MEETING_CONVERSION_RATE', Math.round(safe(meetingsScheduled, connectionRequests) * 100 * 10) / 10);
  map.set('REVENUE_PER_ATTENDEE', Math.round(safe(totalRevenue, effectiveAttendees) * 100) / 100);
  map.set('REFUND_RATE', Math.round(safe(refunds, orders) * 100 * 10) / 10);

  return map;
}

// ---------------------------------------------------------------------------
// Historical comparison
// ---------------------------------------------------------------------------

/**
 * Compute per-metric averages across the organiser's previous completed
 * benchmark calculations for OTHER events (excludes the current eventId).
 */
async function fetchHistoricalAverages(
  userId: string,
  currentEventId: string
): Promise<Map<BenchmarkMetric, number>> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: MAIN_TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
      FilterExpression: '#status = :completed AND eventId <> :currentEvent',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':pk': `USER#${userId}`,
        ':sk': 'BENCHMARK_CALC#',
        ':completed': 'COMPLETED',
        ':currentEvent': currentEventId,
      },
      ScanIndexForward: false,
      Limit: 10, // Use last 10 completed calculations for the rolling average
    })
  );

  const sums = new Map<BenchmarkMetric, number>();
  const counts = new Map<BenchmarkMetric, number>();

  for (const item of result.Items ?? []) {
    const results = (item['results'] ?? []) as MetricResult[];
    for (const r of results) {
      if (r.value !== null) {
        sums.set(r.metric, (sums.get(r.metric) ?? 0) + r.value);
        counts.set(r.metric, (counts.get(r.metric) ?? 0) + 1);
      }
    }
  }

  const averages = new Map<BenchmarkMetric, number>();
  for (const [metric, total] of sums) {
    const count = counts.get(metric) ?? 1;
    averages.set(metric, Math.round((total / count) * 100) / 100);
  }
  return averages;
}

function computeHistoricalDelta(
  metric: BenchmarkMetric,
  value: number,
  historicalAverages: Map<BenchmarkMetric, number>
): number | null {
  const avg = historicalAverages.get(metric);
  if (avg === undefined) return null;
  return Math.round((value - avg) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Percentile banding
// ---------------------------------------------------------------------------

function computePercentileBand(
  value: number | null,
  band: BenchmarkBand | null
): MetricResult['percentileBand'] {
  if (value === null || band === null) return null;
  if (value >= band.p90) return 'ABOVE_P90';
  if (value >= band.p75) return 'P75_P90';
  if (value >= band.p50) return 'P50_P75';
  if (value >= band.p25) return 'P25_P50';
  return 'BELOW_P25';
}

// ---------------------------------------------------------------------------
// Composite score & summary
// ---------------------------------------------------------------------------

/**
 * Weighted composite score (0–100) across all metrics that have a percentile band.
 * Higher weights for metrics that most directly reflect attendee experience.
 */
const METRIC_WEIGHTS: Partial<Record<BenchmarkMetric, number>> = {
  REGISTRATION_TO_ATTENDANCE_RATE: 2,
  SESSION_ATTENDANCE_RATE: 2,
  ENGAGEMENT_SCORE: 3,
  NET_PROMOTER_SCORE: 3,
  LEAD_CAPTURE_RATE: 2,
  BOOTH_VISIT_RATE: 1,
  POLL_PARTICIPATION_RATE: 1,
  QA_PARTICIPATION_RATE: 1,
  NETWORKING_CONNECTIONS_PER_ATTENDEE: 1,
  AVERAGE_SESSION_DWELL_TIME_MINUTES: 2,
};

const PERCENTILE_SCORES: Record<NonNullable<MetricResult['percentileBand']>, number> = {
  BELOW_P25: 10,
  P25_P50: 35,
  P50_P75: 60,
  P75_P90: 82,
  ABOVE_P90: 95,
};

function computeCompositeScore(results: MetricResult[]): number {
  let weightedSum = 0;
  let totalWeight = 0;

  for (const r of results) {
    if (r.percentileBand === null) continue;
    const weight = METRIC_WEIGHTS[r.metric] ?? 1;
    weightedSum += PERCENTILE_SCORES[r.percentileBand] * weight;
    totalWeight += weight;
  }

  return totalWeight > 0 ? Math.round(weightedSum / totalWeight) : 0;
}

interface BenchmarkSummary {
  totalMetrics: number;
  metricsAboveMedian: number;
  metricsNeedingImprovement: number;
  topStrengths: BenchmarkMetric[];
  areasForImprovement: BenchmarkMetric[];
}

function buildSummary(results: MetricResult[]): BenchmarkSummary {
  const aboveMedian = results.filter(
    (r) => r.percentileBand === 'P50_P75' || r.percentileBand === 'P75_P90' || r.percentileBand === 'ABOVE_P90'
  );
  const needsImprovement = results.filter(
    (r) => r.percentileBand === 'BELOW_P25' || r.percentileBand === 'P25_P50'
  );

  const topStrengths = results
    .filter((r) => r.percentileBand === 'ABOVE_P90' || r.percentileBand === 'P75_P90')
    .map((r) => r.metric)
    .slice(0, 3);

  const areasForImprovement = results
    .filter((r) => r.percentileBand === 'BELOW_P25')
    .map((r) => r.metric)
    .slice(0, 3);

  return {
    totalMetrics: results.length,
    metricsAboveMedian: aboveMedian.length,
    metricsNeedingImprovement: needsImprovement.length,
    topStrengths,
    areasForImprovement,
  };
}

// ---------------------------------------------------------------------------
// DynamoDB helpers
// ---------------------------------------------------------------------------

async function updateCalculationStatus(
  calculationId: string,
  status: ReportStatus,
  data?: Record<string, unknown>
): Promise<void> {
  const additionalFields = data
    ? Object.entries(data)
        .map(([k]) => `, ${k} = :${k}`)
        .join('')
    : '';

  const additionalValues = data
    ? Object.fromEntries(Object.entries(data).map(([k, v]) => [`:${k}`, v]))
    : {};

  await docClient.send(
    new UpdateCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `BENCHMARK_CALC#${calculationId}`, SK: 'METADATA' },
      ConditionExpression: 'attribute_exists(PK)',
      UpdateExpression:
        `SET #status = :status, updatedAt = :now${additionalFields}` +
        (status === 'COMPLETED' ? ', completedAt = :now' : ''),
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':status': status,
        ':now': new Date().toISOString(),
        ...additionalValues,
      },
    })
  );
}

// ---------------------------------------------------------------------------
// Athena polling / result helpers
// ---------------------------------------------------------------------------

async function getAthenaResults(
  executionId: string
): Promise<Record<string, unknown>[]> {
  const result = await athenaClient.send(
    new GetQueryResultsCommand({ QueryExecutionId: executionId })
  );
  const rows = result.ResultSet?.Rows ?? [];
  const headerRow = rows[0];
  if (!headerRow) return [];
  const headers = (headerRow.Data ?? []).map((c) => c.VarCharValue ?? '');
  return rows.slice(1).map((row) => {
    const record: Record<string, unknown> = {};
    row.Data?.forEach((cell, i) => {
      const key = headers.at(i);
       
      if (key) Object.assign(record, { [key]: cell.VarCharValue ?? '' });
    });
    return record;
  });
}

async function pollQueryExecution(
  executionId: string,
  timeoutMs: number
): Promise<QueryExecutionState> {
  const start = Date.now();
  const POLL_INTERVAL = 5_000;

  while (Date.now() - start < timeoutMs) {
    await sleep(POLL_INTERVAL);
    const response = await athenaClient.send(
      new GetQueryExecutionCommand({ QueryExecutionId: executionId })
    );
    const state = response.QueryExecution?.Status?.State;
    if (
      state === QueryExecutionState.SUCCEEDED ||
      state === QueryExecutionState.FAILED ||
      state === QueryExecutionState.CANCELLED
    )
      return state;
  }
  throw new Error(`Athena query ${executionId} timed out after ${timeoutMs}ms`);
}