// test/exhibition-api.test.ts

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(),
}));

const mockDocSend = jest.fn();
const mockEventBridgeSend = jest.fn();

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn(() => ({
      send: mockDocSend,
    })),
  },
  QueryCommand: jest.fn(),
}));

jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: jest.fn(() => ({
    send: mockEventBridgeSend,
  })),
  PutEventsCommand: jest.fn(),
}));

describe('src/handlers/exhibition/api.ts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.resetModules();

    process.env.MAIN_TABLE_NAME = 'test-main-table';
    process.env.DOMAIN_EVENT_BUS_NAME = 'test-event-bus';
  });

  it('should return halls for a valid eventId and publish HallsViewed event', async () => {
    mockDocSend.mockResolvedValueOnce({
      Items: [
        {
          hallId: 'hall-1',
          eventId: 'event-123',
          name: 'Main Hall',
          category: 'Expo',
          position: { x: 1, y: 2, z: 3 },
          dimensions: { width: 100, height: 50, depth: 75 },
          boothCount: 20,
          modelUrl: 'https://example.com/hall.glb',
          createdAt: '2026-03-13T10:00:00.000Z',
          updatedAt: '2026-03-13T10:30:00.000Z',
        },
      ],
    });

    mockEventBridgeSend.mockResolvedValueOnce({});

    const { handler } = require('../src/handlers/exhibition/api');

    const event = {
      version: '2.0',
      rawPath: '/api/v1/events/event-123/halls',
      requestContext: {
        http: { method: 'GET' },
        authorizer: {
          jwt: { claims: { sub: 'user-123' } },
        },
      },
    };

    const result = await handler(event);

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({
      items: [
        {
          hallId: 'hall-1',
          eventId: 'event-123',
          name: 'Main Hall',
          category: 'Expo',
          position: { x: 1, y: 2, z: 3 },
          dimensions: { width: 100, height: 50, depth: 75 },
          boothCount: 20,
          modelUrl: 'https://example.com/hall.glb',
          createdAt: '2026-03-13T10:00:00.000Z',
          updatedAt: '2026-03-13T10:30:00.000Z',
        },
      ],
    });

    expect(mockDocSend).toHaveBeenCalledTimes(1);
    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });

  it('should return 200 with empty items when no halls are found', async () => {
    mockDocSend.mockResolvedValueOnce({ Items: [] });
    mockEventBridgeSend.mockResolvedValueOnce({});

    const { handler } = require('../src/handlers/exhibition/api');

    const event = {
      version: '2.0',
      rawPath: '/api/v1/events/event-123/halls',
      requestContext: {
        http: { method: 'GET' },
        authorizer: {
          jwt: { claims: { sub: 'user-123' } },
        },
      },
    };

    const result = await handler(event);

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ items: [] });
    expect(mockDocSend).toHaveBeenCalledTimes(1);
    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
  });

  it('should return 404 for an unknown route', async () => {
    const { handler } = require('../src/handlers/exhibition/api');

    const event = {
      version: '2.0',
      rawPath: '/api/v1/unknown',
      requestContext: {
        http: { method: 'GET' },
        authorizer: {
          jwt: { claims: { sub: 'user-123' } },
        },
      },
    };

    const result = await handler(event);

    expect(result.statusCode).toBe(404);
    expect(JSON.parse(result.body)).toEqual({ error: 'Not found' });
    expect(mockDocSend).not.toHaveBeenCalled();
    expect(mockEventBridgeSend).not.toHaveBeenCalled();
  });

  it('should return 500 when DynamoDB query fails', async () => {
    const consoleErrorSpy = jest
      .spyOn(console, 'error')
      .mockImplementation(() => {});

    mockDocSend.mockRejectedValueOnce(new Error('Database failure'));

    const { handler } = require('../src/handlers/exhibition/api');

    const event = {
      version: '2.0',
      rawPath: '/api/v1/events/event-123/halls',
      requestContext: {
        http: { method: 'GET' },
        authorizer: {
          jwt: { claims: { sub: 'user-123' } },
        },
      },
    };

    const result = await handler(event);

    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body)).toEqual({
      error: 'Internal server error',
    });

    consoleErrorSpy.mockRestore();
  });
});