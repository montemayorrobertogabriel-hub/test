import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import 'aws-sdk-client-mock-jest';
import type { APIGatewayProxyHandlerV2 } from 'aws-lambda';
 
const ddbMock = mockClient(DynamoDBDocumentClient);
 
process.env.MAIN_TABLE_NAME = 'test-table';
 
 
const { handler } = require('../src/handlers/analytics/get-analytics') as { handler: APIGatewayProxyHandlerV2 };
 
// Mock Data 
 
const mockEventSummary = {
  eventId: 'event-123',
  registration: { totalRegistrations: 100, ticketsSold: {}, registrationsByDay: [], abandonmentRate: 5 },
  attendance: { totalRegistrations: 100, checkedIn: 80, attendanceByDay: [], checkInRate: 80 },
  engagement: { totalChatMessages: 200, totalQuestionsAsked: 50, networkingMeetings: 30, attendanceByHour: [] },
  revenue: { grossRevenue: 5000, netRevenue: 4500, refunds: 500, revenueByTicketType: {}, revenueByDay: [] },
  visits: { totalVisits: 300, uniqueVisitors: 150, visitsByHour: [], peakHours: [], bounceRate: 10 },
  leads: { totalLeads: 40, qualifiedLeads: 20, avgLeadScore: 65, leadsBySource: {} },
  lastUpdated: '2025-01-01T00:00:00.000Z',
};
 
const mockSessionSummary = {
  sessionId: 'session-123',
  eventId: 'event-123',
  attendance: { registered: 50, attended: 40, peakConcurrent: 35, avgWatchDuration: 45, attendanceByHour: [], checkInRate: 80 },
  engagement: { totalChatMessages: 100, totalQuestionsAsked: 25, pollParticipation: 30, avgBoothVisitDuration: 10, contentDownloads: 15 },
  lastUpdated: '2025-01-01T00:00:00.000Z',
};
 
const mockBoothSummary = {
  boothId: 'booth-123',
  eventId: 'event-123',
  totalVisits: 200,
  uniqueVisitors: 120,
  avgVisitDuration: 8,
  chatSessions: 30,
  contentDownloads: 50,
  leadsGenerated: 25,
  lastUpdated: '2025-01-01T00:00:00.000Z',
};
 
function buildEvent(path: string) {
  return {
    requestContext: { http: { method: 'GET' } },
    rawPath: path,
  } as any;
}
 
// UNIT TESTS

describe('UNIT TESTS - get-analytics.ts', () => {
 
  beforeEach(() => ddbMock.reset());
 
  // getEventAnalytics 
  describe('getEventAnalytics - GET /analytics/events/:eventId', () => {
 
    // Confirms the happy path — when a pre-built summary exists,
    // it is returned immediately without doing extra calculations.
    test('✅ returns pre-aggregated event summary directly from DynamoDB', async () => {
      ddbMock.on(GetCommand).resolves({ Item: mockEventSummary });
 
      const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.eventId).toBe('event-123');
      expect(body.attendance.checkInRate).toBe(80);
      expect(body.revenue.grossRevenue).toBe(5000);
    });
 
    // When no summary exists, the code queries raw data and builds
    // the analytics from scratch. This test verifies that calculation
    // is correct — especially checkInRate, grossRevenue, and netRevenue.
    test('✅ GSI fallback correctly calculates checkInRate, revenue and refunds', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'REGISTRATION', visitorId: 'u1', eventId: 'event-123' },
        { entityType: 'REGISTRATION', visitorId: 'u2', eventId: 'event-123' },
        { entityType: 'CHECKIN', visitorId: 'u1', eventId: 'event-123' },
        { entityType: 'REVENUE', type: 'PAYMENT', amount: 100, eventId: 'event-123' },
        { entityType: 'REVENUE', type: 'REFUND', amount: 10, eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.registration.totalRegistrations).toBe(2);
      expect(body.attendance.checkedIn).toBe(1);
      expect(body.attendance.checkInRate).toBe(50);   // 1 out of 2 checked in
      expect(body.revenue.grossRevenue).toBe(100);
      expect(body.revenue.refunds).toBe(10);
      expect(body.revenue.netRevenue).toBe(90);       // gross minus refunds
    });
 
    // Protects against a divide-by-zero crash. If no one registered,
    // checkInRate must return 0 — not crash the Lambda with an error.
    test('✅ checkInRate safely returns 0 when there are no registrations', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'CHECKIN', visitorId: 'u1', eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.attendance.checkInRate).toBe(0); // no crash, just 0
    });
 
    // Protects against a divide-by-zero crash when calculating average
    // lead score. If there are no leads, avgLeadScore must return 0.
    test('✅ avgLeadScore safely returns 0 when there are no leads', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'REGISTRATION', visitorId: 'u1', eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.leads.totalLeads).toBe(0);
      expect(body.leads.avgLeadScore).toBe(0); // no crash, just 0
    });
 
    // Confirms the correct error response when an event ID does not
    // exist in DynamoDB — both the status code and error message must match.
    test('❌ returns 404 with correct error message when event not found', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [] });
 
      const response = await handler(buildEvent('/analytics/events/bad-event'), {} as any, {} as any) as any;
 
      expect(response.statusCode).toBe(404);
      expect(JSON.parse(response.body).error).toBe('Event analytics not found');
    });
 
  });
 
  // getSessionAnalytics 
  describe('getSessionAnalytics - GET /analytics/sessions/:sessionId', () => {
 
    // Confirms the happy path for sessions 
    // pre-aggregated summary is returned directly.
    test('✅ returns pre-aggregated session summary directly from DynamoDB', async () => {
      ddbMock.on(GetCommand).resolves({ Item: mockSessionSummary });
 
      const response = await handler(buildEvent('/analytics/sessions/session-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.sessionId).toBe('session-123');
      expect(body.attendance.attended).toBe(40);
      expect(body.engagement.totalChatMessages).toBe(100);
    });
 
    // Verifies that when no summary exists, the GSI fallback correctly
    // calculates avgWatchDuration and counts different interaction types.
    test('✅ GSI fallback correctly calculates avgWatchDuration and engagement counts', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'SESSION_ATTENDANCE', duration: 60, eventId: 'event-123' },
        { entityType: 'SESSION_ATTENDANCE', duration: 40, eventId: 'event-123' },
        { entityType: 'SESSION_ENGAGEMENT', interactionType: 'CHAT', eventId: 'event-123' },
        { entityType: 'SESSION_ENGAGEMENT', interactionType: 'QUESTION', eventId: 'event-123' },
        { entityType: 'SESSION_ENGAGEMENT', interactionType: 'DOCUMENT_DOWNLOAD', eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/sessions/session-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.attendance.attended).toBe(2);
      expect(body.attendance.avgWatchDuration).toBe(50); // (60+40)/2
      expect(body.engagement.totalChatMessages).toBe(1);
      expect(body.engagement.totalQuestionsAsked).toBe(1);
      expect(body.engagement.contentDownloads).toBe(1);
    });
 
    // Protects against divide-by-zero when calculating avgWatchDuration.
    // If no one attended the session, it must return 0 — not crash.
    test('✅ avgWatchDuration safely returns 0 when no one attended', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'SESSION_ENGAGEMENT', interactionType: 'CHAT', eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/sessions/session-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.attendance.attended).toBe(0);
      expect(body.attendance.avgWatchDuration).toBe(0); // no crash, just 0
    });
 
    // Confirms 404 is returned with the correct message for a missing session.
    test('❌ returns 404 with correct error message when session not found', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [] });
 
      const response = await handler(buildEvent('/analytics/sessions/bad-session'), {} as any, {} as any) as any;
 
      expect(response.statusCode).toBe(404);
      expect(JSON.parse(response.body).error).toBe('Session analytics not found');
    });
 
  });
 
  // getBoothAnalytics
  describe('getBoothAnalytics - GET /analytics/booths/:boothId', () => {
 
    // Confirms the happy path for booths —
    // pre-aggregated summary is returned directly.
    test('✅ returns pre-aggregated booth summary directly from DynamoDB', async () => {
      ddbMock.on(GetCommand).resolves({ Item: mockBoothSummary });
 
      const response = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.boothId).toBe('booth-123');
      expect(body.totalVisits).toBe(200);
      expect(body.leadsGenerated).toBe(25);
    });
 
    // Verifies the GSI fallback correctly counts booth visits,
    // unique visitors, chat sessions, leads and downloads from raw items.
    test('✅ GSI fallback correctly builds all booth metrics from raw items', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'BOOTH_VISIT', visitorId: 'u1', duration: 10, hadChat: true, eventId: 'event-123' },
        { entityType: 'BOOTH_VISIT', visitorId: 'u2', duration: 6, hadChat: false, eventId: 'event-123' },
        { entityType: 'LEAD', score: 60, eventId: 'event-123' },
        { entityType: 'CONTENT_DOWNLOAD', eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.totalVisits).toBe(2);
      expect(body.uniqueVisitors).toBe(2);
      expect(body.avgVisitDuration).toBe(8);  // (10+6)/2
      expect(body.chatSessions).toBe(1);       // only u1 had chat
      expect(body.leadsGenerated).toBe(1);
      expect(body.contentDownloads).toBe(1);
    });
 
    // Protects against divide-by-zero when calculating avgVisitDuration.
    // If a booth had no visits, it must return 0 — not crash.
    test('✅ avgVisitDuration safely returns 0 when booth has no visits', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'LEAD', score: 60, eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.totalVisits).toBe(0);
      expect(body.avgVisitDuration).toBe(0); // no crash, just 0
    });
 
    // Confirms 404 is returned with the correct message for a missing booth.
    test('❌ returns 404 with correct error message when booth not found', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [] });
 
      const response = await handler(buildEvent('/analytics/booths/bad-booth'), {} as any, {} as any) as any;
 
      expect(response.statusCode).toBe(404);
      expect(JSON.parse(response.body).error).toBe('Booth analytics not found');
    });
 
  });
 
});
 
// INTEGRATION TESTS

describe('INTEGRATION TESTS - get-analytics.ts', () => {
 
  beforeEach(() => ddbMock.reset());
 
  // Ensures the event analytics response shape is complete.
  // If any group is missing, the dashboard or frontend will break.
  test('✅ event analytics response contains all 7 required metric groups', async () => {
    ddbMock.on(GetCommand).resolves({ Item: mockEventSummary });
 
    const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
    const body = JSON.parse(response.body);
 
    expect(body).toHaveProperty('registration');
    expect(body).toHaveProperty('attendance');
    expect(body).toHaveProperty('engagement');
    expect(body).toHaveProperty('revenue');
    expect(body).toHaveProperty('visits');
    expect(body).toHaveProperty('leads');
    expect(body).toHaveProperty('lastUpdated');
  });
 
  // The Set is used to count unique visitors by visitor ID.
  // This test ensures the same visitor visiting twice only counts as 1 unique visitor.
  test('✅ unique visitors counted correctly — same visitor visiting twice = 1 unique', async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    ddbMock.on(QueryCommand).resolves({ Items: [
      { entityType: 'BOOTH_VISIT', visitorId: 'u1', duration: 5, hadChat: false, eventId: 'event-123' },
      { entityType: 'BOOTH_VISIT', visitorId: 'u1', duration: 5, hadChat: false, eventId: 'event-123' },
      { entityType: 'BOOTH_VISIT', visitorId: 'u2', duration: 5, hadChat: false, eventId: 'event-123' },
    ]});
 
    const response = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
    const body = JSON.parse(response.body);
 
    expect(body.totalVisits).toBe(3);    // 3 total visits recorded
    expect(body.uniqueVisitors).toBe(2); // but only 2 different people
  });
 
  // The qualified leads threshold is score >= 50.
  // This test checks the exact boundary — score 50 must qualify, score 49 must not.
  test('✅ qualified leads boundary — score 50 qualifies, score 49 does not', async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    ddbMock.on(QueryCommand).resolves({ Items: [
      { entityType: 'LEAD', score: 80, eventId: 'event-123' },  // qualified
      { entityType: 'LEAD', score: 50, eventId: 'event-123' },  // qualified (exact boundary)
      { entityType: 'LEAD', score: 49, eventId: 'event-123' },  // NOT qualified
      { entityType: 'LEAD', score: 30, eventId: 'event-123' },  // NOT qualified
    ]});
 
    const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
    const body = JSON.parse(response.body);
 
    expect(body.leads.totalLeads).toBe(4);
    expect(body.leads.qualifiedLeads).toBe(2);         // only 80 and 50
    expect(body.leads.avgLeadScore).toBe(52);          // Math.round((80+50+49+30)/4)
  });
 
  // The pre-aggregated summary should always win over GSI raw data.
  // This ensures the code never does unnecessary extra DB queries when a summary exists.
  test('✅ pre-aggregated summary takes priority — GSI query is never called', async () => {
    ddbMock.on(GetCommand).resolves({ Item: mockBoothSummary });
    ddbMock.on(QueryCommand).resolves({ Items: [] }); // should never be reached
 
    const response = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
    const body = JSON.parse(response.body);
 
    expect(body.totalVisits).toBe(200);   // summary value not raw
    expect(body.leadsGenerated).toBe(25); // summary value not raw
    expect(ddbMock.commandCalls(QueryCommand).length).toBe(0); // GSI never called
  });
 
  // Verifies that avgWatchDuration is calculated as a proper average.
  // Getting the math wrong here would show incorrect session performance data.
  test('✅ avgWatchDuration is the correct average of all attendee durations', async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    ddbMock.on(QueryCommand).resolves({ Items: [
      { entityType: 'SESSION_ATTENDANCE', duration: 30, eventId: 'event-123' },
      { entityType: 'SESSION_ATTENDANCE', duration: 60, eventId: 'event-123' },
      { entityType: 'SESSION_ATTENDANCE', duration: 90, eventId: 'event-123' },
    ]});
 
    const response = await handler(buildEvent('/analytics/sessions/session-123'), {} as any, {} as any) as any;
    const body = JSON.parse(response.body);
 
    expect(body.attendance.attended).toBe(3);
    expect(body.attendance.avgWatchDuration).toBe(60); // (30+60+90)/3 = 60
  });
 
  // All API responses must include CORS headers so the frontend
  // can call this Lambda from the browser without being blocked.
  test('✅ all responses include correct CORS and Content-Type headers', async () => {
    ddbMock.on(GetCommand).resolves({ Item: mockEventSummary });
 
    const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
 
    expect(response.headers['Content-Type']).toBe('application/json');
    expect(response.headers['Access-Control-Allow-Origin']).toBe('*');
    expect(response.headers['Access-Control-Allow-Headers']).toBe('Content-Type,Authorization');
  });
 
  // Confirms all 3 routes work independently without interfering with each other.
  // Each route should return its own correct data and IDs.
  test('✅ all three routes work correctly and return the right IDs in sequence', async () => {
    ddbMock.on(GetCommand)
      .resolvesOnce({ Item: mockEventSummary })
      .resolvesOnce({ Item: mockSessionSummary })
      .resolvesOnce({ Item: mockBoothSummary });
 
    const eventRes = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
    expect(eventRes.statusCode).toBe(200);
    expect(JSON.parse(eventRes.body).eventId).toBe('event-123');
 
    const sessionRes = await handler(buildEvent('/analytics/sessions/session-123'), {} as any, {} as any) as any;
    expect(sessionRes.statusCode).toBe(200);
    expect(JSON.parse(sessionRes.body).sessionId).toBe('session-123');
 
    const boothRes = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
    expect(boothRes.statusCode).toBe(200);
    expect(JSON.parse(boothRes.body).boothId).toBe('booth-123');
  });
 
  // Any URL that doesn't match the 3 known routes must return 404.
  // Without this, unknown paths could silently pass or cause unexpected behavior.
  test('✅ unknown route returns 404 Not Found', async () => {
    const response = await handler(buildEvent('/analytics/unknown-resource'), {} as any, {} as any) as any;
 
    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body).error).toBe('Not found');
  });
 
});