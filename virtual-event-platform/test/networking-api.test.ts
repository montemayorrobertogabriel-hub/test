import { handler } from '../src/handlers/networking/api';

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const send = jest.fn();

  return {
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({
        send
      }))
    },

    QueryCommand: jest.fn(),
    GetCommand: jest.fn(),
    PutCommand: jest.fn(),
    UpdateCommand: jest.fn(),
    DeleteCommand: jest.fn(),

    __mockSend: send
  };
});

jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: jest.fn(() => ({
    send: jest.fn().mockResolvedValue({})
  })),
  PutEventsCommand: jest.fn()
}));

const { __mockSend } = jest.requireMock('@aws-sdk/lib-dynamodb');

describe('Networking API Handler', () => {

  beforeEach(() => {
    __mockSend.mockReset();
  });

  test('should return 400 if eventId missing', async () => {

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } }
      },
      rawPath: '/api/v1/networking/profile',
      queryStringParameters: {}
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(400);
  });

  test('should return profile if eventId provided', async () => {

    __mockSend.mockResolvedValue({
      Item: {
        userId: 'user123',
        eventId: 'event123',
        displayName: 'John Doe',
        interests: ['Oil'],
        goals: [],
        openToNetworking: true
      }
    });

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } }
      },
      rawPath: '/api/v1/networking/profile',
      queryStringParameters: { eventId: 'event123' }
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(200);
  });

  test('should create connection request', async () => {

    __mockSend.mockResolvedValue({});

    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } }
      },
      rawPath: '/api/v1/networking/connections',
      body: JSON.stringify({
        targetUserId: 'user456',
        eventId: 'event123'
      })
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(201);
  });

  test('should return meetings list', async () => {

    __mockSend.mockResolvedValue({
      Items: []
    });

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } }
      },
      rawPath: '/api/v1/networking/meetings',
      queryStringParameters: { eventId: 'event123' }
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(200);
  });

});