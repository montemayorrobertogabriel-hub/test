// src/handlers/scheduling/__tests__/event-publisher.test.ts
// Unit tests for the event-publisher module.
// Verifies that domain events are correctly published to EventBridge.

// Must be set before importing event-publisher, as it reads this at module load time
process.env.DOMAIN_EVENT_BUS_NAME = 'test-event-bus';
process.env.MAIN_TABLE_NAME = 'test-table';

import { mockClient } from 'aws-sdk-client-mock';
import 'aws-sdk-client-mock-jest';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';

import { publishDomainEvent } from '../event-publisher';

const ebMock = mockClient(EventBridgeClient);
const eventBridgeClient = new EventBridgeClient({});

beforeEach(() => {
    ebMock.reset();
});

afterAll(() => {
    eventBridgeClient.destroy();
});

// ─────────────────────────────────────────────
// publishDomainEvent
// ─────────────────────────────────────────────
describe('publishDomainEvent', () => {
    it('should publish an event to EventBridge with the correct structure', async () => {
        ebMock.on(PutEventsCommand).resolves({});

        await publishDomainEvent(eventBridgeClient, 'SessionCreated', {
            sessionId: 'session-1',
            title: 'Intro to AWS',
        });

        expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
            Entries: expect.arrayContaining([
                expect.objectContaining({
                    EventBusName: 'test-event-bus',
                    Source: 'vem.scheduling',
                    DetailType: 'SessionCreated',
                }),
            ]),
        });
    });

    it('should include the correct detail payload in the event', async () => {
        ebMock.on(PutEventsCommand).resolves({});

        const detail = { sessionId: 'session-1', title: 'Intro to AWS' };
        await publishDomainEvent(eventBridgeClient, 'SessionCreated', detail);

        const call = ebMock.calls()[0];
        const entry = (call.args[0].input as any).Entries[0];
        const parsedDetail = JSON.parse(entry.Detail);

        expect(parsedDetail.sessionId).toBe('session-1');
        expect(parsedDetail.title).toBe('Intro to AWS');
    });

    it('should publish different event types correctly', async () => {
        ebMock.on(PutEventsCommand).resolves({});

        await publishDomainEvent(eventBridgeClient, 'TrackCreated', { trackId: 'track-1' });

        expect(ebMock).toHaveReceivedCommandWith(PutEventsCommand, {
            Entries: expect.arrayContaining([
                expect.objectContaining({ DetailType: 'TrackCreated' }),
            ]),
        });
    });

    it('should call EventBridge exactly once per publish', async () => {
        ebMock.on(PutEventsCommand).resolves({});

        await publishDomainEvent(eventBridgeClient, 'SpeakerCreated', { speakerId: 'speaker-1' });

        expect(ebMock).toHaveReceivedCommandTimes(PutEventsCommand, 1);
    });

    it('should throw if EventBridge returns an error', async () => {
        ebMock.on(PutEventsCommand).rejects(new Error('EventBridge unavailable'));

        await expect(
            publishDomainEvent(eventBridgeClient, 'SessionCreated', { sessionId: 'session-1' })
        ).rejects.toThrow('EventBridge unavailable');
    });
});