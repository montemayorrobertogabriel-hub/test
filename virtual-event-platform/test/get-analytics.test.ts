/// <reference types="jest" />
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import 'aws-sdk-client-mock-jest';
import { handler } from '../src/handlers/analytics/get-analytics';
 
const ddbMock = mockClient(DynamoDBDocumentClient);
 
process.env.MAIN_TABLE_NAME = 'test-table';
 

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
 
  //  getEventAnalytics 
  describe('getEventAnalytics - GET /analytics/events/:eventId', () => {
 

    test('✅ returns pre-aggregated event summary directly from DynamoDB', async () => {
      ddbMock.on(GetCommand).resolves({ Item: mockEventSummary });
 
      const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.eventId).toBe('event-123');
      expect(body.attendance.checkInRate).toBe(80);
      expect(body.revenue.grossRevenue).toBe(5000);
    });
 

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
      expect(body.attendance.checkInRate).toBe(50);
      expect(body.revenue.grossRevenue).toBe(100);
      expect(body.revenue.refunds).toBe(10);
      expect(body.revenue.netRevenue).toBe(90);
    });
 

    test('✅ checkInRate safely returns 0 when there are no registrations', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'CHECKIN', visitorId: 'u1', eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.attendance.checkInRate).toBe(0);
    });
 

    test('✅ avgLeadScore safely returns 0 when there are no leads', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'REGISTRATION', visitorId: 'u1', eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.leads.totalLeads).toBe(0);
      expect(body.leads.avgLeadScore).toBe(0);
    });
 

    test('❌ returns 404 with correct error message when event not found', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [] });
 
      const response = await handler(buildEvent('/analytics/events/bad-event'), {} as any, {} as any) as any;
 
      expect(response.statusCode).toBe(404);
      expect(JSON.parse(response.body).error).toBe('Event analytics not found');
    });
 
    test('✅ grossRevenue and netRevenue are 0 when no revenue items exist', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'REGISTRATION', visitorId: 'u1', eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.revenue.grossRevenue).toBe(0);
      expect(body.revenue.netRevenue).toBe(0);
      expect(body.revenue.refunds).toBe(0);
    });
 
    test('✅ grossRevenue is 0 when only REFUND items exist with no PAYMENT items', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'REVENUE', type: 'REFUND', amount: 50, eventId: 'event-123' },
        { entityType: 'REVENUE', type: 'REFUND', amount: 50, eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.revenue.grossRevenue).toBe(0);
      expect(body.revenue.refunds).toBe(100);
      expect(body.revenue.netRevenue).toBe(-100);
    });
 
    test('✅ checkInRate is exactly 100 when all registrations checked in', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'REGISTRATION', visitorId: 'u1', eventId: 'event-123' },
        { entityType: 'REGISTRATION', visitorId: 'u2', eventId: 'event-123' },
        { entityType: 'CHECKIN', visitorId: 'u1', eventId: 'event-123' },
        { entityType: 'CHECKIN', visitorId: 'u2', eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.attendance.checkInRate).toBe(100);
      expect(body.attendance.checkedIn).toBe(2);
      expect(body.registration.totalRegistrations).toBe(2);
    });
 
  });
 
  // getSessionAnalytics 
  describe('getSessionAnalytics - GET /analytics/sessions/:sessionId', () => {
 

    test('✅ returns pre-aggregated session summary directly from DynamoDB', async () => {
      ddbMock.on(GetCommand).resolves({ Item: mockSessionSummary });
 
      const response = await handler(buildEvent('/analytics/sessions/session-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.sessionId).toBe('session-123');
      expect(body.attendance.attended).toBe(40);
      expect(body.engagement.totalChatMessages).toBe(100);
    });
 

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
      expect(body.attendance.avgWatchDuration).toBe(50);
      expect(body.engagement.totalChatMessages).toBe(1);
      expect(body.engagement.totalQuestionsAsked).toBe(1);
      expect(body.engagement.contentDownloads).toBe(1);
    });
 

    test('✅ avgWatchDuration safely returns 0 when no one attended', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'SESSION_ENGAGEMENT', interactionType: 'CHAT', eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/sessions/session-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.attendance.attended).toBe(0);
      expect(body.attendance.avgWatchDuration).toBe(0);
    });
 

    test('❌ returns 404 with correct error message when session not found', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [] });
 
      const response = await handler(buildEvent('/analytics/sessions/bad-session'), {} as any, {} as any) as any;
 
      expect(response.statusCode).toBe(404);
      expect(JSON.parse(response.body).error).toBe('Session analytics not found');
    });
 
    test('✅ avgWatchDuration equals single attendee duration when only 1 person attended', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'SESSION_ATTENDANCE', duration: 75, eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/sessions/session-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.attendance.attended).toBe(1);
      expect(body.attendance.avgWatchDuration).toBe(75);
    });
 
    test('✅ all session engagement counts return 0 when no engagement items exist', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'SESSION_ATTENDANCE', duration: 60, eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/sessions/session-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.engagement.totalChatMessages).toBe(0);
      expect(body.engagement.totalQuestionsAsked).toBe(0);
      expect(body.engagement.contentDownloads).toBe(0);
    });
 
  });
 
  //  getBoothAnalytics 

  describe('getBoothAnalytics - GET /analytics/booths/:boothId', () => {
 

    test('✅ returns pre-aggregated booth summary directly from DynamoDB', async () => {
      ddbMock.on(GetCommand).resolves({ Item: mockBoothSummary });
 
      const response = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(response.statusCode).toBe(200);
      expect(body.boothId).toBe('booth-123');
      expect(body.totalVisits).toBe(200);
      expect(body.leadsGenerated).toBe(25);
    });
 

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
      expect(body.avgVisitDuration).toBe(8);
      expect(body.chatSessions).toBe(1);
      expect(body.leadsGenerated).toBe(1);
      expect(body.contentDownloads).toBe(1);
    });
 

    test('✅ avgVisitDuration safely returns 0 when booth has no visits', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'LEAD', score: 60, eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.totalVisits).toBe(0);
      expect(body.avgVisitDuration).toBe(0);
    });
 

    test('❌ returns 404 with correct error message when booth not found', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [] });
 
      const response = await handler(buildEvent('/analytics/booths/bad-booth'), {} as any, {} as any) as any;
 
      expect(response.statusCode).toBe(404);
      expect(JSON.parse(response.body).error).toBe('Booth analytics not found');
    });
 
    test('✅ avgVisitDuration equals single visit duration when only 1 visit exists', async () => {
      ddbMock.on(GetCommand).resolves({ Item: undefined });
      ddbMock.on(QueryCommand).resolves({ Items: [
        { entityType: 'BOOTH_VISIT', visitorId: 'u1', duration: 15, hadChat: false, eventId: 'event-123' },
      ]});
 
      const response = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
      const body = JSON.parse(response.body);
 
      expect(body.totalVisits).toBe(1);
      expect(body.avgVisitDuration).toBe(15);
    });
 
  });
 
});
 

// INTEGRATION TESTS

describe('INTEGRATION TESTS - get-analytics.ts', () => {
 
  beforeEach(() => ddbMock.reset());
 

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
 

  test('✅ unique visitors counted correctly — same visitor visiting twice = 1 unique', async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    ddbMock.on(QueryCommand).resolves({ Items: [
      { entityType: 'BOOTH_VISIT', visitorId: 'u1', duration: 5, hadChat: false, eventId: 'event-123' },
      { entityType: 'BOOTH_VISIT', visitorId: 'u1', duration: 5, hadChat: false, eventId: 'event-123' },
      { entityType: 'BOOTH_VISIT', visitorId: 'u2', duration: 5, hadChat: false, eventId: 'event-123' },
    ]});
 
    const response = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
    const body = JSON.parse(response.body);
 
    expect(body.totalVisits).toBe(3);
    expect(body.uniqueVisitors).toBe(2);
  });
 

  test('✅ qualified leads boundary — score 50 qualifies, score 49 does not', async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    ddbMock.on(QueryCommand).resolves({ Items: [
      { entityType: 'LEAD', score: 80, eventId: 'event-123' },
      { entityType: 'LEAD', score: 50, eventId: 'event-123' },
      { entityType: 'LEAD', score: 49, eventId: 'event-123' },
      { entityType: 'LEAD', score: 30, eventId: 'event-123' },
    ]});
 
    const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
    const body = JSON.parse(response.body);
 
    expect(body.leads.totalLeads).toBe(4);
    expect(body.leads.qualifiedLeads).toBe(2);
    expect(body.leads.avgLeadScore).toBe(52);
  });
 

  test('✅ pre-aggregated summary takes priority — GSI query is never called', async () => {
    ddbMock.on(GetCommand).resolves({ Item: mockBoothSummary });
    ddbMock.on(QueryCommand).resolves({ Items: [] });
 
    const response = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
    const body = JSON.parse(response.body);
 
    expect(body.totalVisits).toBe(200);
    expect(body.leadsGenerated).toBe(25);
    expect(ddbMock.commandCalls(QueryCommand).length).toBe(0);
  });
 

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
    expect(body.attendance.avgWatchDuration).toBe(60);
  });
 

  test('✅ all responses include correct CORS and Content-Type headers', async () => {
    ddbMock.on(GetCommand).resolves({ Item: mockEventSummary });
 
    const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
 
    expect(response.headers['Content-Type']).toBe('application/json');
    expect(response.headers['Access-Control-Allow-Origin']).toBe('*');
    expect(response.headers['Access-Control-Allow-Headers']).toBe('Content-Type,Authorization');
  });
 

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
 

  test('✅ unknown route returns 404 Not Found', async () => {
    const response = await handler(buildEvent('/analytics/unknown-resource'), {} as any, {} as any) as any;
 
    expect(response.statusCode).toBe(404);
    expect(JSON.parse(response.body).error).toBe('Not found');
  });
 
  test('✅ returns 500 when DynamoDB throws an unexpected error', async () => {
    ddbMock.on(GetCommand).rejects(new Error('DynamoDB connection failed'));
 
    const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
 
    expect(response.statusCode).toBe(500);
    expect(JSON.parse(response.body).error).toBe('Internal server error');
  });
 
  test('✅ all 3 routes return 404 when their respective IDs do not exist', async () => {
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    ddbMock.on(QueryCommand).resolves({ Items: [] });
 
    const eventRes = await handler(buildEvent('/analytics/events/missing'), {} as any, {} as any) as any;
    const sessionRes = await handler(buildEvent('/analytics/sessions/missing'), {} as any, {} as any) as any;
    const boothRes = await handler(buildEvent('/analytics/booths/missing'), {} as any, {} as any) as any;
 
    expect(eventRes.statusCode).toBe(404);
    expect(sessionRes.statusCode).toBe(404);
    expect(boothRes.statusCode).toBe(404);
  });
 
  test('✅ event attendance fields are all present and correct from pre-aggregated summary', async () => {
    ddbMock.on(GetCommand).resolves({ Item: mockEventSummary });
 
    const response = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
    const body = JSON.parse(response.body);
 
    expect(body.attendance).toHaveProperty('totalRegistrations');
    expect(body.attendance).toHaveProperty('checkedIn');
    expect(body.attendance).toHaveProperty('attendanceByDay');
    expect(body.attendance).toHaveProperty('checkInRate');
    expect(body.attendance.totalRegistrations).toBe(100);
    expect(body.attendance.checkedIn).toBe(80);
    expect(body.attendance.checkInRate).toBe(80);
  });
 
  test('✅ session response includes all attendance and engagement fields from summary', async () => {
    ddbMock.on(GetCommand).resolves({ Item: mockSessionSummary });
 
    const response = await handler(buildEvent('/analytics/sessions/session-123'), {} as any, {} as any) as any;
    const body = JSON.parse(response.body);
 
    expect(body.attendance).toHaveProperty('registered');
    expect(body.attendance).toHaveProperty('attended');
    expect(body.attendance).toHaveProperty('peakConcurrent');
    expect(body.attendance).toHaveProperty('avgWatchDuration');
    expect(body.engagement).toHaveProperty('totalChatMessages');
    expect(body.engagement).toHaveProperty('totalQuestionsAsked');
    expect(body.engagement).toHaveProperty('contentDownloads');
  });
 
  test('✅ handler never returns 200 when DynamoDB fails — always returns 500', async () => {
    ddbMock.on(GetCommand).rejects(new Error('Throttling exception'));
 
    const eventRes = await handler(buildEvent('/analytics/events/event-123'), {} as any, {} as any) as any;
    const sessionRes = await handler(buildEvent('/analytics/sessions/session-123'), {} as any, {} as any) as any;
    const boothRes = await handler(buildEvent('/analytics/booths/booth-123'), {} as any, {} as any) as any;
 
    expect(eventRes.statusCode).toBe(500);
    expect(sessionRes.statusCode).toBe(500);
    expect(boothRes.statusCode).toBe(500);
    expect(JSON.parse(eventRes.body).error).toBe('Internal server error');
  });
 
});