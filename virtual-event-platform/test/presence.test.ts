process.env.MAIN_TABLE_NAME = 'vem-test-main-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'vem-test-domain-events';

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const send = jest.fn();

  return {
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({
        send,
      })),
    },

    GetCommand: jest.fn(),
    PutCommand: jest.fn(),
    QueryCommand: jest.fn(),
    UpdateCommand: jest.fn(),

    __mockDocSend: send,
  };
});

jest.mock('@aws-sdk/client-eventbridge', () => {
  const send = jest.fn().mockResolvedValue({});

  return {
    EventBridgeClient: jest.fn(() => ({
      send,
    })),
    PutEventsCommand: jest.fn(),
    __mockEventSend: send,
  };
});

jest.mock('ulid', () => ({
  ulid: jest.fn(() => 'presence-123'),
}));

export {};

const { handler: presenceHandler } = require('../src/handlers/networking/presence');
const { __mockDocSend } = jest.requireMock('@aws-sdk/lib-dynamodb');
const { __mockEventSend } = jest.requireMock('@aws-sdk/client-eventbridge');

describe('Networking Presence Handler', () => {
  beforeEach(() => {
    __mockDocSend.mockReset();
    __mockEventSend.mockReset();
    __mockEventSend.mockResolvedValue({});
  });

  test('should return 401 when request is unauthorized', async () => {
    const event: any = {
      requestContext: {
        http: { method: 'GET' },
      },
      rawPath: '/api/v1/networking/presence',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await presenceHandler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(401);
  });

  test('should return 400 when eventId is missing for presence list', async () => {
    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/presence',
      queryStringParameters: {},
    };

    const result: any = await presenceHandler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(400);
  });

  test('should return presence list for an event', async () => {
    const now = new Date().toISOString();

    __mockDocSend.mockResolvedValue({
      Items: [
        {
          PK: 'USER#user123',
          SK: 'PRESENCE#EVENT#event123',
          entityType: 'PRESENCE',
          presenceId: 'presence-1',
          userId: 'user123',
          eventId: 'event123',
          status: 'ONLINE',
          connectionType: 'WEB',
          createdAt: now,
          updatedAt: now,
          lastSeenAt: now,
          TTL: 9999999999,
          GSI1PK: 'EVENT#event123#PRESENCE',
          GSI1SK: `UPDATED#${now}#USER#user123`,
          GSI2PK: 'PRESENCE#USER#user123',
          GSI2SK: 'EVENT#event123#STATUS#ONLINE',
        },
      ],
    });

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/presence',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await presenceHandler(event, {} as any, {} as any);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].userId).toBe('user123');
    expect(body.items[0].status).toBe('ONLINE');
  });

  test('should return 404 when presence record is not found by user', async () => {
    __mockDocSend.mockResolvedValue({});

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/presence/user456',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await presenceHandler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(404);
  });

  test('should upsert current user presence', async () => {
    __mockDocSend
      .mockResolvedValueOnce({}) // getPresence -> no existing record
      .mockResolvedValueOnce({}); // putPresence

    const event: any = {
      requestContext: {
        http: { method: 'PUT' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/presence',
      body: JSON.stringify({
        eventId: 'event123',
        status: 'ONLINE',
        connectionType: 'WEB',
        roomId: 'lobby-1',
      }),
    };

    const result: any = await presenceHandler(event, {} as any, {} as any);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.presenceId).toBe('presence-123');
    expect(body.userId).toBe('user123');
    expect(body.eventId).toBe('event123');
    expect(body.status).toBe('ONLINE');
    expect(__mockEventSend).toHaveBeenCalledTimes(1);
  });

  test('should mark presence as offline on delete', async () => {
    const existing = {
      PK: 'USER#user123',
      SK: 'PRESENCE#EVENT#event123',
      entityType: 'PRESENCE',
      presenceId: 'presence-123',
      userId: 'user123',
      eventId: 'event123',
      status: 'ONLINE',
      connectionType: 'WEB',
      createdAt: '2026-03-12T10:00:00.000Z',
      updatedAt: '2026-03-12T10:00:00.000Z',
      lastSeenAt: '2026-03-12T10:00:00.000Z',
      TTL: 9999999999,
      GSI1PK: 'EVENT#event123#PRESENCE',
      GSI1SK: 'UPDATED#2026-03-12T10:00:00.000Z#USER#user123',
      GSI2PK: 'PRESENCE#USER#user123',
      GSI2SK: 'EVENT#event123#STATUS#ONLINE',
    };

    const updated = {
      ...existing,
      status: 'OFFLINE',
      updatedAt: '2026-03-12T11:00:00.000Z',
      lastSeenAt: '2026-03-12T11:00:00.000Z',
      GSI2SK: 'EVENT#event123#STATUS#OFFLINE',
    };

    __mockDocSend
      .mockResolvedValueOnce({ Item: existing }) // getPresence
      .mockResolvedValueOnce({ Attributes: updated }); // updatePresence

    const event: any = {
      requestContext: {
        http: { method: 'DELETE' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/presence',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await presenceHandler(event, {} as any, {} as any);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.status).toBe('OFFLINE');
    expect(__mockEventSend).toHaveBeenCalledTimes(1);
  });
});