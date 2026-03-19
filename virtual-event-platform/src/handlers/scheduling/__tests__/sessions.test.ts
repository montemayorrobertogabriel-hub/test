// src/handlers/scheduling/__tests__/sessions.test.ts

import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import {
  createSession,
  listSessions,
  getSession,
  updateSession,
  deleteSession,
  assignSpeakerToSession,
  registerAttendee,
  unregisterAttendee,
  listRegistrations,
  SessionStatus,
  SessionType,
  RegistrationStatus,
} from '../sessions';

// ─── Mock helpers ─────────────────────────────────────────────────────────────

function makeDdbClient(sendImpl: jest.Mock): DynamoDBDocumentClient {
  return { send: sendImpl } as unknown as DynamoDBDocumentClient;
}

function makeEbClient(): EventBridgeClient {
  return { send: jest.fn().mockResolvedValue({}) } as unknown as EventBridgeClient;
}

beforeEach(() => {
  process.env.MAIN_TABLE_NAME       = 'test-table';
  process.env.DOMAIN_EVENT_BUS_NAME = 'test-bus';
});

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const validTimeSlot = {
  startTime: '2024-07-17T10:00:00.000Z',
  endTime:   '2024-07-17T11:00:00.000Z',
  timezone:  'UTC',
};

const validInput = {
  title:       'My Session',
  sessionType: SessionType.PRESENTATION,
  timeSlot:    validTimeSlot,
};

const makeSession = (overrides: any = {}) => ({
  sessionId:   'session-1',
  eventId:     'event-1',
  title:       'My Session',
  sessionType: SessionType.PRESENTATION,
  status:      SessionStatus.SCHEDULED,
  timeSlot:    validTimeSlot,
  speakers:    [],
  moderators:  [],
  streamConfig: { recordingEnabled: false, chatEnabled: true },
  createdAt:   '2024-01-01T00:00:00Z',
  updatedAt:   '2024-01-01T00:00:00Z',
  ...overrides,
});

const makeSpeaker = (overrides: any = {}) => ({
  speakerId:   'speaker-1',
  eventId:     'event-1',
  name:        'Jane Doe',
  socialLinks: [],
  sessions:    [],
  expertise:   [],
  createdAt:   '2024-01-01T00:00:00Z',
  updatedAt:   '2024-01-01T00:00:00Z',
  ...overrides,
});

// ─── createSession ────────────────────────────────────────────────────────────

describe('createSession', () => {
  it('returns a session with the provided title', async () => {
    // conflict-detector → no conflicts, PutCommand, EB publish
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await createSession(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.title).toBe('My Session');
  });

  it('returns a session with the correct eventId', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await createSession(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.eventId).toBe('event-1');
  });

  it('assigns a non-empty sessionId (ULID)', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await createSession(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.sessionId).toBeTruthy();
    expect(typeof result.sessionId).toBe('string');
  });

  it('creates the session with DRAFT status', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await createSession(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.status).toBe(SessionStatus.DRAFT);
  });

  it('initialises speakers and moderators as empty arrays', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await createSession(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.speakers).toEqual([]);
    expect(result.moderators).toEqual([]);
  });

  it('defaults streamConfig when not provided', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await createSession(makeDdbClient(send), makeEbClient(), 'event-1', validInput);
    expect(result.streamConfig).toEqual({ recordingEnabled: false, chatEnabled: true });
  });

  it('throws when endTime is not after startTime', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await expect(
      createSession(makeDdbClient(send), makeEbClient(), 'event-1', {
        ...validInput,
        timeSlot: {
          startTime: '2024-07-17T11:00:00.000Z',
          endTime:   '2024-07-17T10:00:00.000Z',
          timezone:  'UTC',
        },
      })
    ).rejects.toThrow('endTime must be after startTime');
  });

  it('throws a 409 conflict error when a scheduling conflict is detected', async () => {
    // validateSessionSlot internals call checkSpeakerConflict which calls docClient.send
    // returning a conflicting session triggers the 409 path
    const conflictingSession = makeSession({ sessionId: 'other-session' });
    const send = jest.fn().mockResolvedValue({ Items: [conflictingSession] });
    const input = {
      ...validInput,
      speakerIds: ['speaker-1'],
      timeSlot: {
        startTime: '2024-07-17T10:30:00.000Z',
        endTime:   '2024-07-17T11:30:00.000Z',
        timezone:  'UTC',
      },
    };
    try {
      await createSession(makeDdbClient(send), makeEbClient(), 'event-1', input);
      fail('Expected an error to be thrown');
    } catch (err: any) {
      expect(err.statusCode).toBe(409);
    }
  });

  it('publishes a SessionCreated domain event', async () => {
    const ddbSend = jest.fn().mockResolvedValue({ Items: [] });
    const ebSend  = jest.fn().mockResolvedValue({});
    const eb      = { send: ebSend } as unknown as EventBridgeClient;
    await createSession(makeDdbClient(ddbSend), eb, 'event-1', validInput);
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('SessionCreated');
  });
});

// ─── listSessions ─────────────────────────────────────────────────────────────

describe('listSessions', () => {
  it('returns an empty array when there are no sessions', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await listSessions(makeDdbClient(send), 'event-1');
    expect(result).toEqual([]);
  });

  it('returns all sessions for the event', async () => {
    const sessions = [makeSession(), makeSession({ sessionId: 'session-2' })];
    const send     = jest.fn().mockResolvedValue({ Items: sessions });
    const result   = await listSessions(makeDdbClient(send), 'event-1');
    expect(result).toHaveLength(2);
  });

  it('queries by trackId using GSI2 when trackId filter is provided', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await listSessions(makeDdbClient(send), 'event-1', { trackId: 'track-1' });
    const params = send.mock.calls[0][0].input;
    expect(params.IndexName).toBe('GSI2');
    expect(params.ExpressionAttributeValues[':pk']).toBe('TRACK#track-1');
  });

  it('queries the primary table when no trackId filter', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await listSessions(makeDdbClient(send), 'event-1');
    const params = send.mock.calls[0][0].input;
    expect(params.IndexName).toBeUndefined();
    expect(params.ExpressionAttributeValues[':pk']).toBe('EVENT#event-1');
  });

  it('filters results by status when provided', async () => {
    const sessions = [
      makeSession({ sessionId: 's1', status: SessionStatus.SCHEDULED }),
      makeSession({ sessionId: 's2', status: SessionStatus.CANCELLED }),
    ];
    const send = jest.fn().mockResolvedValue({ Items: sessions });
    const result = await listSessions(makeDdbClient(send), 'event-1', { status: SessionStatus.SCHEDULED });
    expect(result).toHaveLength(1);
    expect(result[0].sessionId).toBe('s1');
  });

  it('filters results by speakerId when provided', async () => {
    const sessions = [
      makeSession({ sessionId: 's1', speakers: ['speaker-1'] }),
      makeSession({ sessionId: 's2', speakers: ['speaker-2'] }),
    ];
    const send = jest.fn().mockResolvedValue({ Items: sessions });
    const result = await listSessions(makeDdbClient(send), 'event-1', { speakerId: 'speaker-1' });
    expect(result).toHaveLength(1);
    expect(result[0].sessionId).toBe('s1');
  });

  it('returns sessions sorted by startTime ascending', async () => {
    const sessions = [
      makeSession({ sessionId: 's2', timeSlot: { startTime: '2024-07-17T14:00:00Z', endTime: '2024-07-17T15:00:00Z', timezone: 'UTC' } }),
      makeSession({ sessionId: 's1', timeSlot: { startTime: '2024-07-17T10:00:00Z', endTime: '2024-07-17T11:00:00Z', timezone: 'UTC' } }),
    ];
    const send = jest.fn().mockResolvedValue({ Items: sessions });
    const result = await listSessions(makeDdbClient(send), 'event-1');
    expect(result[0].sessionId).toBe('s1');
    expect(result[1].sessionId).toBe('s2');
  });
});

// ─── getSession ───────────────────────────────────────────────────────────────

describe('getSession', () => {
  it('returns null when the session does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await getSession(makeDdbClient(send), 'missing');
    expect(result).toBeNull();
  });

  it('returns the session when found via GSI1', async () => {
    const session = makeSession();
    const send    = jest.fn().mockResolvedValue({ Items: [session] });
    const result  = await getSession(makeDdbClient(send), 'session-1');
    expect(result?.sessionId).toBe('session-1');
  });

  it('queries GSI1 with the correct key expressions', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await getSession(makeDdbClient(send), 'session-xyz');
    const params = send.mock.calls[0][0].input;
    expect(params.IndexName).toBe('GSI1');
    expect(params.ExpressionAttributeValues[':pk']).toBe('SESSION#session-xyz');
    expect(params.ExpressionAttributeValues[':sk']).toBe('METADATA');
  });
});

// ─── updateSession ────────────────────────────────────────────────────────────

describe('updateSession', () => {
  it('throws "Session not found" when the session does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await expect(
      updateSession(makeDdbClient(send), makeEbClient(), 'missing', { title: 'New' })
    ).rejects.toThrow('Session not found');
  });

  it('throws when trying to update an ENDED session', async () => {
    const ended = makeSession({ status: SessionStatus.ENDED });
    const send  = jest.fn().mockResolvedValueOnce({ Items: [ended] });
    await expect(
      updateSession(makeDdbClient(send), makeEbClient(), 'session-1', { title: 'New' })
    ).rejects.toThrow('Cannot update a session with status ENDED');
  });

  it('throws when trying to update a CANCELLED session', async () => {
    const cancelled = makeSession({ status: SessionStatus.CANCELLED });
    const send      = jest.fn().mockResolvedValueOnce({ Items: [cancelled] });
    await expect(
      updateSession(makeDdbClient(send), makeEbClient(), 'session-1', { title: 'New' })
    ).rejects.toThrow('Cannot update a session with status CANCELLED');
  });

  it('returns the updated session with the new title', async () => {
    const existing = makeSession({ status: SessionStatus.DRAFT });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] }) // getSession
      .mockResolvedValue({});                        // UpdateCommand + EB
    const result = await updateSession(makeDdbClient(send), makeEbClient(), 'session-1', { title: 'Updated Title' });
    expect(result.title).toBe('Updated Title');
  });

  it('preserves fields that were not updated', async () => {
    const existing = makeSession({ status: SessionStatus.DRAFT });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const result = await updateSession(makeDdbClient(send), makeEbClient(), 'session-1', { title: 'New Title' });
    expect(result.sessionType).toBe(SessionType.PRESENTATION);
    expect(result.timeSlot).toEqual(validTimeSlot);
  });

  it('publishes a SessionUpdated domain event', async () => {
    const existing = makeSession({ status: SessionStatus.DRAFT });
    const ddbSend  = jest.fn()
      .mockResolvedValueOnce({ Items: [existing] })
      .mockResolvedValue({});
    const ebSend = jest.fn().mockResolvedValue({});
    const eb     = { send: ebSend } as unknown as EventBridgeClient;
    await updateSession(makeDdbClient(ddbSend), eb, 'session-1', { title: 'Updated' });
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('SessionUpdated');
  });
});

// ─── deleteSession ────────────────────────────────────────────────────────────

describe('deleteSession', () => {
  it('throws "Session not found" when the session does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await expect(
      deleteSession(makeDdbClient(send), makeEbClient(), 'missing')
    ).rejects.toThrow('Session not found');
  });

  it('throws when trying to cancel a LIVE session', async () => {
    const live = makeSession({ status: SessionStatus.LIVE });
    const send = jest.fn().mockResolvedValueOnce({ Items: [live] });
    await expect(
      deleteSession(makeDdbClient(send), makeEbClient(), 'session-1')
    ).rejects.toThrow('Cannot cancel a session that is currently live');
  });

  it('resolves without error when session is in SCHEDULED status', async () => {
    const scheduled = makeSession({ status: SessionStatus.SCHEDULED });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [scheduled] })
      .mockResolvedValue({});
    await expect(
      deleteSession(makeDdbClient(send), makeEbClient(), 'session-1')
    ).resolves.toBeUndefined();
  });

  it('resolves without error when session is in DRAFT status', async () => {
    const draft = makeSession({ status: SessionStatus.DRAFT });
    const send  = jest.fn()
      .mockResolvedValueOnce({ Items: [draft] })
      .mockResolvedValue({});
    await expect(
      deleteSession(makeDdbClient(send), makeEbClient(), 'session-1')
    ).resolves.toBeUndefined();
  });

  it('publishes a SessionCancelled domain event', async () => {
    const scheduled = makeSession({ status: SessionStatus.SCHEDULED });
    const ddbSend   = jest.fn()
      .mockResolvedValueOnce({ Items: [scheduled] })
      .mockResolvedValue({});
    const ebSend = jest.fn().mockResolvedValue({});
    const eb     = { send: ebSend } as unknown as EventBridgeClient;
    await deleteSession(makeDdbClient(ddbSend), eb, 'session-1');
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('SessionCancelled');
  });
});

// ─── assignSpeakerToSession ───────────────────────────────────────────────────

describe('assignSpeakerToSession', () => {
  it('throws "Session not found" when the session does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await expect(
      assignSpeakerToSession(makeDdbClient(send), makeEbClient(), 'missing', 'speaker-1')
    ).rejects.toThrow('Session not found');
  });

  it('throws "Speaker not found" when the speaker does not exist', async () => {
    const session = makeSession();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })  // getSession
      .mockResolvedValueOnce({ Items: [] });          // getSpeaker → null
    await expect(
      assignSpeakerToSession(makeDdbClient(send), makeEbClient(), 'session-1', 'missing-speaker')
    ).rejects.toThrow('Speaker not found');
  });

  it('throws when the speaker is already assigned to the session', async () => {
    const session = makeSession({ speakers: ['speaker-1'] });
    const speaker = makeSpeaker();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] }) // getSession
      .mockResolvedValueOnce({ Items: [speaker] }); // getSpeaker
    await expect(
      assignSpeakerToSession(makeDdbClient(send), makeEbClient(), 'session-1', 'speaker-1')
    ).rejects.toThrow('Speaker is already assigned to this session');
  });

  it('returns the session with the speaker added when no conflict', async () => {
    const session = makeSession({ speakers: [] });
    const speaker = makeSpeaker();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] }) // getSession
      .mockResolvedValueOnce({ Items: [speaker] }) // getSpeaker
      .mockResolvedValueOnce({ Items: [] })         // checkSpeakerConflict
      .mockResolvedValue({});                        // UpdateCommands + EB
    const result = await assignSpeakerToSession(makeDdbClient(send), makeEbClient(), 'session-1', 'speaker-1');
    expect(result.speakers).toContain('speaker-1');
  });

  it('publishes a SpeakerAssigned domain event', async () => {
    const session = makeSession({ speakers: [] });
    const speaker = makeSpeaker();
    const ddbSend = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({ Items: [speaker] })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValue({});
    const ebSend = jest.fn().mockResolvedValue({});
    const eb     = { send: ebSend } as unknown as EventBridgeClient;
    await assignSpeakerToSession(makeDdbClient(ddbSend), eb, 'session-1', 'speaker-1');
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('SpeakerAssigned');
  });
});

// ─── registerAttendee ─────────────────────────────────────────────────────────

describe('registerAttendee', () => {
  it('throws "Session not found" when the session does not exist', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await expect(
      registerAttendee(makeDdbClient(send), makeEbClient(), 'missing', 'user-1')
    ).rejects.toThrow('Session not found');
  });

  it('throws when trying to register for a CANCELLED session', async () => {
    const cancelled = makeSession({ status: SessionStatus.CANCELLED });
    const send = jest.fn().mockResolvedValueOnce({ Items: [cancelled] });
    await expect(
      registerAttendee(makeDdbClient(send), makeEbClient(), 'session-1', 'user-1')
    ).rejects.toThrow('Cannot register for a session with status CANCELLED');
  });

  it('throws when trying to register for an ENDED session', async () => {
    const ended = makeSession({ status: SessionStatus.ENDED });
    const send  = jest.fn().mockResolvedValueOnce({ Items: [ended] });
    await expect(
      registerAttendee(makeDdbClient(send), makeEbClient(), 'session-1', 'user-1')
    ).rejects.toThrow('Cannot register for a session with status ENDED');
  });

  it('throws when the user is already registered', async () => {
    const session = makeSession();
    const existingReg = { status: RegistrationStatus.REGISTERED };
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })   // getSession
      .mockResolvedValueOnce({ Item: existingReg }); // GetCommand for existing registration
    await expect(
      registerAttendee(makeDdbClient(send), makeEbClient(), 'session-1', 'user-1')
    ).rejects.toThrow('already registered');
  });

  it('returns a REGISTERED registration when session is not at capacity', async () => {
    const session = makeSession({ capacity: 10 });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })  // getSession
      .mockResolvedValueOnce({ Item: undefined })   // no existing registration
      .mockResolvedValueOnce({ Items: [] })          // current registration count = 0
      .mockResolvedValue({});                         // PutCommand + EB
    const result = await registerAttendee(makeDdbClient(send), makeEbClient(), 'session-1', 'user-1');
    expect(result.status).toBe(RegistrationStatus.REGISTERED);
  });

  it('returns a WAITLISTED registration when session is at capacity', async () => {
    const session = makeSession({ capacity: 1 });
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })                // getSession
      .mockResolvedValueOnce({ Item: undefined })                 // no existing registration
      .mockResolvedValueOnce({ Items: [{ userId: 'other' }] })   // count = 1 (at capacity)
      .mockResolvedValue({});                                      // PutCommand + EB
    const result = await registerAttendee(makeDdbClient(send), makeEbClient(), 'session-1', 'user-1');
    expect(result.status).toBe(RegistrationStatus.WAITLISTED);
  });

  it('allows re-registration when previous registration was CANCELLED', async () => {
    const session = makeSession();
    const cancelledReg = { status: RegistrationStatus.CANCELLED };
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })    // getSession
      .mockResolvedValueOnce({ Item: cancelledReg })  // existing but cancelled → ok
      .mockResolvedValueOnce({ Items: [] })            // current count
      .mockResolvedValue({});                           // PutCommand + EB
    const result = await registerAttendee(makeDdbClient(send), makeEbClient(), 'session-1', 'user-1');
    expect(result.status).toBe(RegistrationStatus.REGISTERED);
  });

  it('publishes an AttendeeRegistered domain event', async () => {
    const session = makeSession();
    const ddbSend = jest.fn()
      .mockResolvedValueOnce({ Items: [session] })
      .mockResolvedValueOnce({ Item: undefined })
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValue({});
    const ebSend = jest.fn().mockResolvedValue({});
    const eb     = { send: ebSend } as unknown as EventBridgeClient;
    await registerAttendee(makeDdbClient(ddbSend), eb, 'session-1', 'user-1');
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('AttendeeRegistered');
  });
});

// ─── unregisterAttendee ───────────────────────────────────────────────────────

describe('unregisterAttendee', () => {
  it('throws "Registration not found" when there is no registration', async () => {
    const session = makeSession();
    const send = jest.fn()
      .mockResolvedValueOnce({ Items: [session] }) // getSession in the outer flow — but unregister calls GetCommand first
      .mockResolvedValueOnce({ Item: undefined }); // GetCommand → not found
    // unregisterAttendee starts with a GetCommand directly (no getSession call)
    const directSend = jest.fn().mockResolvedValueOnce({ Item: undefined });
    await expect(
      unregisterAttendee(makeDdbClient(directSend), makeEbClient(), 'session-1', 'user-1')
    ).rejects.toThrow('Registration not found');
  });

  it('throws "Registration not found" when registration is already CANCELLED', async () => {
    const cancelledReg = { userId: 'user-1', status: RegistrationStatus.CANCELLED };
    const send = jest.fn().mockResolvedValueOnce({ Item: cancelledReg });
    await expect(
      unregisterAttendee(makeDdbClient(send), makeEbClient(), 'session-1', 'user-1')
    ).rejects.toThrow('Registration not found');
  });

  it('resolves when the registration exists and is active', async () => {
    const activeReg = { userId: 'user-1', status: RegistrationStatus.REGISTERED };
    const send = jest.fn()
      .mockResolvedValueOnce({ Item: activeReg })  // GetCommand
      .mockResolvedValueOnce({})                    // UpdateCommand (cancel)
      .mockResolvedValueOnce({ Items: [] })         // QueryCommand (waitlist check — empty)
      .mockResolvedValue({});                        // EB publish
    await expect(
      unregisterAttendee(makeDdbClient(send), makeEbClient(), 'session-1', 'user-1')
    ).resolves.toBeUndefined();
  });

  it('promotes the first waitlisted user when a spot opens up', async () => {
    const activeReg   = { userId: 'user-1', status: RegistrationStatus.REGISTERED };
    const waitlisted  = { userId: 'user-2', status: RegistrationStatus.WAITLISTED };
    const ddbSend = jest.fn()
      .mockResolvedValueOnce({ Item: activeReg })       // GetCommand
      .mockResolvedValueOnce({})                         // UpdateCommand (cancel user-1)
      .mockResolvedValueOnce({ Items: [waitlisted] })   // QueryCommand (waitlist — user-2 found)
      .mockResolvedValueOnce({})                         // UpdateCommand (promote user-2)
      .mockResolvedValue({});                             // EB publishes
    const ebSend = jest.fn().mockResolvedValue({});
    const eb     = { send: ebSend } as unknown as EventBridgeClient;
    await unregisterAttendee(makeDdbClient(ddbSend), eb, 'session-1', 'user-1');
    // AttendeePromotedFromWaitlist + AttendeeUnregistered = 2 events
    expect(ebSend).toHaveBeenCalledTimes(2);
    const detailTypes = ebSend.mock.calls.map(
      (c) => c[0].input.Entries[0].DetailType
    );
    expect(detailTypes).toContain('AttendeePromotedFromWaitlist');
    expect(detailTypes).toContain('AttendeeUnregistered');
  });

  it('only publishes AttendeeUnregistered when waitlist is empty', async () => {
    const activeReg = { userId: 'user-1', status: RegistrationStatus.REGISTERED };
    const ddbSend   = jest.fn()
      .mockResolvedValueOnce({ Item: activeReg })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Items: [] }) // empty waitlist
      .mockResolvedValue({});
    const ebSend = jest.fn().mockResolvedValue({});
    const eb     = { send: ebSend } as unknown as EventBridgeClient;
    await unregisterAttendee(makeDdbClient(ddbSend), eb, 'session-1', 'user-1');
    expect(ebSend).toHaveBeenCalledTimes(1);
    const entry = ebSend.mock.calls[0][0].input.Entries[0];
    expect(entry.DetailType).toBe('AttendeeUnregistered');
  });
});

// ─── listRegistrations ────────────────────────────────────────────────────────

describe('listRegistrations', () => {
  it('returns an empty array when there are no registrations', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    const result = await listRegistrations(makeDdbClient(send), 'session-1');
    expect(result).toEqual([]);
  });

  it('returns all registrations for the session', async () => {
    const items = [
      { registrationId: 'r1', userId: 'u1', status: RegistrationStatus.REGISTERED },
      { registrationId: 'r2', userId: 'u2', status: RegistrationStatus.WAITLISTED },
    ];
    const send = jest.fn().mockResolvedValue({ Items: items });
    const result = await listRegistrations(makeDdbClient(send), 'session-1');
    expect(result).toHaveLength(2);
  });

  it('queries with the correct PK and REGISTRATION# prefix', async () => {
    const send = jest.fn().mockResolvedValue({ Items: [] });
    await listRegistrations(makeDdbClient(send), 'session-abc');
    const params = send.mock.calls[0][0].input;
    expect(params.ExpressionAttributeValues[':pk']).toBe('SESSION#session-abc');
    expect(params.ExpressionAttributeValues[':sk']).toBe('REGISTRATION#');
  });
});

