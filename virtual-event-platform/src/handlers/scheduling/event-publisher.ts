// src/handlers/scheduling/event-publisher.ts
// Responsible for publishing domain events to EventBridge.
// All other modules import publishDomainEvent from here instead of from api.ts.

import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';

const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

// Publishes a domain event to EventBridge so other services can react to changes.
export async function publishDomainEvent(
  client: EventBridgeClient,
  eventType: string,
  detail: any
): Promise<void> {
  await client.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS_NAME,
          Source: 'vem.scheduling',
          DetailType: eventType,
          Detail: JSON.stringify(detail),
          Time: new Date(),
        },
      ],
    })
  );
}