// src/handlers/scheduling/api.ts
// This is the main entry point for the Scheduling domain Lambda.
// It reads the HTTP method and path from each request and calls the right function.
// All the actual business logic lives in tracks.ts, speakers.ts, sessions.ts, and conflict-detector.ts.

import { APIGatewayProxyHandlerV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { z } from 'zod';

import { createTrack, listTracks, updateTrack, deleteTrack, CreateTrackSchema, UpdateTrackSchema } from './tracks';
import { createSpeaker, listSpeakers, getSpeaker, updateSpeaker, linkUserToSpeaker, CreateSpeakerSchema, UpdateSpeakerSchema, LinkUserSchema } from './speakers';
import {
  createSession, listSessions, getSession, updateSession, deleteSession,
  assignSpeakerToSession, registerAttendee, unregisterAttendee, listRegistrations,
  CreateSessionSchema, UpdateSessionSchema,
} from './sessions';
import { getCalendar, exportIcal } from './calendar';
import { publishDomainEvent } from './event-publisher';
import { startSession, endSession } from './sessions';
import {
  buildScheduleGrid, moveSession, bulkSchedule, proposeSchedule,
  MoveSessionSchema, BulkScheduleSchema, ScheduleQuerySchema,
} from './schedule-builder';

// Set up the DynamoDB and EventBridge clients
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});
const eventBridgeClient = new EventBridgeClient({});


// Gets the logged-in user's ID from the JWT token in the request
function getUserIdFromEvent(event: any): string {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  return claims?.sub || claims?.['cognito:username'];
}

// Builds a standard HTTP response with the correct headers
function createResponse(statusCode: number, body: any): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
    body: JSON.stringify(body),
  };
}

// Main Lambda handler — this is the entry point called by API Gateway.
// It reads the HTTP method and path to figure out which function to call.
export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const userId = getUserIdFromEvent(event);
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    // ── Track routes ──
    if (path.match(/\/api\/v1\/events\/[\w-]+\/tracks$/) && method === 'GET') {
      const eventId = path.split('/')[4];
      const tracks = await listTracks(docClient, eventId);
      return createResponse(200, { items: tracks });
    }

    if (path.match(/\/api\/v1\/events\/[\w-]+\/tracks$/) && method === 'POST') {
      const eventId = path.split('/')[4];
      const body = JSON.parse(event.body || '{}');
      const validated = CreateTrackSchema.parse(body);
      const track = await createTrack(docClient, eventBridgeClient, eventId, validated);
      return createResponse(201, track);
    }

    if (path.match(/\/api\/v1\/tracks\/[\w-]+$/) && method === 'PUT') {
      const trackId = path.split('/').pop()!;
      const body = JSON.parse(event.body || '{}');
      const validated = UpdateTrackSchema.parse(body);
      const track = await updateTrack(docClient, eventBridgeClient, trackId, validated);
      return createResponse(200, track);
    }

    if (path.match(/\/api\/v1\/tracks\/[\w-]+$/) && method === 'DELETE') {
      const trackId = path.split('/').pop()!;
      await deleteTrack(docClient, eventBridgeClient, trackId);
      return createResponse(200, { message: 'Track deleted successfully' });
    }

    // ── Speaker routes ──
    if (path.match(/\/api\/v1\/events\/[\w-]+\/speakers$/) && method === 'GET') {
      const eventId = path.split('/')[4];
      const speakers = await listSpeakers(docClient, eventId);
      return createResponse(200, { items: speakers });
    }

    if (path.match(/\/api\/v1\/events\/[\w-]+\/speakers$/) && method === 'POST') {
      const eventId = path.split('/')[4];
      const body = JSON.parse(event.body || '{}');
      const validated = CreateSpeakerSchema.parse(body);
      const speaker = await createSpeaker(docClient, eventBridgeClient, eventId, validated);
      return createResponse(201, speaker);
    }

    if (path.match(/\/api\/v1\/speakers\/[\w-]+$/) && method === 'GET') {
      const speakerId = path.split('/').pop()!;
      const speaker = await getSpeaker(docClient, speakerId);
      if (!speaker) return createResponse(404, { error: 'Speaker not found' });
      return createResponse(200, speaker);
    }

    if (path.match(/\/api\/v1\/speakers\/[\w-]+$/) && method === 'PUT') {
      const speakerId = path.split('/').pop()!;
      const body = JSON.parse(event.body || '{}');
      const validated = UpdateSpeakerSchema.parse(body);
      const speaker = await updateSpeaker(docClient, eventBridgeClient, speakerId, validated);
      return createResponse(200, speaker);
    }

    if (path.match(/\/api\/v1\/speakers\/[\w-]+\/link-user$/) && method === 'POST') {
      const speakerId = path.split('/')[4];
      const body = JSON.parse(event.body || '{}');
      const validated = LinkUserSchema.parse(body);
      const speaker = await linkUserToSpeaker(docClient, eventBridgeClient, speakerId, validated);
      return createResponse(200, speaker);
    }

    // ── Session routes ──
    if (path.match(/\/api\/v1\/events\/[\w-]+\/sessions$/) && method === 'GET') {
      const eventId = path.split('/')[4];
      const { trackId, status, speakerId } = event.queryStringParameters || {};
      const sessions = await listSessions(docClient, eventId, { trackId, status, speakerId });
      return createResponse(200, { items: sessions });
    }

    if (path.match(/\/api\/v1\/events\/[\w-]+\/sessions$/) && method === 'POST') {
      const eventId = path.split('/')[4];
      const body = JSON.parse(event.body || '{}');
      const validated = CreateSessionSchema.parse(body);
      const session = await createSession(docClient, eventBridgeClient, eventId, validated);
      return createResponse(201, session);
    }

    if (path.match(/\/api\/v1\/sessions\/[\w-]+$/) && method === 'GET') {
      const sessionId = path.split('/').pop()!;
      const session = await getSession(docClient, sessionId);
      if (!session) return createResponse(404, { error: 'Session not found' });
      return createResponse(200, session);
    }

    if (path.match(/\/api\/v1\/sessions\/[\w-]+$/) && method === 'PUT') {
      const sessionId = path.split('/').pop()!;
      const body = JSON.parse(event.body || '{}');
      const validated = UpdateSessionSchema.parse(body);
      const session = await updateSession(docClient, eventBridgeClient, sessionId, validated);
      return createResponse(200, session);
    }

    if (path.match(/\/api\/v1\/sessions\/[\w-]+$/) && method === 'DELETE') {
      const sessionId = path.split('/').pop()!;
      await deleteSession(docClient, eventBridgeClient, sessionId);
      return createResponse(200, { message: 'Session cancelled successfully' });
    }

    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/register$/) && method === 'POST') {
      const sessionId = path.split('/')[4];
      const registration = await registerAttendee(docClient, eventBridgeClient, sessionId, userId);
      return createResponse(201, registration);
    }

    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/register$/) && method === 'DELETE') {
      const sessionId = path.split('/')[4];
      await unregisterAttendee(docClient, eventBridgeClient, sessionId, userId);
      return createResponse(200, { message: 'Unregistered successfully' });
    }

    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/registrations$/) && method === 'GET') {
      const sessionId = path.split('/')[4];
      const registrations = await listRegistrations(docClient, sessionId);
      return createResponse(200, { items: registrations });
    }

    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/speakers\/[\w-]+$/) && method === 'POST') {
      const parts = path.split('/');
      const sessionId = parts[4];
      const speakerId = parts[6];
      const session = await assignSpeakerToSession(docClient, eventBridgeClient, sessionId, speakerId);
      return createResponse(200, session);
    }

    // ── Calendar route ──
    if (path.match(/\/api\/v1\/events\/[\w-]+\/calendar$/) && method === 'GET') {
      const eventId = path.split('/')[4];
      const timezone = event.queryStringParameters?.timezone;
      const calendar = await getCalendar(docClient, eventId, timezone);
      return createResponse(200, calendar);
    }

    // GET /api/v1/events/:id/calendar.ics
    // Downloads the full event schedule as an iCal (.ics) file.
    // Query params: timezone, sessionIds (comma-separated), calendarName.
    if (path.match(/\/api\/v1\/events\/[\w-]+\/calendar\.ics$/) && method === 'GET') {
      const eventId     = path.split('/')[4];
      const timezone    = event.queryStringParameters?.timezone;
      const calName     = event.queryStringParameters?.calendarName;
      const rawIds      = event.queryStringParameters?.sessionIds;
      const sessionIds  = rawIds ? rawIds.split(',').map((s) => s.trim()) : undefined;

      const ics = await exportIcal(docClient, eventId, {
        timezone,
        calendarName: calName,
        sessionIds,
      });

      return {
        statusCode: 200,
        headers: {
          'Content-Type':        'text/calendar; charset=utf-8',
          'Content-Disposition': `attachment; filename="event-${eventId}.ics"`,
        },
        body: ics,
      };
    }

    // PATCH /api/v1/sessions/:id/start
    // Transitions a session from SCHEDULED → LIVE (domain model start() method).
    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/start$/) && method === 'PATCH') {
      const sessionId = path.split('/')[4];
      const session   = await startSession(docClient, eventBridgeClient, sessionId);
      return createResponse(200, session);
    }

    // PATCH /api/v1/sessions/:id/end
    // Transitions a session from LIVE → ENDED (domain model end() method).
    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/end$/) && method === 'PATCH') {
      const sessionId = path.split('/')[4];
      const session   = await endSession(docClient, eventBridgeClient, sessionId);
      return createResponse(200, session);
    }

    // ── Schedule Builder routes ──

    // GET /api/v1/events/:id/schedule
    // Returns the full grid for a single day. Query params: date, timezone, startHour, endHour, slotMinutes.
    if (path.match(/\/api\/v1\/events\/[\w-]+\/schedule$/) && method === 'GET') {
      const eventId = path.split('/')[4];
      const queryParams = ScheduleQuerySchema.parse(event.queryStringParameters || {});

      // Fetch tracks so we can build the grid columns
      const { listTracks: lt } = await import('./tracks');
      const tracks = await lt(docClient, eventId);

      const grid = await buildScheduleGrid(docClient, eventId, tracks, queryParams);
      return createResponse(200, grid);
    }

    // PATCH /api/v1/sessions/:id/move
    // Moves a session to a new time slot (and optionally a new track).
    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/move$/) && method === 'PATCH') {
      const sessionId = path.split('/')[4];
      const body = JSON.parse(event.body || '{}');
      const validated = MoveSessionSchema.parse(body);
      const result = await moveSession(docClient, eventBridgeClient, sessionId, validated);
      const status = result.success ? 200 : 409;
      return createResponse(status, result);
    }

    // POST /api/v1/events/:id/schedule/bulk
    // Applies multiple session moves in one call. Supports partial success.
    if (path.match(/\/api\/v1\/events\/[\w-]+\/schedule\/bulk$/) && method === 'POST') {
      const body = JSON.parse(event.body || '{}');
      const validated = BulkScheduleSchema.parse(body);
      const result = await bulkSchedule(docClient, eventBridgeClient, validated);
      return createResponse(200, result);
    }

    // POST /api/v1/events/:id/schedule/propose
    // Generates a conflict-free schedule proposal for a list of unscheduled sessions.
    // Does NOT write to DynamoDB — returns proposals for the client to review and confirm.
    if (path.match(/\/api\/v1\/events\/[\w-]+\/schedule\/propose$/) && method === 'POST') {
      const eventId = path.split('/')[4];
      const body = JSON.parse(event.body || '{}');
      const { sessionIds, date, timezone = 'UTC', startHour = 8, endHour = 20 } = body;

      if (!Array.isArray(sessionIds) || sessionIds.length === 0) {
        return createResponse(400, { error: 'sessionIds must be a non-empty array' });
      }

      const { listTracks: lt } = await import('./tracks');
      const tracks = await lt(docClient, eventId);

      const result = await proposeSchedule(docClient, eventId, sessionIds, tracks, {
        date, timezone, startHour, endHour,
      });
      return createResponse(200, result);
    }

    // ── Timezone utility route ──

    // GET /api/v1/sessions/:id/timeslot?timezone=Asia/Manila
    // Returns a session's time slot converted to the requested display timezone, with a formatted label.
    if (path.match(/\/api\/v1\/sessions\/[\w-]+\/timeslot$/) && method === 'GET') {
      const sessionId = path.split('/')[4];
      const tz = event.queryStringParameters?.timezone ?? 'UTC';
      const session = await getSession(docClient, sessionId);
      if (!session) return createResponse(404, { error: 'Session not found' });

      const { toTimezone, format, formatDuration, isValidTimezone } = await import('./timezone-converter');
      if (!isValidTimezone(tz)) {
        return createResponse(400, { error: `Invalid timezone: ${tz}` });
      }

      const converted = toTimezone(session.timeSlot, tz);
      return createResponse(200, {
        original:  session.timeSlot,
        converted,
        formatted: format(converted, { locale: 'en-US', showTimezone: true }),
        duration:  formatDuration(session.timeSlot),
      });
    }

    return createResponse(404, { error: 'Route not found' });

  } catch (error: any) {
    console.error('Scheduling handler error:', error);

    if (error instanceof z.ZodError) {
      return createResponse(400, { error: 'Validation error', details: error.issues });
    }

    if (error.statusCode === 409) {
      return createResponse(409, { error: error.message, conflicts: error.conflicts });
    }

    if (error.message?.includes('not found') || error.message?.includes('Not found')) {
      return createResponse(404, { error: error.message });
    }

    if (
      error.message?.includes('already registered') ||
      error.message?.includes('Cannot') ||
      error.message?.includes('must be after')
    ) {
      return createResponse(400, { error: error.message });
    }

    if (error.name === 'ConditionalCheckFailedException') {
      return createResponse(409, { error: 'Resource already exists' });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};