import { EventBridgeClient, PutEventsCommand, PutEventsRequestEntry } from '@aws-sdk/client-eventbridge';
import { DomainEvent } from './stream-types';

const eventBridgeClient = new EventBridgeClient({});
const DOMAIN_EVENT_BUS = process.env.DOMAIN_EVENT_BUS!;
export async function publishDomainEvent(domainEvent: DomainEvent): Promise<void> {
    const entry: PutEventsRequestEntry = {
        EventBusName: DOMAIN_EVENT_BUS,
        Source: 'vem.media',
        DetailType: domainEvent.eventType,
        Detail: JSON.stringify(domainEvent),
        Time: new Date(),
    };

    const response = await eventBridgeClient.send(
        new PutEventsCommand({Entries: [entry]})
    );

    if (response.FailedEntryCount && response.FailedEntryCount > 0){
        throw new Error(
            `EventBridge PutEvents partial failure: ${JSON.stringify(response.Entries)}`
        );
    }
}