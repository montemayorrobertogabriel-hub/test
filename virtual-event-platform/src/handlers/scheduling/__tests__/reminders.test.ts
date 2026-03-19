// src/handlers/scheduling/__tests__/reminders.test.ts
//
// reminders.ts creates module-level DynamoDB + EventBridge singletons.
// We mock both AWS SDK packages BEFORE importing the handler.
// Using a plain `mocks` object avoids the TDZ error that occurs when
// a `const` variable is referenced inside a jest.mock() factory.

const mocks = {
  ddbSend: jest.fn(),
  ebSend:  jest.fn(),
};

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({})),
}));

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn().mockImplementation(() => ({
      send: (...args: any[]) => mocks.ddbSend(...args),
    })),
  },
  QueryCommand:  jest.fn().mockImplementation((input: any) => ({ input })),
  UpdateCommand: jest.fn().mockImplementation((input: any) => ({ input })),
}));

jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: jest.fn().mockImplementation(() => ({
    send: (...args: any[]) => mocks.ebSend(...args),
  })),
  PutEventsCommand: jest.fn().mockImplementation((input: any) => ({ input })),
}));

// Import AFTER all mocks are registered
import { handler } from '../reminders';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function makeSession(id: string, minutesFromNow: number) {
  const start = new Date(Date.now() + minutesFromNow * 60_000).toISOString();
  const end   = new Date(Date.now() + (minutesFromNow + 60) * 60_000).toISOString();
  return {
    sessionId: id,
    eventId:   'event-1',
    title:     `Session ${id}`,
    status:    'SCHEDULED',
    timeSlot:  { startTime: start, endTime: end, timezone: 'UTC' },
  };
}

function makeRegistration(userId: string) {
  return { userId, status: 'REGISTERED', reminderSent: false };
}

// ─── Setup ────────────────────────────────────────────────────────────────────

beforeEach(() => {
  jest.clearAllMocks();
  mocks.ddbSend.mockResolvedValue({});
  mocks.ebSend.mockResolvedValue({});
  process.env.MAIN_TABLE_NAME       = 'test-table';
  process.env.DOMAIN_EVENT_BUS_NAME = 'test-bus';
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('reminders handler', () => {
  it('resolves without error when there are no upcoming sessions', async () => {
    mocks.ddbSend.mockResolvedValueOnce({ Items: [] });
    await expect(handler()).resolves.toBeUndefined();
  });

  it('does not call EventBridge when no sessions are found', async () => {
    mocks.ddbSend.mockResolvedValueOnce({ Items: [] });
    await handler();
    expect(mocks.ebSend).not.toHaveBeenCalled();
  });

  it('sends one reminder per pending registration', async () => {
    const session = makeSession('s1', 30);
    mocks.ddbSend
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({ Items: [makeRegistration('u1'), makeRegistration('u2')] })
      .mockResolvedValue({});
    await handler();
    expect(mocks.ebSend).toHaveBeenCalledTimes(2);
  });

  it('calls UpdateCommand to mark each reminder as sent', async () => {
    const session = makeSession('s1', 30);
    mocks.ddbSend
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({ Items: [makeRegistration('u1')] })
      .mockResolvedValue({});
    await handler();
    // calls[0] = getUpcomingSessions, calls[1] = getPendingRegistrations, calls[2+] = markReminderSent
    expect(mocks.ddbSend.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('skips sessions more than 60 minutes away', async () => {
    const farFuture = makeSession('s1', 120);
    mocks.ddbSend.mockResolvedValueOnce({ Items: [farFuture] });
    await handler();
    expect(mocks.ebSend).not.toHaveBeenCalled();
  });

  it('skips sessions already in the past', async () => {
    const past = makeSession('s1', -10);
    mocks.ddbSend.mockResolvedValueOnce({ Items: [past] });
    await handler();
    expect(mocks.ebSend).not.toHaveBeenCalled();
  });

  it('processes multiple sessions in the reminder window', async () => {
    const s1 = makeSession('s1', 20);
    const s2 = makeSession('s2', 45);
    mocks.ddbSend
      .mockResolvedValueOnce({ Items: [s1, s2] })
      .mockResolvedValueOnce({ Items: [makeRegistration('u1')] })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Items: [makeRegistration('u2')] })
      .mockResolvedValue({});
    await handler();
    expect(mocks.ebSend).toHaveBeenCalledTimes(2);
  });

  it('publishes a SessionReminderSent event with the correct DetailType', async () => {
    const session = makeSession('s1', 30);
    mocks.ddbSend
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({ Items: [makeRegistration('u1')] })
      .mockResolvedValue({});
    await handler();
    const cmd = mocks.ebSend.mock.calls[0][0];
    expect(cmd.input.Entries[0].DetailType).toBe('SessionReminderSent');
  });

  it('rethrows DynamoDB errors', async () => {
    mocks.ddbSend.mockRejectedValue(new Error('DynamoDB unavailable'));
    await expect(handler()).rejects.toThrow('DynamoDB unavailable');
  });

  it('does nothing when a session has no pending registrations', async () => {
    const session = makeSession('s1', 30);
    mocks.ddbSend
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValue({ Items: [] });
    await handler();
    expect(mocks.ebSend).not.toHaveBeenCalled();
  });
});