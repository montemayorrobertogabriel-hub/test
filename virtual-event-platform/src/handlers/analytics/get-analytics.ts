import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
 
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);
 
const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
 
 
interface TimeSeries {
  timestamp: string;
  value: number;
}
 
// EventAnalytics aggregate
interface RegistrationMetrics {
  totalRegistrations: number;
  ticketsSold: Record<string, number>;
  registrationsByDay: TimeSeries[];
  abandonmentRate: number;
}
 
interface AttendanceMetrics {
  totalRegistrations: number;
  checkedIn: number;
  attendanceByDay: TimeSeries[];
  checkInRate: number;
}
 
interface EngagementMetrics {
  totalChatMessages: number;
  totalQuestionsAsked: number;
  networkingMeetings: number;
  attendanceByHour: TimeSeries[];
}
 
interface RevenueMetrics {
  grossRevenue: number;
  netRevenue: number;
  refunds: number;
  revenueByTicketType: Record<string, number>;
  revenueByDay: TimeSeries[];
}
 
interface VisitMetrics {
  totalVisits: number;
  uniqueVisitors: number;
  visitsByHour: TimeSeries[];
  peakHours: TimeSeries[];
  bounceRate: number;
}
 
interface LeadMetrics {
  totalLeads: number;
  qualifiedLeads: number;
  avgLeadScore: number;
  leadsBySource: Record<string, number>;
}
 
interface EventAnalytics {
  eventId: string;
  registration: RegistrationMetrics;
  attendance: AttendanceMetrics;
  engagement: EngagementMetrics;
  revenue: RevenueMetrics;
  visits: VisitMetrics;
  leads: LeadMetrics;
  lastUpdated: string;
}
 
// SessionAnalytics value object
interface SessionAttendance {
  registered: number;
  attended: number;
  peakConcurrent: number;
  avgWatchDuration: number;
  attendanceByHour: TimeSeries[];
  checkInRate: number;
}
 
interface SessionEngagement {
  totalChatMessages: number;
  totalQuestionsAsked: number;
  pollParticipation: number;
  avgBoothVisitDuration: number;
  contentDownloads: number;
}
 
interface SessionAnalytics {
  sessionId: string;
  eventId: string;
  attendance: SessionAttendance;
  engagement: SessionEngagement;
  lastUpdated: string;
}
 
// BoothAnalytics value object
interface BoothAnalytics {
  boothId: string;
  eventId: string;
  totalVisits: number;
  uniqueVisitors: number;
  avgVisitDuration: number;
  chatSessions: number;
  contentDownloads: number;
  leadsGenerated: number;
  lastUpdated: string;
}
 
// Helper 
 
function createResponse(statusCode: number, body: any) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    },
    body: JSON.stringify(body),
  };
}
 
// DynamoDB Queries
 
async function getEventAnalytics(eventId: string): Promise<EventAnalytics | null> {
  // Try pre-aggregated summary first
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${eventId}`,
        SK: 'ANALYTICS#SUMMARY',
      },
    })
  );
 
  if (result.Item) {
    return result.Item as EventAnalytics;
  }
 
  // Fall back to GSI query for raw analytics items
  const queryResult = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `EVENT#${eventId}`,
        ':sk': 'ANALYTICS#',
      },
    })
  );
 
  if (!queryResult.Items || queryResult.Items.length === 0) {
    return null;
  }
 
  return buildEventAnalytics(eventId, queryResult.Items);
}
 
async function getSessionAnalytics(sessionId: string): Promise<SessionAnalytics | null> {
  // Try pre-aggregated summary first
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `SESSION#${sessionId}`,
        SK: 'ANALYTICS#SUMMARY',
      },
    })
  );
 
  if (result.Item) {
    return result.Item as SessionAnalytics;
  }
 
  // Fall back to GSI query for raw analytics items
  const queryResult = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `SESSION#${sessionId}`,
        ':sk': 'ANALYTICS#',
      },
    })
  );
 
  if (!queryResult.Items || queryResult.Items.length === 0) {
    return null;
  }
 
  return buildSessionAnalytics(sessionId, queryResult.Items);
}
 
async function getBoothAnalytics(boothId: string): Promise<BoothAnalytics | null> {
  // Try pre-aggregated summary first
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `BOOTH#${boothId}`,
        SK: 'ANALYTICS#SUMMARY',
      },
    })
  );
 
  if (result.Item) {
    return result.Item as BoothAnalytics;
  }
 
  // Fall back to GSI query for raw analytics items
  const queryResult = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `BOOTH#${boothId}`,
        ':sk': 'ANALYTICS#',
      },
    })
  );
 
  if (!queryResult.Items || queryResult.Items.length === 0) {
    return null;
  }
 
  return buildBoothAnalytics(boothId, queryResult.Items);
}
 
// Summary Builders
// Builds analytics summaries from raw DynamoDB items
// when no pre-aggregated summary exists yet
 
function buildEventAnalytics(eventId: string, items: any[]): EventAnalytics {
  const registrationItems = items.filter(i => i.entityType === 'REGISTRATION');
  const checkinItems = items.filter(i => i.entityType === 'CHECKIN');
  const revenueItems = items.filter(i => i.entityType === 'REVENUE');
  const visitItems = items.filter(i => i.entityType === 'VISIT');
  const leadItems = items.filter(i => i.entityType === 'LEAD');
 
  const totalRegistrations = registrationItems.length;
  const checkedIn = checkinItems.length;
  const checkInRate = totalRegistrations > 0
    ? Math.round((checkedIn / totalRegistrations) * 100)
    : 0;
 
  const grossRevenue = revenueItems
    .filter(i => i.type !== 'REFUND')
    .reduce((sum, i) => sum + (i.amount || 0), 0);
  const refunds = revenueItems
    .filter(i => i.type === 'REFUND')
    .reduce((sum, i) => sum + (i.amount || 0), 0);
 
  const uniqueVisitors = new Set(visitItems.map(i => i.visitorId)).size;
  const qualifiedLeads = leadItems.filter(i => (i.score || 0) >= 50).length;
  const avgLeadScore = leadItems.length > 0
    ? leadItems.reduce((sum, i) => sum + (i.score || 0), 0) / leadItems.length
    : 0;
 
  return {
    eventId,
    registration: {
      totalRegistrations,
      ticketsSold: {},
      registrationsByDay: [],
      abandonmentRate: 0,
    },
    attendance: {
      totalRegistrations,
      checkedIn,
      attendanceByDay: [],
      checkInRate,
    },
    engagement: {
      totalChatMessages: 0,
      totalQuestionsAsked: 0,
      networkingMeetings: 0,
      attendanceByHour: [],
    },
    revenue: {
      grossRevenue,
      netRevenue: grossRevenue - refunds,
      refunds,
      revenueByTicketType: {},
      revenueByDay: [],
    },
    visits: {
      totalVisits: visitItems.length,
      uniqueVisitors,
      visitsByHour: [],
      peakHours: [],
      bounceRate: 0,
    },
    leads: {
      totalLeads: leadItems.length,
      qualifiedLeads,
      avgLeadScore: Math.round(avgLeadScore),
      leadsBySource: {},
    },
    lastUpdated: new Date().toISOString(),
  };
}
 
function buildSessionAnalytics(sessionId: string, items: any[]): SessionAnalytics {
  const attendanceItems = items.filter(i => i.entityType === 'SESSION_ATTENDANCE');
  const engagementItems = items.filter(i => i.entityType === 'SESSION_ENGAGEMENT');
 
  const attended = attendanceItems.length;
  const avgWatchDuration = attended > 0
    ? attendanceItems.reduce((sum, i) => sum + (i.duration || 0), 0) / attended
    : 0;
 
  const totalChatMessages = engagementItems
    .filter(i => i.interactionType === 'CHAT').length;
  const totalQuestionsAsked = engagementItems
    .filter(i => i.interactionType === 'QUESTION').length;
  const contentDownloads = engagementItems
    .filter(i => i.interactionType === 'DOCUMENT_DOWNLOAD').length;
 
  return {
    sessionId,
    eventId: items[0]?.eventId || '',
    attendance: {
      registered: 0,
      attended,
      peakConcurrent: 0,
      avgWatchDuration: Math.round(avgWatchDuration),
      attendanceByHour: [],
      checkInRate: 0,
    },
    engagement: {
      totalChatMessages,
      totalQuestionsAsked,
      pollParticipation: 0,
      avgBoothVisitDuration: 0,
      contentDownloads,
    },
    lastUpdated: new Date().toISOString(),
  };
}
 
function buildBoothAnalytics(boothId: string, items: any[]): BoothAnalytics {
  const visitItems = items.filter(i => i.entityType === 'BOOTH_VISIT');
  const leadItems = items.filter(i => i.entityType === 'LEAD');
  const downloadItems = items.filter(i => i.entityType === 'CONTENT_DOWNLOAD');
 
  const uniqueVisitors = new Set(visitItems.map(i => i.visitorId)).size;
  const avgVisitDuration = visitItems.length > 0
    ? visitItems.reduce((sum, i) => sum + (i.duration || 0), 0) / visitItems.length
    : 0;
 
  return {
    boothId,
    eventId: items[0]?.eventId || '',
    totalVisits: visitItems.length,
    uniqueVisitors,
    avgVisitDuration: Math.round(avgVisitDuration),
    chatSessions: visitItems.filter(i => i.hadChat).length,
    contentDownloads: downloadItems.length,
    leadsGenerated: leadItems.length,
    lastUpdated: new Date().toISOString(),
  };
}
 
// Handler 
 
export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const path = event.rawPath;
 
    // GET /analytics/events/{eventId}
    if (path.match(/\/analytics\/events\/[\w-]+$/) && method === 'GET') {
      const eventId = path.split('/').pop()!;
 
      const analytics = await getEventAnalytics(eventId);
      if (!analytics) {
        return createResponse(404, { error: 'Event analytics not found' });
      }
 
      return createResponse(200, analytics);
    }
 
    // GET /analytics/sessions/{sessionId}
    if (path.match(/\/analytics\/sessions\/[\w-]+$/) && method === 'GET') {
      const sessionId = path.split('/').pop()!;
 
      const analytics = await getSessionAnalytics(sessionId);
      if (!analytics) {
        return createResponse(404, { error: 'Session analytics not found' });
      }
 
      return createResponse(200, analytics);
    }
 
    // GET /analytics/booths/{boothId}
    if (path.match(/\/analytics\/booths\/[\w-]+$/) && method === 'GET') {
      const boothId = path.split('/').pop()!;
 
      const analytics = await getBoothAnalytics(boothId);
      if (!analytics) {
        return createResponse(404, { error: 'Booth analytics not found' });
      }
 
      return createResponse(200, analytics);
    }
 
    return createResponse(404, { error: 'Not found' });
 
  } catch (error: any) {
    console.error('Error:', error);
 
    if (error.message?.includes('not found') || error.message?.includes('Not found')) {
      return createResponse(404, { error: error.message });
    }
 
    return createResponse(500, { error: 'Internal server error' });
  }
};
 