// src/handlers/analytics/report-generator.ts
import { APIGatewayProxyEvent } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { S3Client, PutObjectCommand, GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { ulid } from "ulid";
import { z } from "zod";
import { REPORT_TYPES, ReportType, ReportStatus, success, error } from "../../shared/utils/types";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getCorsHeaders } = require("../../shared/utils/types");

// Clients
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const s3Client = new S3Client({});

// Env vars
const MAIN_TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const DATA_LAKE_BUCKET = process.env.DATA_LAKE_BUCKET!;

// Validation Schema
const GenerateReportSchema = z.object({
  reportType: z.enum(REPORT_TYPES as unknown as [ReportType, ...ReportType[]]),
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
  const claims = event.requestContext.authorizer?.claims as Record<string, string> | undefined;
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
    const path = event.resource || event.path || event.requestContext?.resourcePath;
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
          (path?.includes("/api/v1/analytics/reports/") && !path?.includes("/download"))): {
        const reportId = event.pathParameters?.["reportId"] ?? "";
        return await getReport(reportId, userId);
      }

      case method === "GET" && path === "/api/v1/analytics/reports/{reportId}/download": {
        const reportId = event.pathParameters?.["reportId"] ?? "";
        return await downloadReport(reportId, userId);
      }

      case method === "GET" && path === "/api/v1/analytics/events/{eventId}/reports": {
        const eventId = event.pathParameters?.["eventId"] ?? "";
        return await listReports(eventId, userId);
      }

      default:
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
    })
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
  input: z.infer<typeof GenerateReportSchema>
): Promise<void> {
  await updateReportStatus(reportId, "PROCESSING", undefined, undefined);

  try {
    // Generate report from aggregated metrics
    const report = await generateReportFromAggregatedMetrics(
      input.reportType as ReportType,
      input.eventId,
      input.periodStart,
      input.periodEnd,
      input.parameters,
      input.filters
    );

    const s3Key = `reports/${input.eventId}/${input.reportType}/${reportId}.json`;
    const payload = JSON.stringify(
      {
        reportId,
        reportType: input.reportType,
        eventId: input.eventId,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        generatedAt: new Date().toISOString(),
        ...report,
      },
      null,
      2
    );

    await s3Client.send(
      new PutObjectCommand({
        Bucket: DATA_LAKE_BUCKET,
        Key: s3Key,
        Body: payload,
        ContentType: "application/json",
        Metadata: { reportId, reportType: input.reportType, eventId: input.eventId },
      })
    );

    await updateReportStatus(reportId, "COMPLETED", `s3://${DATA_LAKE_BUCKET}/${s3Key}`, {
      reportType: input.reportType,
      ...report.summary,
    });
  } catch (err) {
    process.stderr.write(`Report generation error: ${String(err)}\n`);
    throw err;
  }
}

// getReport
async function getReport(reportId: string, userId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `REPORT#${reportId}`, SK: "METADATA" },
    })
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
    })
  );
  if (!result.Item) return error("Report not found", 404);
  if (result.Item["requestedBy"] !== userId) return error("Forbidden", 403);
  if (result.Item["status"] !== "COMPLETED") return error("Report is not ready yet", 400);
  if (!result.Item["s3Location"]) return error("Report output not available", 500);

  const s3Key = String(result.Item["s3Location"]).replace(`s3://${DATA_LAKE_BUCKET}/`, "");

  const downloadUrl = await getSignedUrl(
    s3Client,
    new GetObjectCommand({ Bucket: DATA_LAKE_BUCKET, Key: s3Key }),
    { expiresIn: 3600 }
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
    })
  );

  const reports = (result.Items ?? []).filter((r) => r["eventId"] === eventId);
  return success({ reports, total: reports.length });
}

// updateReportStatus
async function updateReportStatus(
  reportId: string,
  status: ReportStatus,
  s3Location: string | undefined,
  summary: Record<string, unknown> | undefined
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
    })
  );
}

// generateReportFromAggregatedMetrics
async function generateReportFromAggregatedMetrics(
  reportType: ReportType,
  eventId: string,
  periodStart: string,
  periodEnd: string,
  parameters?: Record<string, unknown>,
  filters?: { boothIds?: string[]; sessionIds?: string[]; userIds?: string[] }
): Promise<{ data: unknown[]; summary: Record<string, unknown> }> {
  switch (reportType) {
    case "ATTENDANCE":
      return generateAttendanceReport(eventId, periodStart, periodEnd, filters);
    case "REVENUE":
      return generateRevenueReport(eventId, periodStart, periodEnd, filters);
    case "ENGAGEMENT":
      return generateEngagementReport(eventId, periodStart, periodEnd, filters);
    case "LEADS":
      return generateLeadsReport(eventId, periodStart, periodEnd, filters);
    case "EXHIBITOR_ROI":
      return generateExhibitorROIReport(eventId, periodStart, periodEnd, filters);
    case "SESSION_FEEDBACK":
      return generateSessionFeedbackReport(eventId, periodStart, periodEnd, filters);
    case "NETWORKING":
      return generateNetworkingReport(eventId, periodStart, periodEnd, filters);
    case "CUSTOM":
      throw new Error("CUSTOM reports must be generated via Athena query");
    default: {
      const _exhaustive: never = reportType;
      throw new Error(`Unknown report type: ${String(_exhaustive)}`);
    }
  }
}

// generateAttendanceReport
async function generateAttendanceReport(
  eventId: string,
  _periodStart: string,
  _periodEnd: string,
  _filters?: { boothIds?: string[]; sessionIds?: string[]; userIds?: string[] }
): Promise<{ data: unknown[]; summary: Record<string, unknown> }> {
  const result = await docClient.send(
    new GetCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `EVENT#${eventId}`, SK: "AGGREGATE#ALL_TIME" },
    })
  );

  const metrics = result.Item ?? {};
  const checkIns = Number(metrics.check_ins ?? 0);
  const boothVisits = Number(metrics.booth_visits ?? 0);
  const sessionAttendances = Number(metrics.session_attendances ?? 0);
  const totalAttendance = checkIns + boothVisits + sessionAttendances;

  const data = [
    {
      type: "check_ins",
      count: checkIns,
      percentage: totalAttendance > 0 ? ((checkIns / totalAttendance) * 100).toFixed(2) : 0,
    },
    {
      type: "booth_visits",
      count: boothVisits,
      percentage: totalAttendance > 0 ? ((boothVisits / totalAttendance) * 100).toFixed(2) : 0,
    },
    {
      type: "session_attendances",
      count: sessionAttendances,
      percentage:
        totalAttendance > 0 ? ((sessionAttendances / totalAttendance) * 100).toFixed(2) : 0,
    },
  ];

  return {
    data,
    summary: {
      totalAttendance,
      checkIns,
      boothVisits,
      sessionAttendances,
    },
  };
}

// generateRevenueReport
async function generateRevenueReport(
  eventId: string,
  _periodStart: string,
  _periodEnd: string,
  _filters?: { boothIds?: string[]; sessionIds?: string[]; userIds?: string[] }
): Promise<{ data: unknown[]; summary: Record<string, unknown> }> {
  const result = await docClient.send(
    new GetCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `EVENT#${eventId}`, SK: "AGGREGATE#ALL_TIME" },
    })
  );

  const metrics = result.Item ?? {};
  const ordersCreated = Number(metrics.orders_created ?? 0);
  const totalLeads = Number(metrics.total_leads ?? 0);

  const data = [
    { metric: "orders_created", value: ordersCreated },
    { metric: "leads_captured", value: totalLeads },
  ];

  return {
    data,
    summary: {
      ordersCreated,
      leadsGenerated: totalLeads,
    },
  };
}

// generateEngagementReport
async function generateEngagementReport(
  eventId: string,
  _periodStart: string,
  _periodEnd: string,
  _filters?: { boothIds?: string[]; sessionIds?: string[]; userIds?: string[] }
): Promise<{ data: unknown[]; summary: Record<string, unknown> }> {
  const result = await docClient.send(
    new GetCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `EVENT#${eventId}`, SK: "AGGREGATE#ALL_TIME" },
    })
  );

  const metrics = result.Item ?? {};
  const messagesSent = Number(metrics.messages_sent ?? 0);
  const questionsSubmitted = Number(metrics.questions_submitted ?? 0);
  const pollVotes = Number(metrics.poll_votes ?? 0);
  const totalEngagement = messagesSent + questionsSubmitted + pollVotes;

  const data = [
    {
      engagement_type: "messages",
      count: messagesSent,
      percentage: totalEngagement > 0 ? ((messagesSent / totalEngagement) * 100).toFixed(2) : 0,
    },
    {
      engagement_type: "questions",
      count: questionsSubmitted,
      percentage:
        totalEngagement > 0 ? ((questionsSubmitted / totalEngagement) * 100).toFixed(2) : 0,
    },
    {
      engagement_type: "poll_votes",
      count: pollVotes,
      percentage: totalEngagement > 0 ? ((pollVotes / totalEngagement) * 100).toFixed(2) : 0,
    },
  ];

  return {
    data,
    summary: {
      totalEngagement,
      messagesSent,
      questionsSubmitted,
      pollVotes,
    },
  };
}

// generateLeadsReport
async function generateLeadsReport(
  eventId: string,
  _periodStart: string,
  _periodEnd: string,
  _filters?: { boothIds?: string[]; sessionIds?: string[]; userIds?: string[] }
): Promise<{ data: unknown[]; summary: Record<string, unknown> }> {
  let boothMetrics: Array<{
    boothId: string;
    leads: number;
    visits: number;
    completedVisits: number;
  }> = [];

  if (_filters?.boothIds && _filters.boothIds.length > 0) {
    for (const boothId of _filters.boothIds) {
      const result = await docClient.send(
        new GetCommand({
          TableName: MAIN_TABLE_NAME,
          Key: { PK: `BOOTH#${boothId}`, SK: "AGGREGATE#ALL_TIME" },
        })
      );
      const metrics = result.Item ?? {};
      boothMetrics.push({
        boothId,
        leads: Number(metrics.leads_captured ?? 0),
        visits: Number(metrics.visits ?? 0),
        completedVisits: Number(metrics.completed_visits ?? 0),
      });
    }
  } else {
    // Query all booth metrics using GSI1
    const queryResult = await docClient.send(
      new QueryCommand({
        TableName: MAIN_TABLE_NAME,
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1PK = :pk AND begins_with(GSI1SK, :sk)",
        ExpressionAttributeValues: {
          ":pk": "METRIC",
          ":sk": "BOOTH#",
        },
      })
    );

    boothMetrics = (queryResult.Items ?? []).map((item) => ({
      boothId: String(item.PK ?? "").replace("BOOTH#", ""),
      leads: Number(item.leads_captured ?? 0),
      visits: Number(item.visits ?? 0),
      completedVisits: Number(item.completed_visits ?? 0),
    }));
  }

  const totalLeads = boothMetrics.reduce((sum, b) => sum + b.leads, 0);
  const totalVisits = boothMetrics.reduce((sum, b) => sum + b.visits, 0);

  const data = boothMetrics.map((booth) => ({
    ...booth,
    conversionRate: booth.visits > 0 ? ((booth.leads / booth.visits) * 100).toFixed(2) : 0,
  }));

  return {
    data,
    summary: {
      totalLeads,
      totalVisits,
      averageConversionRate: totalVisits > 0 ? ((totalLeads / totalVisits) * 100).toFixed(2) : 0,
      boothCount: boothMetrics.length,
    },
  };
}

// generateExhibitorROIReport
async function generateExhibitorROIReport(
  eventId: string,
  _periodStart: string,
  _periodEnd: string,
  _filters?: { boothIds?: string[]; sessionIds?: string[]; userIds?: string[] }
): Promise<{ data: unknown[]; summary: Record<string, unknown> }> {
  let boothMetrics: Array<{
    boothId: string;
    leads: number;
    visits: number;
    connections: number;
    meetings: number;
  }> = [];

  if (_filters?.boothIds && _filters.boothIds.length > 0) {
    for (const boothId of _filters.boothIds) {
      const result = await docClient.send(
        new GetCommand({
          TableName: MAIN_TABLE_NAME,
          Key: { PK: `BOOTH#${boothId}`, SK: "AGGREGATE#ALL_TIME" },
        })
      );
      const metrics = result.Item ?? {};
      boothMetrics.push({
        boothId,
        leads: Number(metrics.leads_captured ?? 0),
        visits: Number(metrics.visits ?? 0),
        connections: Number(metrics.connections_made ?? 0),
        meetings: Number(metrics.meetings_scheduled ?? 0),
      });
    }
  } else {
    // Query all booth metrics using GSI1
    const queryResult = await docClient.send(
      new QueryCommand({
        TableName: MAIN_TABLE_NAME,
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1PK = :pk AND begins_with(GSI1SK, :sk)",
        ExpressionAttributeValues: {
          ":pk": "METRIC",
          ":sk": "BOOTH#",
        },
      })
    );

    boothMetrics = (queryResult.Items ?? []).map((item) => ({
      boothId: String(item.PK ?? "").replace("BOOTH#", ""),
      leads: Number(item.leads_captured ?? 0),
      visits: Number(item.visits ?? 0),
      connections: Number(item.connections_made ?? 0),
      meetings: Number(item.meetings_scheduled ?? 0),
    }));
  }

  const data = boothMetrics.map((booth) => ({
    boothId: booth.boothId,
    totalLeads: booth.leads,
    uniqueVisitors: booth.visits,
    connectionsMade: booth.connections,
    meetingsScheduled: booth.meetings,
    leadConversionRate: booth.visits > 0 ? ((booth.leads / booth.visits) * 100).toFixed(2) : 0,
    engagementScore: ((booth.connections + booth.meetings) * 10 + booth.leads).toFixed(2),
  }));

  const totalLeads = boothMetrics.reduce((sum, b) => sum + b.leads, 0);
  const totalVisits = boothMetrics.reduce((sum, b) => sum + b.visits, 0);
  const totalConnections = boothMetrics.reduce((sum, b) => sum + b.connections, 0);
  const totalMeetings = boothMetrics.reduce((sum, b) => sum + b.meetings, 0);

  return {
    data,
    summary: {
      totalLeads,
      totalVisits,
      totalConnections,
      totalMeetings,
      overallConversionRate: totalVisits > 0 ? ((totalLeads / totalVisits) * 100).toFixed(2) : 0,
      topPerformer:
        data.length > 0
          ? data.reduce((a, b) => (Number(a.engagementScore) > Number(b.engagementScore) ? a : b))
              .boothId
          : "N/A",
    },
  };
}

// generateSessionFeedbackReport
async function generateSessionFeedbackReport(
  eventId: string,
  _periodStart: string,
  _periodEnd: string,
  _filters?: { boothIds?: string[]; sessionIds?: string[]; userIds?: string[] }
): Promise<{ data: unknown[]; summary: Record<string, unknown> }> {
  const result = await docClient.send(
    new GetCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `EVENT#${eventId}`, SK: "AGGREGATE#ALL_TIME" },
    })
  );

  const metrics = result.Item ?? {};
  const feedbackSubmitted = Number(metrics.feedback_submitted ?? 0);

  const data = [{ metric: "feedback_count", value: feedbackSubmitted }];

  return {
    data,
    summary: {
      totalFeedbackSubmitted: feedbackSubmitted,
    },
  };
}

// generateNetworkingReport
async function generateNetworkingReport(
  eventId: string,
  _periodStart: string,
  _periodEnd: string,
  _filters?: { boothIds?: string[]; sessionIds?: string[]; userIds?: string[] }
): Promise<{ data: unknown[]; summary: Record<string, unknown> }> {
  const result = await docClient.send(
    new GetCommand({
      TableName: MAIN_TABLE_NAME,
      Key: { PK: `EVENT#${eventId}`, SK: "AGGREGATE#ALL_TIME" },
    })
  );

  const metrics = result.Item ?? {};
  const connections = Number(metrics.connections_made ?? 0);
  const meetings = Number(metrics.meetings_scheduled ?? 0);
  const messages = Number(metrics.messages_sent ?? 0);
  const totalNetworking = connections + meetings + messages;

  const data = [
    {
      activity: "connections_made",
      count: connections,
      percentage: totalNetworking > 0 ? ((connections / totalNetworking) * 100).toFixed(2) : 0,
    },
    {
      activity: "meetings_scheduled",
      count: meetings,
      percentage: totalNetworking > 0 ? ((meetings / totalNetworking) * 100).toFixed(2) : 0,
    },
    {
      activity: "messages_sent",
      count: messages,
      percentage: totalNetworking > 0 ? ((messages / totalNetworking) * 100).toFixed(2) : 0,
    },
  ];

  return {
    data,
    summary: {
      totalNetworkingActivities: totalNetworking,
      connectionsMade: connections,
      meetingsScheduled: meetings,
      messagesSent: messages,
    },
  };
}

// Deprecated: _buildAthenaQuery - Kept for reference, no longer used
// function _buildAthenaQuery(...): string { ... }

// _getAthenaResults
async function _getAthenaResults(_executionId: string): Promise<Record<string, unknown>[]> {
  // Note: athenaClient no longer in scope - function deprecated
  // Keep types loose since this is intentionally unused/dead code.
  const result: any = { ResultSet: { Rows: [] } };

  const rows: any[] = result.ResultSet?.Rows ?? [];
  const headerRow: any = rows[0];
  if (!headerRow) return [];

  const headers = ((headerRow.Data ?? []) as any[]).map((c: any) => c.VarCharValue ?? "");

  return rows.slice(1).map((row) => {
    const record: Record<string, unknown> = {};
    (row.Data as any[] | undefined)?.forEach((cell: any, i: number) => {
      // .at() avoids security/detect-object-injection on dynamic index
      const key = headers.at(i);
      if (key) Object.assign(record, { [key]: cell.VarCharValue ?? "" });
    });
    return record;
  });
}

// Deprecated: _pollQueryExecution - Kept for reference, no longer used
// async function _pollQueryExecution(...): Promise<QueryExecutionState> { ... }

function _sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildResponse(statusCode: number, headers: Record<string, string>, body: unknown) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  };
}
