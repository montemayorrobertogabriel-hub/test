// src/handlers/scheduling/__tests__/sessions.test.ts
// Unit tests for the sessions module.
// Covers session CRUD, conflict detection, registration, waitlist promotion, and calendar.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import 'aws-sdk-client-mock-jest';
import { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';

import {
    createSession, listSessions, getSession, updateSession, deleteSession,
    registerAttendee, unregisterAttendee,
    getCalendar, SessionStatus, RegistrationStatus, SessionType,
} from '../sessions';

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const eventBridgeClient = new EventBridgeClient({});

process.env.MAIN_TABLE_NAME = 'test-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'test-event-bus';

beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
});

// Reusable fake session to avoid repeating the same object in every test
const fakeSession = {
    sessionId: 'session-1',
    eventId: 'event-123',
    title: 'Intro to AWS',
    sessionType: SessionType.PRESENTATION,
    status: SessionStatus.SCHEDULED,
    speakers: ['speaker-1'],
    moderators: [],
    timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' },
    streamConfig: { recordingEnabled: false, chatEnabled: true },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
};

// ─────────────────────────────────────────────
// createSession
// ─────────────────────────────────────────────
describe('createSession', () => {
    it('should create a session when no conflicts exist', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [] });
        ddbMock.on(PutCommand).resolves({});
        ddbMock.on(UpdateCommand).resolves({});
        ebMock.on(PutEventsCommand).resolves({});

        const result = await createSession(docClient, eventBridgeClient, 'event-123', {
            title: 'Intro to AWS',
            sessionType: SessionType.PRESENTATION,
            timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' },
            speakerIds: ['speaker-1'],
        });

        expect(result.title).toBe('Intro to AWS');
        expect(result.sessionId).toBeDefined();
        expect(result.status).toBe(SessionStatus.DRAFT);
        expect(result.speakers).toContain('speaker-1');
    });

    it('should throw a conflict error when speaker is double-booked', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [{
                sessionId: 'session-existing',
                title: 'Existing Session',
                status: SessionStatus.SCHEDULED,
                timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' },
            }],
        });

        await expect(
            createSession(docClient, eventBridgeClient, 'event-123', {
                title: 'New Session',
                sessionType: SessionType.PRESENTATION,
                timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' },
                speakerIds: ['speaker-1'],
            })
        ).rejects.toThrow('Schedule conflict detected');
    });

    it('should throw if endTime is before startTime', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [] });

        await expect(
            createSession(docClient, eventBridgeClient, 'event-123', {
                title: 'Bad Session',
                sessionType: SessionType.PRESENTATION,
                timeSlot: { startTime: '2026-04-01T11:00:00Z', endTime: '2026-04-01T10:00:00Z', timezone: 'UTC' },
            })
        ).rejects.toThrow('endTime must be after startTime');
    });

    it('should publish a SessionCreated domain event', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [] });
        ddbMock.on(PutCommand).resolves({});
        ddbMock.on(UpdateCommand).resolves({});
        ebMock.on(PutEventsCommand).resolves({});

        await createSession(docClient, eventBridgeClient, 'event-123', {
            title: 'New Session',
            sessionType: SessionType.KEYNOTE,
            timeSlot: { startTime: '2026-04-01T09:00:00Z', endTime: '2026-04-01T10:00:00Z', timezone: 'UTC' },
        });

        expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
            Entries: expect.arrayContaining([
                expect.objectContaining({ DetailType: 'SessionCreated' }),
            ]),
        });
    });
});

// ─────────────────────────────────────────────
// listSessions
// ─────────────────────────────────────────────
describe('listSessions', () => {
    it('should return all sessions for an event sorted by start time', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [
                { ...fakeSession, sessionId: 'session-2', timeSlot: { startTime: '2026-04-01T14:00:00Z', endTime: '2026-04-01T15:00:00Z', timezone: 'UTC' } },
                { ...fakeSession, sessionId: 'session-1', timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' } },
            ],
        });

        const result = await listSessions(docClient, 'event-123');

        expect(result[0].sessionId).toBe('session-1');
        expect(result[1].sessionId).toBe('session-2');
    });

    it('should filter sessions by status', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [
                { ...fakeSession, sessionId: 'session-1', status: SessionStatus.SCHEDULED },
                { ...fakeSession, sessionId: 'session-2', status: SessionStatus.CANCELLED },
            ],
        });

        const result = await listSessions(docClient, 'event-123', { status: SessionStatus.SCHEDULED });

        expect(result).toHaveLength(1);
        expect(result[0].sessionId).toBe('session-1');
    });

    it('should filter sessions by speakerId', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [
                { ...fakeSession, sessionId: 'session-1', speakers: ['speaker-1'] },
                { ...fakeSession, sessionId: 'session-2', speakers: ['speaker-2'] },
            ],
        });

        const result = await listSessions(docClient, 'event-123', { speakerId: 'speaker-1' });

        expect(result).toHaveLength(1);
        expect(result[0].sessionId).toBe('session-1');
    });
});

// ─────────────────────────────────────────────
// getSession
// ─────────────────────────────────────────────
describe('getSession', () => {
    it('should return a session when found', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [fakeSession] });

        const result = await getSession(docClient, 'session-1');

        expect(result).not.toBeNull();
        expect(result?.sessionId).toBe('session-1');
    });

    it('should return null when session is not found', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [] });

        const result = await getSession(docClient, 'nonexistent-session');

        expect(result).toBeNull();
    });
});

// ─────────────────────────────────────────────
// updateSession
// ─────────────────────────────────────────────
describe('updateSession', () => {
    it('should update a session and return the updated data', async () => {
        ddbMock
            .on(QueryCommand).resolves({ Items: [fakeSession] })
            .on(UpdateCommand).resolves({});
        ebMock.on(PutEventsCommand).resolves({});

        const result = await updateSession(docClient, eventBridgeClient, 'session-1', { title: 'Updated Title' });

        expect(result.title).toBe('Updated Title');
        expect(result.sessionId).toBe('session-1');
    });

    it('should throw if session does not exist', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [] });

        await expect(
            updateSession(docClient, eventBridgeClient, 'nonexistent', { title: 'New Title' })
        ).rejects.toThrow('Session not found');
    });

    it('should throw if session is already ended', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [{ ...fakeSession, status: SessionStatus.ENDED }],
        });

        await expect(
            updateSession(docClient, eventBridgeClient, 'session-1', { title: 'New Title' })
        ).rejects.toThrow('Cannot update a session with status ENDED');
    });

    it('should throw if session is already cancelled', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [{ ...fakeSession, status: SessionStatus.CANCELLED }],
        });

        await expect(
            updateSession(docClient, eventBridgeClient, 'session-1', { title: 'New Title' })
        ).rejects.toThrow('Cannot update a session with status CANCELLED');
    });
});

// ─────────────────────────────────────────────
// deleteSession (cancel)
// ─────────────────────────────────────────────
describe('deleteSession', () => {
    it('should cancel a scheduled session', async () => {
        ddbMock
            .on(QueryCommand).resolves({ Items: [fakeSession] })
            .on(UpdateCommand).resolves({});
        ebMock.on(PutEventsCommand).resolves({});

        await expect(deleteSession(docClient, eventBridgeClient, 'session-1')).resolves.not.toThrow();
        expect(ddbMock).toHaveReceivedCommandTimes(UpdateCommand, 1);
    });

    it('should throw if session is currently live', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [{ ...fakeSession, status: SessionStatus.LIVE }],
        });

        await expect(
            deleteSession(docClient, eventBridgeClient, 'session-1')
        ).rejects.toThrow('Cannot cancel a session that is currently live');
    });

    it('should publish a SessionCancelled domain event', async () => {
        ddbMock
            .on(QueryCommand).resolves({ Items: [fakeSession] })
            .on(UpdateCommand).resolves({});
        ebMock.on(PutEventsCommand).resolves({});

        await deleteSession(docClient, eventBridgeClient, 'session-1');

        expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
            Entries: expect.arrayContaining([
                expect.objectContaining({ DetailType: 'SessionCancelled' }),
            ]),
        });
    });
});

// ─────────────────────────────────────────────
// registerAttendee
// ─────────────────────────────────────────────
describe('registerAttendee', () => {
    it('should register a user when session has capacity', async () => {
        // Call order: 1) getSession (QueryCommand), 2) check existing registration (GetCommand), 3) count registered (QueryCommand)
        ddbMock
            .on(QueryCommand)
            .resolvesOnce({ Items: [{ ...fakeSession, capacity: 10 }] })  // 1st QueryCommand: getSession
            .resolvesOnce({ Items: [] });                                  // 2nd QueryCommand: count registered = 0
        ddbMock.on(GetCommand).resolves({ Item: undefined });             // GetCommand: no existing registration
        ddbMock.on(PutCommand).resolves({});
        ebMock.on(PutEventsCommand).resolves({});

        const result = await registerAttendee(docClient, eventBridgeClient, 'session-1', 'user-abc');

        expect(result.status).toBe(RegistrationStatus.REGISTERED);
        expect(result.userId).toBe('user-abc');
    });

    it('should add user to waitlist when session is at capacity', async () => {
        // Call order: 1) getSession (QueryCommand), 2) check existing registration (GetCommand), 3) count registered (QueryCommand)
        ddbMock
            .on(QueryCommand)
            .resolvesOnce({ Items: [{ ...fakeSession, capacity: 1 }] })          // 1st QueryCommand: getSession
            .resolvesOnce({ Items: [{ userId: 'other-user' }] });                 // 2nd QueryCommand: 1 registered = full
        ddbMock.on(GetCommand).resolves({ Item: undefined });                    // GetCommand: no existing registration
        ddbMock.on(PutCommand).resolves({});
        ebMock.on(PutEventsCommand).resolves({});

        const result = await registerAttendee(docClient, eventBridgeClient, 'session-1', 'user-abc');

        expect(result.status).toBe(RegistrationStatus.WAITLISTED);
    });

    it('should throw if user is already registered', async () => {
        ddbMock
            .on(QueryCommand).resolves({ Items: [fakeSession] })
            .on(GetCommand).resolves({ Item: { status: RegistrationStatus.REGISTERED } });

        await expect(
            registerAttendee(docClient, eventBridgeClient, 'session-1', 'user-abc')
        ).rejects.toThrow('User is already registered for this session');
    });

    it('should throw if session is cancelled', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [{ ...fakeSession, status: SessionStatus.CANCELLED }],
        });

        await expect(
            registerAttendee(docClient, eventBridgeClient, 'session-1', 'user-abc')
        ).rejects.toThrow('Cannot register for a session with status CANCELLED');
    });
});

// ─────────────────────────────────────────────
// unregisterAttendee
// ─────────────────────────────────────────────
describe('unregisterAttendee', () => {
    it('should cancel a registration successfully', async () => {
        ddbMock
            .on(GetCommand).resolves({ Item: { status: RegistrationStatus.REGISTERED, userId: 'user-abc' } })
            .on(UpdateCommand).resolves({})
            .on(QueryCommand).resolves({ Items: [] });
        ebMock.on(PutEventsCommand).resolves({});

        await expect(
            unregisterAttendee(docClient, eventBridgeClient, 'session-1', 'user-abc')
        ).resolves.not.toThrow();
    });

    it('should promote the first waitlisted user when a seat opens up', async () => {
        ddbMock
            .on(GetCommand).resolves({ Item: { status: RegistrationStatus.REGISTERED, userId: 'user-abc' } })
            .on(UpdateCommand).resolves({})
            .on(QueryCommand).resolves({ Items: [{ userId: 'waitlisted-user' }] });
        ebMock.on(PutEventsCommand).resolves({});

        await unregisterAttendee(docClient, eventBridgeClient, 'session-1', 'user-abc');

        expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
            Entries: expect.arrayContaining([
                expect.objectContaining({ DetailType: 'AttendeePromotedFromWaitlist' }),
            ]),
        });
    });

    it('should throw if registration is not found', async () => {
        ddbMock.on(GetCommand).resolves({ Item: undefined });

        await expect(
            unregisterAttendee(docClient, eventBridgeClient, 'session-1', 'user-abc')
        ).rejects.toThrow('Registration not found');
    });
});

// ─────────────────────────────────────────────
// getCalendar
// ─────────────────────────────────────────────
describe('getCalendar', () => {
    it('should return sessions grouped by day', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [
                { ...fakeSession, sessionId: 'session-1', timeSlot: { startTime: '2026-04-01T09:00:00Z', endTime: '2026-04-01T10:00:00Z', timezone: 'UTC' } },
                { ...fakeSession, sessionId: 'session-2', timeSlot: { startTime: '2026-04-01T14:00:00Z', endTime: '2026-04-01T15:00:00Z', timezone: 'UTC' } },
                { ...fakeSession, sessionId: 'session-3', timeSlot: { startTime: '2026-04-02T09:00:00Z', endTime: '2026-04-02T10:00:00Z', timezone: 'UTC' } },
            ],
        });

        const result = await getCalendar(docClient, 'event-123');

        expect(result.days).toHaveLength(2);
        expect(result.days[0].date).toBe('2026-04-01');
        expect(result.days[0].sessionCount).toBe(2);
        expect(result.days[1].date).toBe('2026-04-02');
        expect(result.days[1].sessionCount).toBe(1);
        expect(result.totalSessions).toBe(3);
    });

    it('should exclude cancelled sessions from the calendar', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [
                { ...fakeSession, sessionId: 'session-1', status: SessionStatus.SCHEDULED },
                { ...fakeSession, sessionId: 'session-2', status: SessionStatus.CANCELLED },
            ],
        });

        const result = await getCalendar(docClient, 'event-123');

        expect(result.totalSessions).toBe(1);
        expect(result.days[0].sessionCount).toBe(1);
    });

    it('should default timezone to UTC when not provided', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [fakeSession] });

        const result = await getCalendar(docClient, 'event-123');

        expect(result.timezone).toBe('UTC');
    });
});