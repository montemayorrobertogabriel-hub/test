// src/handlers/analytics/dashboard-api.ts
import { APIGatewayProxyEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { ulid } from 'ulid';
import { z } from 'zod';
import { REPORT_TYPES, ReportType, success, error } from '../../shared/utils/types';
const { getCorsHeaders } = require('../../shared/utils/types');

// Clients

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

// Env vars

const MAIN_TABLE_NAME = process.env.MAIN_TABLE_NAME!;

// Validation schemas

const PanelSchema = z.object({
  label:       z.string().min(1).max(80),
  reportType:  z.enum(REPORT_TYPES as unknown as [ReportType, ...ReportType[]]),
  periodStart: z.string().datetime(),
  periodEnd:   z.string().datetime(),
  filters: z.object({
    boothIds:   z.array(z.string()).optional(),
    sessionIds: z.array(z.string()).optional(),
    userIds:    z.array(z.string()).optional(),
  }).optional(),
});

const CreateDashboardSchema = z.object({
  eventId:     z.string().min(1),
  name:        z.string().min(1).max(80),
  description: z.string().max(300).optional(),
  isDefault:   z.boolean().default(false),
  panels:      z.array(PanelSchema).max(20).optional(),
});

const UpdateDashboardSchema = z.object({
  name:        z.string().min(1).max(80).optional(),
  description: z.string().max(300).optional(),
  isDefault:   z.boolean().optional(),
});

// Helpers

function getUserId(event: APIGatewayProxyEvent): string | undefined {
  const claims = event.requestContext.authorizer?.claims as Record<string, string> | undefined;
  return claims?.['sub'] ?? claims?.['cognito:username'];
}

function buildResponse(statusCode: number, headers: Record<string, string>, body: unknown) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  };
}

// Handler

exports.handler = async (event: APIGatewayProxyEvent) => {
  const origin = event.headers?.origin || event.headers?.Origin;
  const corsHeaders = getCorsHeaders(origin);

  if (event.httpMethod === 'OPTIONS') {
    return buildResponse(200, corsHeaders, { message: 'CORS preflight successful.' });
  }

  try {
    const resourcePath = event.resource || event.path || event.requestContext?.resourcePath;
    const method       = event.httpMethod;

    process.stdout.write(`Debug - Path: ${resourcePath ?? ''} Method: ${method}\n`);

    const userId = getUserId(event);
    if (!userId) return buildResponse(401, corsHeaders, { error: 'Unauthorized' });

    switch (true) {
      case method === 'POST' && resourcePath === '/api/v1/analytics/dashboards':
        return await createDashboard(userId, event.body ?? undefined);

      case method === 'GET' && resourcePath === '/api/v1/analytics/dashboards/{dashboardId}': {
        const dashboardId = event.pathParameters?.['dashboardId'] ?? '';
        return await getDashboard(dashboardId, userId);
      }

      case method === 'PUT' && resourcePath === '/api/v1/analytics/dashboards/{dashboardId}': {
        const dashboardId = event.pathParameters?.['dashboardId'] ?? '';
        return await updateDashboard(dashboardId, userId, event.body ?? undefined);
      }

      case method === 'DELETE' && resourcePath === '/api/v1/analytics/dashboards/{dashboardId}': {
        const dashboardId = event.pathParameters?.['dashboardId'] ?? '';
        return await deleteDashboard(dashboardId, userId);
      }

      case method === 'GET' && resourcePath === '/api/v1/analytics/events/{eventId}/dashboards': {
        const eventId = event.pathParameters?.['eventId'] ?? '';
        return await listDashboards(eventId, userId);
      }

      case method === 'POST' &&
        resourcePath === '/api/v1/analytics/dashboards/{dashboardId}/panels': {
        const dashboardId = event.pathParameters?.['dashboardId'] ?? '';
        return await addPanel(dashboardId, userId, event.body ?? undefined);
      }

      case method === 'PUT' &&
        resourcePath === '/api/v1/analytics/dashboards/{dashboardId}/panels/{panelId}': {
        const dashboardId = event.pathParameters?.['dashboardId'] ?? '';
        const panelId     = event.pathParameters?.['panelId'] ?? '';
        return await updatePanel(dashboardId, panelId, userId, event.body ?? undefined);
      }

      case method === 'DELETE' &&
        resourcePath === '/api/v1/analytics/dashboards/{dashboardId}/panels/{panelId}': {
        const dashboardId = event.pathParameters?.['dashboardId'] ?? '';
        const panelId     = event.pathParameters?.['panelId'] ?? '';
        return await removePanel(dashboardId, panelId, userId);
      }

      default:
        process.stdout.write(`No matching route found for: ${method} ${resourcePath ?? ''}\n`);
        return buildResponse(404, corsHeaders, {
          error: 'Endpoint not found',
          debug: { path: resourcePath, method },
        });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Dashboard API error: ${message}\n`);
    return buildResponse(500, corsHeaders, { error: 'Internal server error', message });
  }
};

// Route handlers

async function createDashboard(userId: string, body?: string) {
  let input: z.infer<typeof CreateDashboardSchema>;
  try {
    input = CreateDashboardSchema.parse(JSON.parse(body ?? '{}'));
  } catch (e) {
    return error('Invalid request body', 400, (e as z.ZodError).issues);
  }

  const dashboardId = ulid();
  const now         = new Date().toISOString();

  const panels = (input.panels ?? []).map((p) => ({
    panelId:   ulid(),
    ...p,
    createdAt: now,
    updatedAt: now,
  }));

  if (input.isDefault) {
    await clearDefaultDashboard(input.eventId, userId);
  }

  await docClient.send(new PutCommand({
    TableName: MAIN_TABLE_NAME,
    Item: {
      PK:          `DASHBOARD#${dashboardId}`,
      SK:          'METADATA',
      GSI1PK:      `USER#${userId}`,
      GSI1SK:      `DASHBOARD#${now}`,
      GSI2PK:      `EVENT#${input.eventId}`,
      GSI2SK:      `DASHBOARD#${dashboardId}`,
      entityType:  'DASHBOARD',
      dashboardId,
      eventId:     input.eventId,
      ownedBy:     userId,
      name:        input.name,
      description: input.description ?? null,
      isDefault:   input.isDefault,
      panels,
      panelCount:  panels.length,
      createdAt:   now,
      updatedAt:   now,
    },
    ConditionExpression: 'attribute_not_exists(PK)',
  }));

  return success({ dashboardId, panelCount: panels.length, createdAt: now }, 201);
}

async function getDashboard(dashboardId: string, userId: string) {
  const result = await docClient.send(new GetCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
  }));
  if (!result.Item)                        return error('Dashboard not found', 404);
  if (result.Item['ownedBy'] !== userId)   return error('Forbidden', 403);
  return success(result.Item);
}

async function updateDashboard(dashboardId: string, userId: string, body?: string) {
  let input: z.infer<typeof UpdateDashboardSchema>;
  try {
    input = UpdateDashboardSchema.parse(JSON.parse(body ?? '{}'));
  } catch (e) {
    return error('Invalid request body', 400, (e as z.ZodError).issues);
  }

  const existing = await docClient.send(new GetCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
  }));
  if (!existing.Item)                      return error('Dashboard not found', 404);
  if (existing.Item['ownedBy'] !== userId) return error('Forbidden', 403);

  if (input.isDefault) {
    await clearDefaultDashboard(existing.Item['eventId'] as string, userId, dashboardId);
  }

  const now    = new Date().toISOString();
  const sets:  string[]                = ['updatedAt = :now'];
  const names: Record<string, string>  = {};
  const vals:  Record<string, unknown> = { ':now': now };

  if (input.name !== undefined) {
    sets.push('#name = :name');
    names['#name'] = 'name';
    vals[':name']  = input.name;
  }
  if (input.description !== undefined) {
    sets.push('description = :description');
    vals[':description'] = input.description;
  }
  if (input.isDefault !== undefined) {
    sets.push('isDefault = :isDefault');
    vals[':isDefault'] = input.isDefault;
  }

  await docClient.send(new UpdateCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
    ConditionExpression: 'attribute_exists(PK)',
    UpdateExpression:    `SET ${sets.join(', ')}`,
    ExpressionAttributeNames:  Object.keys(names).length ? names : undefined,
    ExpressionAttributeValues: vals,
  }));

  return success({ dashboardId, updatedAt: now });
}

async function deleteDashboard(dashboardId: string, userId: string) {
  const existing = await docClient.send(new GetCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
  }));
  if (!existing.Item)                      return error('Dashboard not found', 404);
  if (existing.Item['ownedBy'] !== userId) return error('Forbidden', 403);

  await docClient.send(new DeleteCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
    ConditionExpression: 'ownedBy = :userId',
    ExpressionAttributeValues: { ':userId': userId },
  }));

  return success({ dashboardId, deleted: true });
}

async function listDashboards(eventId: string, userId: string) {
  const result = await docClient.send(new QueryCommand({
    TableName: MAIN_TABLE_NAME,
    IndexName: 'GSI2',
    KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :sk)',
    FilterExpression: 'ownedBy = :userId',
    ExpressionAttributeValues: {
      ':pk':     `EVENT#${eventId}`,
      ':sk':     'DASHBOARD#',
      ':userId': userId,
    },
    ScanIndexForward: false,
  }));

  const dashboards = (result.Items ?? []).map((item) => ({
    dashboardId: item['dashboardId'],
    name:        item['name'],
    description: item['description'],
    isDefault:   item['isDefault'],
    panelCount:  item['panelCount'],
    createdAt:   item['createdAt'],
    updatedAt:   item['updatedAt'],
  }));

  return success({ dashboards, total: dashboards.length });
}

async function addPanel(dashboardId: string, userId: string, body?: string) {
  let input: z.infer<typeof PanelSchema>;
  try {
    input = PanelSchema.parse(JSON.parse(body ?? '{}'));
  } catch (e) {
    return error('Invalid request body', 400, (e as z.ZodError).issues);
  }

  const existing = await docClient.send(new GetCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
  }));
  if (!existing.Item)                      return error('Dashboard not found', 404);
  if (existing.Item['ownedBy'] !== userId) return error('Forbidden', 403);

  const currentPanels = (existing.Item['panels'] ?? []) as unknown[];
  if (currentPanels.length >= 20) {
    return error('Dashboard has reached the maximum of 20 panels', 400);
  }

  const panelId = ulid();
  const now     = new Date().toISOString();

  const newPanel = {
    panelId,
    label:       input.label,
    reportType:  input.reportType,
    periodStart: input.periodStart,
    periodEnd:   input.periodEnd,
    filters:     input.filters ?? {},
    createdAt:   now,
    updatedAt:   now,
  };

  await docClient.send(new UpdateCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
    ConditionExpression: 'attribute_exists(PK)',
    UpdateExpression:
      'SET panels = list_append(panels, :newPanel), panelCount = panelCount + :one, updatedAt = :now',
    ExpressionAttributeValues: {
      ':newPanel': [newPanel],
      ':one':      1,
      ':now':      now,
    },
  }));

  return success({ panelId, dashboardId, createdAt: now }, 201);
}

async function updatePanel(
  dashboardId: string,
  panelId:     string,
  userId:      string,
  body?:       string
) {
  let input: Partial<z.infer<typeof PanelSchema>>;
  try {
    input = PanelSchema.partial().parse(JSON.parse(body ?? '{}'));
  } catch (e) {
    return error('Invalid request body', 400, (e as z.ZodError).issues);
  }

  const existing = await docClient.send(new GetCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
  }));
  if (!existing.Item)                      return error('Dashboard not found', 404);
  if (existing.Item['ownedBy'] !== userId) return error('Forbidden', 403);

  const panels = (existing.Item['panels'] ?? []) as Array<Record<string, unknown>>;
  const idx    = panels.findIndex((p) => p['panelId'] === panelId);
  if (idx === -1)                          return error('Panel not found', 404);

  const now          = new Date().toISOString();
  const existing_panel = panels.at(idx) ?? {};
  const updatedPanel = {
    ...existing_panel,
    ...(input.label       !== undefined && { label:       input.label }),
    ...(input.reportType  !== undefined && { reportType:  input.reportType }),
    ...(input.periodStart !== undefined && { periodStart: input.periodStart }),
    ...(input.periodEnd   !== undefined && { periodEnd:   input.periodEnd }),
    ...(input.filters     !== undefined && { filters:     input.filters }),
    updatedAt: now,
  };

  const updatedPanels = panels.map((p, i) => i === idx ? updatedPanel : p);

  await docClient.send(new UpdateCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
    ConditionExpression: 'attribute_exists(PK)',
    UpdateExpression:    'SET panels = :panels, updatedAt = :now',
    ExpressionAttributeValues: { ':panels': updatedPanels, ':now': now },
  }));

  return success({ panelId, dashboardId, updatedAt: now });
}

async function removePanel(dashboardId: string, panelId: string, userId: string) {
  const existing = await docClient.send(new GetCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
  }));
  if (!existing.Item)                      return error('Dashboard not found', 404);
  if (existing.Item['ownedBy'] !== userId) return error('Forbidden', 403);

  const panels = (existing.Item['panels'] ?? []) as Array<Record<string, unknown>>;
  const idx    = panels.findIndex((p) => p['panelId'] === panelId);
  if (idx === -1)                          return error('Panel not found', 404);

  const updatedPanels = panels.filter((p) => p['panelId'] !== panelId);
  const now           = new Date().toISOString();

  await docClient.send(new UpdateCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
    ConditionExpression: 'attribute_exists(PK)',
    UpdateExpression:    'SET panels = :panels, panelCount = :count, updatedAt = :now',
    ExpressionAttributeValues: {
      ':panels': updatedPanels,
      ':count':  updatedPanels.length,
      ':now':    now,
    },
  }));

  return success({ panelId, dashboardId, deleted: true });
}

// Clears isDefault on all other dashboards owned by this user for this event.
// Optionally excludes a specific dashboardId to avoid clearing itself during update.
async function clearDefaultDashboard(
  eventId:    string,
  userId:     string,
  excludeId?: string
): Promise<void> {
  const result = await docClient.send(new QueryCommand({
    TableName: MAIN_TABLE_NAME,
    IndexName: 'GSI2',
    KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :sk)',
    FilterExpression: 'ownedBy = :userId AND isDefault = :true',
    ExpressionAttributeValues: {
      ':pk':     `EVENT#${eventId}`,
      ':sk':     'DASHBOARD#',
      ':userId': userId,
      ':true':   true,
    },
  }));

  await Promise.all(
    (result.Items ?? [])
      .filter((item) => item['dashboardId'] !== excludeId)
      .map((item) =>
        docClient.send(new UpdateCommand({
          TableName: MAIN_TABLE_NAME,
          Key: { PK: `DASHBOARD#${item['dashboardId']}`, SK: 'METADATA' },
          ConditionExpression: 'attribute_exists(PK)',
          UpdateExpression:    'SET isDefault = :false, updatedAt = :now',
          ExpressionAttributeValues: {
            ':false': false,
            ':now':   new Date().toISOString(),
          },
        }))
      )
  );
}