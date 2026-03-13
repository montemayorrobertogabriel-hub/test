// src/handlers/scheduling/__tests__/reminders.test.ts
// Unit tests for the reminders module.
// Verifies that reminders are sent to the right attendees and marked as sent afterwards.

import { mockClient } from 'aws-sdk-client-mock';
import 'aws-sdk-client-mock-jest';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';

// Mock the AWS clients BEFORE importing the handler so the module picks up the mocks
const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);

import { handler } from '../reminders';

process.env.MAIN_TABLE_NAME = 'test-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'test-event-bus';

// A fixed "now" so our time window comparisons are predictable
const NOW = new Date('2026-04-01T09:30:00Z');

beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    jest.useFakeTimers().setSystemTime(NOW);
});

afterEach(() => {
    jest.useRealTimers();
});

// A session starting in 30 minutes — within the 60-minute reminder window
const upcomingSession = {
    sessionId: 'session-1',
    eventId: 'event-123',
    title: 'Intro to AWS',
    status: 'SCHEDULED',
    timeSlot: {
        startTime: '2026-04-01T10:00:00Z', // 30 min from NOW
        endTime: '2026-04-01T11:00:00Z',
        timezone: 'UTC',
    },
};

// A session starting in 2 hours — outside the reminder window
const laterSession = {
    sessionId: 'session-2',
    eventId: 'event-123',
    title: 'Advanced CDK',
    status: 'SCHEDULED',
    timeSlot: {
        startTime: '2026-04-01T11:30:00Z', // 2 hrs from NOW
        endTime: '2026-04-01T12:30:00Z',
        timezone: 'UTC',
    },
};

// ─────────────────────────────────────────────
// handler
// ─────────────────────────────────────────────
describe('reminders handler', () => {
    it('should send reminders for upcoming sessions within the window', async () => {
        // 1st QueryCommand: get scheduled sessions — return one upcoming session
        // 2nd QueryCommand: get pending registrations for that session
        ddbMock
            .on(QueryCommand)
            .resolvesOnce({ Items: [upcomingSession] })
            .resolvesOnce({ Items: [{ userId: 'user-abc', sessionId: 'session-1' }] });
        ddbMock.on(UpdateCommand).resolves({});
        ebMock.on(PutEventsCommand).resolves({});

        await handler();

        expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
            Entries: expect.arrayContaining([
                expect.objectContaining({ DetailType: 'SessionReminderSent' }),
            ]),
        });
    });

    it('should mark the registration as reminded after sending', async () => {
        ddbMock
            .on(QueryCommand)
            .resolvesOnce({ Items: [upcomingSession] })
            .resolvesOnce({ Items: [{ userId: 'user-abc', sessionId: 'session-1' }] });
        ddbMock.on(UpdateCommand).resolves({});
        ebMock.on(PutEventsCommand).resolves({});

        await handler();

        // The UpdateCommand should have been called to mark reminderSent = true
        expect(ddbMock).toHaveReceivedCommandWith(UpdateCommand, {
            Key: {
                PK: 'SESSION#session-1',
                SK: 'REGISTRATION#user-abc',
            },
            UpdateExpression: expect.stringContaining('reminderSent'),
        });
    });

    it('should not send reminders for sessions outside the reminder window', async () => {
        // Only return sessions outside the 60-minute window
        ddbMock
            .on(QueryCommand)
            .resolvesOnce({ Items: [laterSession] })   // session starts in 2 hours
            .resolvesOnce({ Items: [] });               // no pending registrations
        ebMock.on(PutEventsCommand).resolves({});

        await handler();

        // No reminder should have been published
        expect(ebMock).not.toHaveReceivedCommand(PutEventsCommand);
    });

    it('should send one reminder per attendee per session', async () => {
        ddbMock
            .on(QueryCommand)
            .resolvesOnce({ Items: [upcomingSession] })
            .resolvesOnce({
                Items: [
                    { userId: 'user-1', sessionId: 'session-1' },
                    { userId: 'user-2', sessionId: 'session-1' },
                ],
            });
        ddbMock.on(UpdateCommand).resolves({});
        ebMock.on(PutEventsCommand).resolves({});

        await handler();

        // Two attendees = two EventBridge publish calls
        expect(ebMock).toHaveReceivedCommandTimes(PutEventsCommand, 2);
    });

    it('should include the correct session and user details in the reminder event', async () => {
        ddbMock
            .on(QueryCommand)
            .resolvesOnce({ Items: [upcomingSession] })
            .resolvesOnce({ Items: [{ userId: 'user-abc', sessionId: 'session-1' }] });
        ddbMock.on(UpdateCommand).resolves({});
        ebMock.on(PutEventsCommand).resolves({});

        await handler();

        const call = ebMock.calls()[0];
        const entry = (call.args[0].input as any).Entries[0];
        const detail = JSON.parse(entry.Detail);

        expect(detail.sessionId).toBe('session-1');
        expect(detail.userId).toBe('user-abc');
        expect(detail.sessionTitle).toBe('Intro to AWS');
    });

    it('should do nothing when there are no upcoming sessions', async () => {
        ddbMock.on(QueryCommand).resolves({ Items: [] });
        ebMock.on(PutEventsCommand).resolves({});

        await handler();

        expect(ebMock).not.toHaveReceivedCommand(PutEventsCommand);
        expect(ddbMock).not.toHaveReceivedCommand(UpdateCommand);
    });

    it('should do nothing when all upcoming sessions have no pending reminders', async () => {
        ddbMock
            .on(QueryCommand)
            .resolvesOnce({ Items: [upcomingSession] })
            .resolvesOnce({ Items: [] }); // no pending registrations
        ebMock.on(PutEventsCommand).resolves({});

        await handler();

        expect(ebMock).not.toHaveReceivedCommand(PutEventsCommand);
        expect(ddbMock).not.toHaveReceivedCommand(UpdateCommand);
    });

    it('should throw and propagate errors if something goes wrong', async () => {
        ddbMock.on(QueryCommand).rejects(new Error('DynamoDB unavailable'));

        await expect(handler()).rejects.toThrow('DynamoDB unavailable');
    });
});