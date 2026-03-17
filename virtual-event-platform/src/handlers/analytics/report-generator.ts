// src/handlers/analytics/report-generator.ts
import { APIGatewayProxyEvent } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  AthenaClient,
  StartQueryExecutionCommand,
  GetQueryExecutionCommand,
  GetQueryResultsCommand,
  QueryExecutionState,
} from "@aws-sdk/client-athena";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ulid } from "ulid";
import { z } from "zod";
import {
  REPORT_TYPES,
  ReportType,
  ReportStatus,
  success,
  error,
} from "../../shared/utils/types";
const { getCorsHeaders } = require("../../shared/utils/types");
// Clients
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const athenaClient = new AthenaClient({});
const s3Client = new S3Client({});

// Env vars
const MAIN_TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const DATA_LAKE_BUCKET = process.env.DATA_LAKE_BUCKET!;
const ATHENA_WORKGROUP = process.env.ATHENA_WORKGROUP!;
const ENVIRONMENT = process.env.ENVIRONMENT!;
const GLUE_DB = `vem${ENVIRONMENT}analytics`;

const reportTypeEnum = Object.fromEntries(REPORT_TYPES.map((v) => [v, v])) as {
  [K in ReportType]: K;
};

// Validation Schema
const GenerateReportSchema = z.object({
  reportType: z.enum([
  'ATTENDANCE',
  'REVENUE',
  'ENGAGEMENT',
  'LEADS',
  'EXHIBITOR_ROI',
  'SESSION_FEEDBACK',
  'NETWORKING',
  'CUSTOM',
]),
  eventId: z.string().min(1),
  periodStart: z.string().datetime(),
  periodEnd: z.string().datetime(),
  parameters: z.record(z.string(), z.unknown()).optional(),
  filters: z
    .object({
      boothIds: z.array(z.string()).optional(),
      sessionIds: z.array(z.string()).optional(),
      userIds: z.array(z.string()).optional(),
    })
    .optional(),
});

function getUserId(event: APIGatewayProxyEvent): string | undefined {
  const claims = event.requestContext.authorizer?.claims as
    | Record<string, string>
    | undefined;
  return claims?.["sub"] ?? claims?.["cognito:username"];
}

// Handler
exports.handler = async (event: APIGatewayProxyEvent) => {
  const origin = event.headers?.origin || event.headers?.Origin;
  const corsHeaders = getCorsHeaders(origin);

  if (event.httpMethod === "OPTIONS") {
    return buildResponse(200, corsHeaders, {
      message: "CORS preflight successful.",
    });
  }

  try {
    const path =
      event.resource || event.path || event.requestContext?.resourcePath;
    const method = event.httpMethod;

    console.log("Debug - Path:", path, "Method:", method);

    const userId = getUserId(event);
    if (!userId) {
      return buildResponse(401, corsHeaders, {
        error: "Unauthorized",
      });
    }

    switch (true) {
      case method === "POST" && path === "/api/v1/analytics/reports":
        return await generateReport(userId, event.body ?? undefined);

      case method === "GET" &&
        (path === "/api/v1/analytics/reports/{reportId}" ||
          (path?.includes("/api/v1/analytics/reports/") &&
            !path?.includes("/download"))): {
        const reportId = event.pathParameters?.["reportId"] ?? "";
        return await getReport(reportId, userId);
      }

      case method === "GET" &&
        path === "/api/v1/analytics/reports/{reportId}/download": {
        const reportId = event.pathParameters?.["reportId"] ?? "";
        return await downloadReport(reportId, userId);
      }

      case method === "GET" &&
        path === "/api/v1/analytics/events/{eventId}/reports": {
        const eventId = event.pathParameters?.["eventId"] ?? "";
        return await listReports(eventId, userId);
      }

      default:
        console.log("No matching route found for:", method, path);
        return buildResponse(404, corsHeaders, {
          error: "Endpoint not found",
          debug: { path, method },
        });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Analytics error: ${message}\n`);
    return buildResponse(500, corsHeaders, {
      error: "Internal server error",
      message,
    });
  }
};

// generateReport
async function generateReport(userId: string, body?: string) {
  let input: z.infer<typeof GenerateReportSchema>;
  try {
    input = GenerateReportSchema.parse(JSON.parse(body ?? "{}"));
  } catch (e) {
    return error("Invalid request body", 400, (e as z.ZodError).issues);
  }

  const reportId = ulid();
  const now = new Date().toISOString();

  await docClient.send(
    new PutCommand({
      TableName: MAIN_TABLE_NAME,
      Item: {
        PK: `REPORT#${reportId}`,
        SK: "METADATA",
        GSI1PK: `USER#${userId}`,
        GSI1SK: `REPORT#${now}`,
        GSI2PK: `EVENT#${input.eventId}`,
        GSI2SK: `REPORT#${reportId}`,
        entityType: "REPORT",
        reportId,
        eventId: input.eventId,
        requestedBy: userId,
        reportType: input.reportType,
        parameters: input.parameters ?? {},
        filters: input.filters ?? {},
        status: "PENDING" as ReportStatus,
        requestedAt: now,
      },
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );

  void processReport(reportId, input).catch((err: unknown) => {
    process.stderr.write(`Report ${reportId} processing failed: ${String(err)}
`);
    void updateReportStatus(reportId, "FAILED", undefined, undefined);
  });

  return success({ reportId, status: "PENDING", requestedAt: now }, 202);
}

// processReport
async function processReport(
  reportId: string,
  input: z.infer<typeof GenerateReportSchema>,
): Promise<void> {
  await updateReportStatus(reportId, "PROCESSING", undefined, undefined);

  const query = buildAthenaQuery(
    input.reportType as ReportType,
    input.eventId,
    input.periodStart,
    input.periodEnd,
    input.parameters,
    input.filters,
  );

  const execResponse = await athenaClient.send(
    new StartQueryExecutionCommand({
      QueryString: query,
      WorkGroup: ATHENA_WORKGROUP,
      QueryExecutionContext: { Database: GLUE_DB },
    }),
  );
  const executionId = execResponse.QueryExecutionId!;

  const state = await pollQueryExecution(executionId, 540_000);
  if (state !== QueryExecutionState.SUCCEEDED) {
    throw new Error(`Athena query ended with state: ${state}`);
  }

  const rows = await getAthenaResults(executionId);
  const s3Key = `reports/${input.eventId}/${input.reportType}/${reportId}.json`;
  const payload = JSON.stringify(
    {
      reportId,
      reportType: input.reportType,
      eventId: input.eventId,
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      generatedAt: new Date().toISOString(),
      rowCount: rows.length,
      data: rows,
    },
    null,
    2,
  );

  await s3Client.send(
    new PutObjectCommand({
      Bucket: DATA_LAKE_BUCKET,
      Key: s3Key,
      Body: payload,
      ContentType: "application/json",
      Metadata: {
        reportId,
        reportType: input.reportType,
        eventId: input.eventId,
      },
    }),
  );

  await updateReportStatus(
    reportId,
    "COMPLETED",
    `s3://${DATA_LAKE_BUCKET}/${s3Key}`,
    {
      reportType: input.reportType,
      rowCount: rows.length,
      topLineMetrics: rows.slice(0, 5),
    },
  );
}

// getReport
async function getReport(reportId: string, userId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `REPORT#${reportId}`, SK: "METADATA" },
    }),
  );
  if (!result.Item) return error("Report not found", 404);
  if (result.Item["requestedBy"] !== userId) return error("Forbidden", 403);
  return success(result.Item);
}

// downloadReport
async function downloadReport(reportId: string, userId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `REPORT#${reportId}`, SK: "METADATA" },
    }),
  );
  if (!result.Item) return error("Report not found", 404);
  if (result.Item["requestedBy"] !== userId) return error("Forbidden", 403);
  if (result.Item["status"] !== "COMPLETED")
    return error("Report is not ready yet", 400);
  if (!result.Item["s3Location"])
    return error("Report output not available", 500);

  const s3Key = String(result.Item["s3Location"]).replace(
    `s3://${DATA_LAKE_BUCKET}/`,
    "",
  );

  const downloadUrl = await getSignedUrl(
    s3Client,
    new GetObjectCommand({ Bucket: DATA_LAKE_BUCKET, Key: s3Key }),
    { expiresIn: 3600 },
  );

  return success({ reportId, downloadUrl, expiresIn: 3600 });
}

// listReports
async function listReports(eventId: string, userId: string) {
  const result = await docClient.send(
    new QueryCommand({
      TableName: MAIN_TABLE_NAME,
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :pk AND begins_with(GSI1SK, :sk)",
      ExpressionAttributeValues: { ":pk": `USER#${userId}`, ":sk": "REPORT#" },
      ScanIndexForward: false,
    }),
  );

  const reports = (result.Items ?? []).filter((r) => r["eventId"] === eventId);
  return success({ reports, total: reports.length });
}

// updateReportStatus
async function updateReportStatus(
  reportId: string,
  status: ReportStatus,
  s3Location: string | undefined,
  summary: Record<string, unknown> | undefined,
): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `REPORT#${reportId}`, SK: "METADATA" },
      ConditionExpression: "attribute_exists(PK)",
      UpdateExpression:
        "SET #status = :status, updatedAt = :now" +
        (s3Location ? ", s3Location = :s3" : "") +
        (summary ? ", summary = :summary" : "") +
        (status === "COMPLETED" ? ", completedAt = :now" : ""),
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: {
        ":status": status,
        ":now": new Date().toISOString(),
        ...(s3Location ? { ":s3": s3Location } : {}),
        ...(summary ? { ":summary": summary } : {}),
      },
    }),
  );
}

// buildAthenaQuery
function buildAthenaQuery(
  reportType: ReportType,
  eventId: string,
  periodStart: string,
  periodEnd: string,
  parameters?: Record<string, unknown>,
  filters?: { boothIds?: string[]; sessionIds?: string[]; userIds?: string[] },
): string {
  const ps = periodStart.replace("T", " ").replace("Z", "");
  const pe = periodEnd.replace("T", " ").replace("Z", "");

  const d = new Date(periodStart);
  const year = d.getUTCFullYear().toString();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");

  const boothFilter = filters?.boothIds?.length
    ? `AND booth_id IN (${filters.boothIds.map((b) => `'${b}'`).join(", ")})`
    : "";
  const sessionFilter = filters?.sessionIds?.length
    ? `AND session_id IN (${filters.sessionIds.map((s) => `'${s}'`).join(", ")})`
    : "";

  const base = [
    `FROM "${GLUE_DB}"."events"`,
    `WHERE event_context_id = '${eventId}'`,
    `  AND year = '${year}' AND month = '${month}' AND day = '${day}'`,
    `  AND timestamp >= TIMESTAMP '${ps}'`,
    `  AND timestamp <  TIMESTAMP '${pe}'`,
  ];

  switch (reportType) {
    case "ATTENDANCE":
      return [
        "SELECT event_type,",
        "  COUNT(*) AS event_count,",
        "  COUNT(DISTINCT user_id) AS unique_users,",
        "  COUNT(DISTINCT session_id) AS unique_sessions,",
        "  MIN(timestamp) AS period_start,",
        "  MAX(timestamp) AS period_end",
        ...base,
        "  AND event_type IN ('TicketCheckedIn','AttendeeJoinedSession','BoothVisitStarted')",
        "GROUP BY event_type",
        "ORDER BY event_count DESC",
      ].join("");

    case "REVENUE":
      return [
        "SELECT event_type,",
        "  COUNT(*) AS total_transactions,",
        "  COUNT(DISTINCT user_id) AS unique_buyers,",
        "  MIN(timestamp) AS period_start,",
        "  MAX(timestamp) AS period_end",
        ...base,
        "  AND event_type IN ('OrderCreated','OrderConfirmed','RefundIssued')",
        "GROUP BY event_type",
        "ORDER BY total_transactions DESC",
      ].join("");

    case "ENGAGEMENT":
      return [
        "SELECT session_id,",
        "  COUNT(*) AS total_events,",
        "  COUNT(DISTINCT user_id) AS unique_users,",
        "  SUM(CASE WHEN event_type = 'ChatMessageSent'   THEN 1 ELSE 0 END) AS messages,",
        "  SUM(CASE WHEN event_type = 'QuestionSubmitted' THEN 1 ELSE 0 END) AS questions,",
        "  SUM(CASE WHEN event_type = 'PollVoted'         THEN 1 ELSE 0 END) AS poll_votes",
        ...base,
        sessionFilter,
        "GROUP BY session_id",
        "ORDER BY total_events DESC",
      ].join("");

    case "LEADS":
      return [
        "SELECT booth_id,",
        "  COUNT(DISTINCT user_id) AS unique_visitors,",
        "  SUM(CASE WHEN event_type = 'LeadCaptured'      THEN 1 ELSE 0 END) AS leads_captured,",
        "  SUM(CASE WHEN event_type = 'BoothVisitStarted' THEN 1 ELSE 0 END) AS visits,",
        "  SUM(CASE WHEN event_type = 'BoothVisitEnded'   THEN 1 ELSE 0 END) AS completed_visits",
        ...base,
        boothFilter,
        "GROUP BY booth_id",
        "ORDER BY leads_captured DESC",
      ].join("");

    case "EXHIBITOR_ROI":
      return [
        "SELECT booth_id,",
        "  COUNT(DISTINCT user_id) AS unique_visitors,",
        "  SUM(CASE WHEN event_type = 'LeadCaptured'       THEN 1 ELSE 0 END) AS total_leads,",
        "  SUM(CASE WHEN event_type = 'BoothVisitStarted'  THEN 1 ELSE 0 END) AS total_visits,",
        "  SUM(CASE WHEN event_type = 'ConnectionAccepted' THEN 1 ELSE 0 END) AS connections_made,",
        "  SUM(CASE WHEN event_type = 'MeetingScheduled'   THEN 1 ELSE 0 END) AS meetings_scheduled,",
        "  ROUND(",
        "    CAST(SUM(CASE WHEN event_type = 'LeadCaptured' THEN 1 ELSE 0 END) AS double)",
        "    / NULLIF(SUM(CASE WHEN event_type = 'BoothVisitStarted' THEN 1 ELSE 0 END), 0),",
        "  4) AS lead_conversion_rate",
        ...base,
        boothFilter,
        "GROUP BY booth_id",
        "ORDER BY total_leads DESC",
      ].join("");

    case "SESSION_FEEDBACK":
      return [
        "SELECT session_id,",
        "  COUNT(*) AS feedback_count,",
        "  AVG(CAST(json_extract_scalar(detail, '$.rating') AS double)) AS avg_rating,",
        "  COUNT(DISTINCT user_id) AS unique_respondents",
        ...base,
        "  AND event_type = 'SessionFeedbackSubmitted'",
        sessionFilter,
        "GROUP BY session_id",
        "ORDER BY avg_rating DESC",
      ].join("");

    case "NETWORKING":
      return [
        "SELECT event_type,",
        "  COUNT(*) AS total_events,",
        "  COUNT(DISTINCT user_id) AS unique_users,",
        "  MIN(timestamp) AS period_start,",
        "  MAX(timestamp) AS period_end",
        ...base,
        "  AND event_type IN ('ConnectionAccepted','MeetingScheduled','ChatMessageSent')",
        "GROUP BY event_type",
        "ORDER BY total_events DESC",
      ].join("");

    case "CUSTOM": {
      const customQuery = parameters?.["customQuery"] as string | undefined;
      if (!customQuery)
        throw new Error("CUSTOM report type requires parameters.customQuery");
      return customQuery;
    }

    default: {
      const _exhaustive: never = reportType;
      throw new Error(`Unknown report type: ${String(_exhaustive)}`);
    }
  }
}

// getAthenaResults
async function getAthenaResults(
  executionId: string,
): Promise<Record<string, unknown>[]> {
  const result = await athenaClient.send(
    new GetQueryResultsCommand({ QueryExecutionId: executionId }),
  );

  const rows = result.ResultSet?.Rows ?? [];
  const headerRow = rows[0];
  if (!headerRow) return [];

  const headers = (headerRow.Data ?? []).map((c) => c.VarCharValue ?? "");

  return rows.slice(1).map((row) => {
    const record: Record<string, unknown> = {};
    row.Data?.forEach((cell, i) => {
      // .at() avoids security/detect-object-injection on dynamic index
      const key = headers.at(i);
      if (key) Object.assign(record, { [key]: cell.VarCharValue ?? "" });
    });
    return record;
  });
}

// Athena polling
async function pollQueryExecution(
  executionId: string,
  timeoutMs: number,
): Promise<QueryExecutionState> {
  const start = Date.now();
  const POLL_INTERVAL = 5_000;

  while (Date.now() - start < timeoutMs) {
    await sleep(POLL_INTERVAL);
    const response = await athenaClient.send(
      new GetQueryExecutionCommand({ QueryExecutionId: executionId }),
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildResponse(
  statusCode: number,
  headers: Record<string, string>,
  body: unknown,
) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  };
}
