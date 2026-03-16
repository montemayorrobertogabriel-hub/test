// src/handlers/analytics/dashboard-api.ts
import { APIGatewayProxyEvent } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { success, error } from '../../shared/utils/types';
const { getCorsHeaders } = require('../../shared/utils/types');

// Clients
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

// Env vars
const MAIN_TABLE_NAME = process.env.MAIN_TABLE_NAME!;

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
      case method === 'GET' && resourcePath === '/api/v1/analytics/dashboards/{dashboardId}': {
        const dashboardId = event.pathParameters?.['dashboardId'] ?? '';
        return await getDashboard(dashboardId, userId);
      }

      case method === 'GET' && resourcePath === '/api/v1/analytics/events/{eventId}/dashboards': {
        const eventId = event.pathParameters?.['eventId'] ?? '';
        return await listDashboards(eventId, userId);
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

async function getDashboard(dashboardId: string, userId: string) {
  const result = await docClient.send(new GetCommand({
    TableName: MAIN_TABLE_NAME,
    Key: { PK: `DASHBOARD#${dashboardId}`, SK: 'METADATA' },
  }));
  if (!result.Item)                      return error('Dashboard not found', 404);
  if (result.Item['ownedBy'] !== userId) return error('Forbidden', 403);
  return success(result.Item);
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
    panels:      item['panels'],
    panelCount:  item['panelCount'],
    createdAt:   item['createdAt'],
    updatedAt:   item['updatedAt'],
  }));

  return success({ dashboards, total: dashboards.length });
}