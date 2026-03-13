// src/handlers/scheduling/__tests__/calendar.test.ts
// Unit tests for the calendar module.
// Verifies that sessions are correctly grouped by day and cancelled sessions are excluded.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import 'aws-sdk-client-mock-jest';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

import { getCalendar } from '../calendar';
import { SessionStatus, SessionType } from '../sessions';

const ddbMock = mockClient(DynamoDBDocumentClient);
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

process.env.MAIN_TABLE_NAME = 'test-table';

beforeEach(() => {
    ddbMock.reset();
});

afterAll(() => {
    docClient.destroy();
});

// Reusable fake session base
const fakeSession = {
    sessionId: 'session-1',
    eventId: 'event-123',
    title: 'Intro to AWS',
    sessionType: SessionType.PRESENTATION,
    status: SessionStatus.SCHEDULED,
    speakers: [],
    moderators: [],
    timeSlot: { startTime: '2026-04-01T10:00:00Z', endTime: '2026-04-01T11:00:00Z', timezone: 'UTC' },
    streamConfig: { recordingEnabled: false, chatEnabled: true },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
};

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
    });

    it('should return the correct total session count', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [
                { ...fakeSession, sessionId: 'session-1' },
                { ...fakeSession, sessionId: 'session-2' },
                { ...fakeSession, sessionId: 'session-3' },
            ],
        });

        const result = await getCalendar(docClient, 'event-123');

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

    it('should not count cancelled sessions in totalSessions', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [
                { ...fakeSession, sessionId: 'session-1', status: SessionStatus.SCHEDULED },
                { ...fakeSession, sessionId: 'session-2', status: SessionStatus.CANCELLED },
                { ...fakeSession, sessionId: 'session-3', status: SessionStatus.CANCELLED },
            ],
        });

        const result = await getCalendar(docClient, 'event-123');

        expect(result.totalSessions).toBe(1);
    });

    it('should default timezone to UTC when not provided', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [fakeSession] });

        const result = await getCalendar(docClient, 'event-123');

        expect(result.timezone).toBe('UTC');
    });

    it('should use the provided timezone when given', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [fakeSession] });

        const result = await getCalendar(docClient, 'event-123', 'Asia/Manila');

        expect(result.timezone).toBe('Asia/Manila');
    });

    it('should sort days in ascending date order', async () => {
        ddbMock.on(QueryCommand).resolves({
            Items: [
                { ...fakeSession, sessionId: 'session-3', timeSlot: { startTime: '2026-04-03T09:00:00Z', endTime: '2026-04-03T10:00:00Z', timezone: 'UTC' } },
                { ...fakeSession, sessionId: 'session-1', timeSlot: { startTime: '2026-04-01T09:00:00Z', endTime: '2026-04-01T10:00:00Z', timezone: 'UTC' } },
                { ...fakeSession, sessionId: 'session-2', timeSlot: { startTime: '2026-04-02T09:00:00Z', endTime: '2026-04-02T10:00:00Z', timezone: 'UTC' } },
            ],
        });

        const result = await getCalendar(docClient, 'event-123');

        expect(result.days[0].date).toBe('2026-04-01');
        expect(result.days[1].date).toBe('2026-04-02');
        expect(result.days[2].date).toBe('2026-04-03');
    });

    it('should return empty days array when no sessions exist', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [] });

        const result = await getCalendar(docClient, 'event-123');

        expect(result.days).toEqual([]);
        expect(result.totalSessions).toBe(0);
    });

    it('should include the eventId in the response', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [fakeSession] });

        const result = await getCalendar(docClient, 'event-123');

        expect(result.eventId).toBe('event-123');
    });
});