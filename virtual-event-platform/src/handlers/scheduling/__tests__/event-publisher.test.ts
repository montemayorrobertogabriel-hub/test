// src/handlers/scheduling/__tests__/event-publisher.test.ts
//
// FIX: event-publisher.ts reads DOMAIN_EVENT_BUS_NAME at module load time
// (const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!).
// We must set the env var BEFORE importing the module, otherwise it is
// undefined when the const is evaluated.

process.env.DOMAIN_EVENT_BUS_NAME = 'test-bus';
process.env.MAIN_TABLE_NAME       = 'test-table';

import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { publishDomainEvent } from '../event-publisher';

function makeEbClient(send: jest.Mock): EventBridgeClient {
  return { send } as unknown as EventBridgeClient;
}

describe('publishDomainEvent', () => {
  it('calls client.send exactly once', async () => {
    const send = jest.fn().mockResolvedValue({});
    await publishDomainEvent(makeEbClient(send), 'SessionCreated', { sessionId: 's1' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('uses the DOMAIN_EVENT_BUS_NAME env var as EventBusName', async () => {
    const send = jest.fn().mockResolvedValue({});
    await publishDomainEvent(makeEbClient(send), 'SessionCreated', { sessionId: 's1' });
    const entry = send.mock.calls[0][0].input.Entries[0];
    expect(entry.EventBusName).toBe('test-bus');
  });

  it('sets Source to "vem.scheduling"', async () => {
    const send = jest.fn().mockResolvedValue({});
    await publishDomainEvent(makeEbClient(send), 'SessionCreated', { sessionId: 's1' });
    const entry = send.mock.calls[0][0].input.Entries[0];
    expect(entry.Source).toBe('vem.scheduling');
  });

  it('sets DetailType to the eventType argument', async () => {
    const send = jest.fn().mockResolvedValue({});
    await publishDomainEvent(makeEbClient(send), 'TrackDeleted', { trackId: 't1' });
    const entry = send.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('TrackDeleted');
  });

  it('serialises the detail object as a JSON string in the Detail field', async () => {
    const send   = jest.fn().mockResolvedValue({});
    const detail = { sessionId: 's1', eventId: 'e1' };
    await publishDomainEvent(makeEbClient(send), 'SessionCreated', detail);
    const entry   = send.mock.calls[0][0].input.Entries[0];
    const parsed  = JSON.parse(entry.Detail);
    expect(parsed).toEqual(detail);
  });

  it('includes a Date object in the Time field', async () => {
    const send = jest.fn().mockResolvedValue({});
    await publishDomainEvent(makeEbClient(send), 'SessionCreated', {});
    const entry = send.mock.calls[0][0].input.Entries[0];
    expect(entry.Time).toBeInstanceOf(Date);
  });

  it('propagates errors thrown by the EventBridge client', async () => {
    const send = jest.fn().mockRejectedValue(new Error('EB unavailable'));
    await expect(
      publishDomainEvent(makeEbClient(send), 'SessionCreated', {})
    ).rejects.toThrow('EB unavailable');
  });

  it('wraps the entry in an Entries array with exactly one item', async () => {
    const send = jest.fn().mockResolvedValue({});
    await publishDomainEvent(makeEbClient(send), 'SessionCreated', {});
    const entries = send.mock.calls[0][0].input.Entries;
    expect(Array.isArray(entries)).toBe(true);
    expect(entries).toHaveLength(1);
  });
});