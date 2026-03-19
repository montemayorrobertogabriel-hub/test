// src/handlers/scheduling/sessions.ts
// This file handles all session-related operations for the scheduling domain.
// A session is a single talk, workshop, panel, or event on the schedule.

import { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { ulid } from 'ulid';
import { z } from 'zod';
import { publishDomainEvent } from './event-publisher';
import { validateSessionSlot, checkSpeakerConflict } from './conflict-detector';
import { getSpeaker } from './speakers';

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;

// Session types supported by the platform
export enum SessionType {
  KEYNOTE = 'KEYNOTE',
  PRESENTATION = 'PRESENTATION',
  PANEL = 'PANEL',
  WORKSHOP = 'WORKSHOP',
  DEMO = 'DEMO',
  NETWORKING = 'NETWORKING',
  QA = 'QA',
}

// Possible states a session can be in during its lifecycle
export enum SessionStatus {
  DRAFT = 'DRAFT',
  SCHEDULED = 'SCHEDULED',
  LIVE = 'LIVE',
  ENDED = 'ENDED',
  CANCELLED = 'CANCELLED',
}

// Possible states for an attendee's registration on a session
export enum RegistrationStatus {
  REGISTERED = 'REGISTERED',
  WAITLISTED = 'WAITLISTED',
  CANCELLED = 'CANCELLED',
}

// A time slot defines when a session starts and ends
export interface TimeSlot {
  startTime: string;
  endTime: string;
  timezone: string;
}

// Config for the session stream (recording, chat, etc.)
export interface StreamConfig {
  streamUrl?: string;
  recordingEnabled: boolean;
  chatEnabled: boolean;
}

// A session is a single talk, workshop, or event on the schedule
export interface Session {
  sessionId: string;
  eventId: string;
  trackId?: string;
  title: string;
  description?: string;
  sessionType: SessionType;
  timeSlot: TimeSlot;
  speakers: string[];
  moderators: string[];
  capacity?: number;
  streamConfig: StreamConfig;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
}

// A registration links a user to a session they want to attend
export interface SessionRegistration {
  registrationId: string;
  userId: string;
  sessionId: string;
  eventId: string;
  status: RegistrationStatus;
  registeredAt: string;
  attendedAt?: string;
  reminderSent: boolean;
}

// Validation schemas — make sure request bodies have the right shape before saving
const TimeSlotSchema = z.object({
  startTime: z.string().datetime(),
  endTime: z.string().datetime(),
  timezone: z.string().min(1),
});

export const CreateSessionSchema = z.object({
  title: z.string().min(1).max(300),
  description: z.string().max(3000).optional(),
  sessionType: z.nativeEnum(SessionType),
  trackId: z.string().optional(),
  timeSlot: TimeSlotSchema,
  speakerIds: z.array(z.string()).optional(),
  moderatorIds: z.array(z.string()).optional(),
  capacity: z.number().int().positive().optional(),
  streamConfig: z.object({
    recordingEnabled: z.boolean().default(false),
    chatEnabled: z.boolean().default(true),
  }).optional(),
});

export const UpdateSessionSchema = CreateSessionSchema.partial();

// Creates a new session for an event.
// Runs conflict detection before saving to prevent double-booking.
export async function createSession(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  eventId: string,
  input: z.infer<typeof CreateSessionSchema>
): Promise<Session> {
  const now = new Date().toISOString();
  const sessionId = ulid();

  // Make sure the end time is after the start time
  const start = new Date(input.timeSlot.startTime).getTime();
  const end = new Date(input.timeSlot.endTime).getTime();
  if (end <= start) throw new Error('endTime must be after startTime');

  // Check for scheduling conflicts before saving
  const conflicts = await validateSessionSlot(
    docClient,
    input.speakerIds || [],
    input.trackId,
    input.timeSlot
  );
  if (conflicts.length > 0) {
    const error: any = new Error('Schedule conflict detected');
    error.conflicts = conflicts;
    error.statusCode = 409;
    throw error;
  }

  const session: Session = {
    sessionId,
    eventId,
    trackId: input.trackId,
    title: input.title,
    description: input.description,
    sessionType: input.sessionType,
    timeSlot: input.timeSlot,
    speakers: input.speakerIds || [],
    moderators: input.moderatorIds || [],
    capacity: input.capacity,
    streamConfig: input.streamConfig || { recordingEnabled: false, chatEnabled: true },
    status: SessionStatus.DRAFT,
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `EVENT#${eventId}`,
        SK: `SESSION#${sessionId}`,
        GSI1PK: `SESSION#${sessionId}`,
        GSI1SK: 'METADATA',
        GSI2PK: input.trackId ? `TRACK#${input.trackId}` : `EVENT#${eventId}`,
        GSI2SK: `SESSION#${input.timeSlot.startTime}#${sessionId}`,
        GSI3PK: `STATUS#${SessionStatus.DRAFT}`,
        GSI3SK: `EVENT#${eventId}#SESSION#${sessionId}`,
        entityType: 'SESSION',
        ...session,
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    })
  );

  // Add this session to each speaker's sessions list
  for (const speakerId of input.speakerIds || []) {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: `EVENT#${eventId}`, SK: `SPEAKER#${speakerId}` },
        UpdateExpression: 'SET sessions = list_append(if_not_exists(sessions, :empty), :sessionId)',
        ExpressionAttributeValues: { ':sessionId': [sessionId], ':empty': [] },
      })
    );
  }

  await publishDomainEvent(eventBridgeClient, 'SessionCreated', {
    sessionId, eventId, trackId: input.trackId, title: input.title,
    sessionType: input.sessionType, timeSlot: input.timeSlot,
    speakers: input.speakerIds || [], status: SessionStatus.DRAFT, createdAt: now,
  });

  return session;
}

// Returns all sessions for an event.
// Can be filtered by trackId, status, or speakerId.
export async function listSessions(
  docClient: DynamoDBDocumentClient,
  eventId: string,
  filters?: { trackId?: string; status?: string; speakerId?: string }
): Promise<Session[]> {
  let result;

  // If filtering by track, use GSI2 for a more efficient query
  if (filters?.trackId) {
    result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        IndexName: 'GSI2',
        KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :sk)',
        ExpressionAttributeValues: { ':pk': `TRACK#${filters.trackId}`, ':sk': 'SESSION#' },
      })
    );
  } else {
    result = await docClient.send(
      new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
        ExpressionAttributeValues: { ':pk': `EVENT#${eventId}`, ':sk': 'SESSION#' },
      })
    );
  }

  let sessions = (result.Items || []) as Session[];
  if (filters?.status) sessions = sessions.filter((s) => s.status === filters.status);
  if (filters?.speakerId) sessions = sessions.filter((s) => s.speakers.includes(filters.speakerId!));

  // Sort by start time, earliest first
  sessions.sort((a, b) =>
    new Date(a.timeSlot.startTime).getTime() - new Date(b.timeSlot.startTime).getTime()
  );

  return sessions;
}

// Gets a single session by its ID using GSI1
export async function getSession(
  docClient: DynamoDBDocumentClient,
  sessionId: string
): Promise<Session | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK = :sk',
      ExpressionAttributeValues: { ':pk': `SESSION#${sessionId}`, ':sk': 'METADATA' },
    })
  );
  return (result.Items?.[0] as Session) || null;
}

// Updates a session's details.
// Re-runs conflict detection if the time slot, speakers, or track changed.
export async function updateSession(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string,
  input: z.infer<typeof UpdateSessionSchema>
): Promise<Session> {
  const now = new Date().toISOString();
  const session = await getSession(docClient, sessionId);
  if (!session) throw new Error('Session not found');

  // Can't edit a session that already ended or was cancelled
  if (session.status === SessionStatus.ENDED || session.status === SessionStatus.CANCELLED) {
    throw new Error(`Cannot update a session with status ${session.status}`);
  }

  // Re-check for conflicts if anything time-related changed
  if (input.timeSlot || input.speakerIds || input.trackId) {
    const conflicts = await validateSessionSlot(
      docClient,
      input.speakerIds || session.speakers,
      input.trackId ?? session.trackId,
      input.timeSlot || session.timeSlot,
      sessionId
    );
    if (conflicts.length > 0) {
      const error: any = new Error('Schedule conflict detected');
      error.conflicts = conflicts;
      error.statusCode = 409;
      throw error;
    }
  }

  const updateExpressions: string[] = ['updatedAt = :updatedAt'];
  const expressionValues: any = { ':updatedAt': now };

  if (input.title !== undefined) { updateExpressions.push('title = :title'); expressionValues[':title'] = input.title; }
  if (input.description !== undefined) { updateExpressions.push('description = :description'); expressionValues[':description'] = input.description; }
  if (input.sessionType !== undefined) { updateExpressions.push('sessionType = :sessionType'); expressionValues[':sessionType'] = input.sessionType; }
  if (input.timeSlot !== undefined) { updateExpressions.push('timeSlot = :timeSlot'); expressionValues[':timeSlot'] = input.timeSlot; }
  if (input.speakerIds !== undefined) { updateExpressions.push('speakers = :speakers'); expressionValues[':speakers'] = input.speakerIds; }
  if (input.moderatorIds !== undefined) { updateExpressions.push('moderators = :moderators'); expressionValues[':moderators'] = input.moderatorIds; }
  if (input.capacity !== undefined) { updateExpressions.push('capacity = :capacity'); expressionValues[':capacity'] = input.capacity; }
  if (input.trackId !== undefined) { updateExpressions.push('trackId = :trackId'); expressionValues[':trackId'] = input.trackId; }
  if (input.streamConfig !== undefined) { updateExpressions.push('streamConfig = :streamConfig'); expressionValues[':streamConfig'] = input.streamConfig; }

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `EVENT#${session.eventId}`, SK: `SESSION#${sessionId}` },
      UpdateExpression: `SET ${updateExpressions.join(', ')}`,
      ExpressionAttributeValues: expressionValues,
    })
  );

  await publishDomainEvent(eventBridgeClient, 'SessionUpdated', {
    sessionId, eventId: session.eventId, updatedFields: Object.keys(input), updatedAt: now,
  });

  return { ...session, ...input, updatedAt: now };
}

// Cancels a session (soft delete — we keep the record but mark it CANCELLED).
// Cannot cancel a session that is currently live.
export async function deleteSession(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string
): Promise<void> {
  const session = await getSession(docClient, sessionId);
  if (!session) throw new Error('Session not found');

  if (session.status === SessionStatus.LIVE) {
    throw new Error('Cannot cancel a session that is currently live');
  }

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `EVENT#${session.eventId}`, SK: `SESSION#${sessionId}` },
      UpdateExpression: 'SET #status = :status, updatedAt = :updatedAt',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':status': SessionStatus.CANCELLED, ':updatedAt': new Date().toISOString() },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'SessionCancelled', {
    sessionId, eventId: session.eventId, cancelledAt: new Date().toISOString(),
  });
}

// Adds a speaker to an existing session.
// Checks for conflicts before assigning.
export async function assignSpeakerToSession(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string,
  speakerId: string
): Promise<Session> {
  const session = await getSession(docClient, sessionId);
  if (!session) throw new Error('Session not found');

  const speaker = await getSpeaker(docClient, speakerId);
  if (!speaker) throw new Error('Speaker not found');

  if (session.speakers.includes(speakerId)) {
    throw new Error('Speaker is already assigned to this session');
  }

  const conflict = await checkSpeakerConflict(docClient, speakerId, session.timeSlot, sessionId);
  if (conflict) {
    const error: any = new Error('Speaker conflict detected');
    error.conflicts = [conflict];
    error.statusCode = 409;
    throw error;
  }

  const now = new Date().toISOString();
  const updatedSpeakers = [...session.speakers, speakerId];

  // Update the session's speaker list
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `EVENT#${session.eventId}`, SK: `SESSION#${sessionId}` },
      UpdateExpression: 'SET speakers = :speakers, updatedAt = :updatedAt',
      ExpressionAttributeValues: { ':speakers': updatedSpeakers, ':updatedAt': now },
    })
  );

  // Also update the speaker's own sessions list
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `EVENT#${session.eventId}`, SK: `SPEAKER#${speakerId}` },
      UpdateExpression: 'SET sessions = list_append(if_not_exists(sessions, :empty), :sessionId)',
      ExpressionAttributeValues: { ':sessionId': [sessionId], ':empty': [] },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'SpeakerAssigned', {
    sessionId, speakerId, eventId: session.eventId, assignedAt: now,
  });

  return { ...session, speakers: updatedSpeakers, updatedAt: now };
}

// Registers a user for a session.
// If the session is at capacity, the user is added to the waitlist instead.
export async function registerAttendee(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string,
  userId: string
): Promise<SessionRegistration> {
  const now = new Date().toISOString();
  const registrationId = ulid();

  const session = await getSession(docClient, sessionId);
  if (!session) throw new Error('Session not found');

  if (session.status === SessionStatus.CANCELLED || session.status === SessionStatus.ENDED) {
    throw new Error(`Cannot register for a session with status ${session.status}`);
  }

  // Check if the user is already registered
  const existing = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: `SESSION#${sessionId}`, SK: `REGISTRATION#${userId}` },
    })
  );

  if (existing.Item && existing.Item.status !== RegistrationStatus.CANCELLED) {
    throw new Error('User is already registered for this session');
  }

  // Count how many people are currently registered (not waitlisted)
  const registrationsResult = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      FilterExpression: '#status = :status',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':pk': `SESSION#${sessionId}`,
        ':sk': 'REGISTRATION#',
        ':status': RegistrationStatus.REGISTERED,
      },
    })
  );

  const currentCount = registrationsResult.Items?.length || 0;
  const isWaitlisted = session.capacity !== undefined && currentCount >= session.capacity;

  const registration: SessionRegistration = {
    registrationId, userId, sessionId,
    eventId: session.eventId,
    status: isWaitlisted ? RegistrationStatus.WAITLISTED : RegistrationStatus.REGISTERED,
    registeredAt: now,
    reminderSent: false,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `SESSION#${sessionId}`,
        SK: `REGISTRATION#${userId}`,
        GSI1PK: `USER#${userId}`,
        GSI1SK: `REGISTRATION#${sessionId}`,
        entityType: 'SESSIONREGISTRATION',
        ...registration,
      },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'AttendeeRegistered', {
    registrationId, sessionId, userId, eventId: session.eventId,
    status: registration.status, registeredAt: now,
  });

  return registration;
}

// Cancels a user's registration for a session.
// If someone was waitlisted, they automatically get promoted to registered.
export async function unregisterAttendee(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string,
  userId: string
): Promise<void> {
  const now = new Date().toISOString();

  const existing = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: `SESSION#${sessionId}`, SK: `REGISTRATION#${userId}` },
    })
  );

  if (!existing.Item || existing.Item.status === RegistrationStatus.CANCELLED) {
    throw new Error('Registration not found');
  }

  // Cancel the user's registration
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `SESSION#${sessionId}`, SK: `REGISTRATION#${userId}` },
      UpdateExpression: 'SET #status = :status, cancelledAt = :cancelledAt',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: { ':status': RegistrationStatus.CANCELLED, ':cancelledAt': now },
    })
  );

  // Promote the first waitlisted person to registered now that a seat opened up
  const waitlistResult = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      FilterExpression: '#status = :status',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':pk': `SESSION#${sessionId}`,
        ':sk': 'REGISTRATION#',
        ':status': RegistrationStatus.WAITLISTED,
      },
      Limit: 1,
    })
  );

  const nextInLine = waitlistResult.Items?.[0];
  if (nextInLine) {
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: { PK: `SESSION#${sessionId}`, SK: `REGISTRATION#${nextInLine.userId}` },
        UpdateExpression: 'SET #status = :status, promotedAt = :promotedAt',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':status': RegistrationStatus.REGISTERED, ':promotedAt': now },
      })
    );

    await publishDomainEvent(eventBridgeClient, 'AttendeePromotedFromWaitlist', {
      sessionId, userId: nextInLine.userId, promotedAt: now,
    });
  }

  await publishDomainEvent(eventBridgeClient, 'AttendeeUnregistered', { sessionId, userId, cancelledAt: now });
}

// Returns all registrations for a session (both registered and waitlisted)
export async function listRegistrations(
  docClient: DynamoDBDocumentClient,
  sessionId: string
): Promise<SessionRegistration[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: { ':pk': `SESSION#${sessionId}`, ':sk': 'REGISTRATION#' },
    })
  );
  return (result.Items || []) as SessionRegistration[];
}

// getCalendar has been moved to calendar.ts

// Transitions a session from SCHEDULED → LIVE (the domain model's start() method).
// Cannot start a session that is already live, ended, or cancelled.
export async function startSession(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string
): Promise<Session> {
  const now = new Date().toISOString();
  const session = await getSession(docClient, sessionId);
  if (!session) throw new Error('Session not found');

  if (session.status === SessionStatus.LIVE) {
    throw new Error('Session is already live');
  }
  if (session.status === SessionStatus.ENDED) {
    throw new Error('Cannot start a session that has already ended');
  }
  if (session.status === SessionStatus.CANCELLED) {
    throw new Error('Cannot start a cancelled session');
  }

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `EVENT#${session.eventId}`, SK: `SESSION#${sessionId}` },
      UpdateExpression:
        'SET #status = :live, GSI3PK = :gsi3pk, startedAt = :startedAt, updatedAt = :updatedAt',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':live':      SessionStatus.LIVE,
        ':gsi3pk':    `STATUS#${SessionStatus.LIVE}`,
        ':startedAt': now,
        ':updatedAt': now,
      },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'SessionStarted', {
    sessionId,
    eventId:   session.eventId,
    startedAt: now,
  });

  return { ...session, status: SessionStatus.LIVE, updatedAt: now };
}

// Transitions a session from LIVE → ENDED (the domain model's end() method).
// Cannot end a session that is not currently live.
export async function endSession(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string
): Promise<Session> {
  const now = new Date().toISOString();
  const session = await getSession(docClient, sessionId);
  if (!session) throw new Error('Session not found');

  if (session.status !== SessionStatus.LIVE) {
    throw new Error(`Cannot end a session with status ${session.status} — session must be LIVE`);
  }

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `EVENT#${session.eventId}`, SK: `SESSION#${sessionId}` },
      UpdateExpression:
        'SET #status = :ended, GSI3PK = :gsi3pk, endedAt = :endedAt, updatedAt = :updatedAt',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':ended':     SessionStatus.ENDED,
        ':gsi3pk':    `STATUS#${SessionStatus.ENDED}`,
        ':endedAt':   now,
        ':updatedAt': now,
      },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'SessionEnded', {
    sessionId,
    eventId: session.eventId,
    endedAt: now,
  });

  return { ...session, status: SessionStatus.ENDED, updatedAt: now };
}