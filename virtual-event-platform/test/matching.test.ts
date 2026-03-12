import { handler } from '../src/handlers/networking/matching';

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
    send: jest.fn()
  }))
}));

jest.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: jest.fn(() => ({
    send: jest.fn().mockResolvedValue({
      body: Buffer.from(
        JSON.stringify({
          content: [
            {
              text: JSON.stringify([
                "Shared business interests",
                "Complementary networking goals",
                "Potential collaboration opportunity"
              ])
            }
          ]
        })
      )
    })
  }))
}));

const { __mockSend } = jest.requireMock('@aws-sdk/lib-dynamodb');

describe('AI Matching Engine', () => {

  beforeEach(() => {
    __mockSend.mockReset();
  });

  test('should return 400 when eventId missing', async () => {

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } }
      },
      rawPath: '/api/v1/networking/matches',
      queryStringParameters: {}
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(400);
  });

  test('should return existing matches', async () => {

    __mockSend.mockResolvedValue({
      Items: [
        {
          matchId: 'match1',
          userId: 'user123',
          matchedUserId: 'user456',
          status: 'SUGGESTED'
        }
      ]
    });

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } }
      },
      rawPath: '/api/v1/networking/matches',
      queryStringParameters: { eventId: 'event123' }
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(200);
  });

  test('should dismiss a match', async () => {

    __mockSend.mockResolvedValue({});

    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } }
      },
      rawPath: '/api/v1/networking/matches/match123/dismiss',
      queryStringParameters: { eventId: 'event123' }
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(200);
  });

});