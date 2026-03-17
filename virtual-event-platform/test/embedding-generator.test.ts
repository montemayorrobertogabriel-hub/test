export {};

process.env.MAIN_TABLE_NAME = 'test-main-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'test-event-bus';
process.env.BEDROCK_EMBEDDING_MODEL_ID = 'amazon.titan-embed-text-v2:0';

const mockDocSend = jest.fn();
const mockBedrockSend = jest.fn();
const mockEventBridgeSend = jest.fn();

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn(() => ({
      send: mockDocSend,
    })),
  },
  GetCommand: jest.fn((input) => ({ input, __type: 'GetCommand' })),
  UpdateCommand: jest.fn((input) => ({ input, __type: 'UpdateCommand' })),
}));

jest.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: jest.fn(() => ({
    send: mockBedrockSend,
  })),
  InvokeModelCommand: jest.fn((input) => ({ input, __type: 'InvokeModelCommand' })),
}));

jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: jest.fn(() => ({
    send: mockEventBridgeSend,
  })),
  PutEventsCommand: jest.fn((input) => ({ input, __type: 'PutEventsCommand' })),
}));

import { handler } from '../src/handlers/networking/embedding-generator';

function createEvent(
  method: 'GET' | 'POST',
  path: string,
  queryStringParameters?: Record<string, string>,
  body?: unknown
) {
  return {
    requestContext: {
      http: { method },
      authorizer: {
        jwt: {
          claims: {
            sub: 'user-123',
          },
        },
      },
    },
    rawPath: path,
    queryStringParameters,
    body: body ? JSON.stringify(body) : undefined,
  } as any;
}

describe('embedding-generator handler', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns 400 when eventId is missing on GET', async () => {
    const event = createEvent('GET', '/api/v1/networking/profile/embedding');

    const response = await handler(event);

    expect(response?.statusCode).toBe(400);
    expect(JSON.parse(response?.body || '{}')).toEqual({
      error: 'eventId query parameter required',
    });
  });

  it('returns embedding metadata on GET', async () => {
    mockDocSend.mockResolvedValueOnce({
      Item: {
        userId: 'user-123',
        eventId: 'event-456',
        displayName: 'Alice',
        embedding: [0.11, 0.22, 0.33],
        embeddingUpdatedAt: '2026-03-12T08:00:00.000Z',
        embeddingStatus: 'READY',
        embeddingModelId: 'amazon.titan-embed-text-v2:0',
      },
    });

    const event = createEvent('GET', '/api/v1/networking/profile/embedding', {
      eventId: 'event-456',
    });

    const response = await handler(event);
    const body = JSON.parse(response?.body || '{}');

    expect(response?.statusCode).toBe(200);
    expect(body).toMatchObject({
      userId: 'user-123',
      eventId: 'event-456',
      embeddingStatus: 'READY',
      embeddingDimensions: 3,
      hasEmbedding: true,
      embeddingModelId: 'amazon.titan-embed-text-v2:0',
    });
  });

  it('generates and stores an embedding on POST', async () => {
    mockDocSend
      .mockResolvedValueOnce({
        Item: {
          userId: 'user-123',
          eventId: 'event-456',
          displayName: 'Alice',
          headline: 'CEO',
          company: 'Acme Energy',
          interests: ['energy', 'ai'],
          goals: [
            { type: 'PARTNERSHIPS', description: 'Find distribution partners' },
          ],
          openToNetworking: true,
        },
      })
      .mockResolvedValueOnce({
        Attributes: {
          userId: 'user-123',
          eventId: 'event-456',
          displayName: 'Alice',
          embedding: [0.11, 0.22, 0.33, 0.44],
          embeddingUpdatedAt: '2026-03-12T08:00:00.000Z',
          embeddingStatus: 'READY',
          embeddingModelId: 'amazon.titan-embed-text-v2:0',
        },
      });

    mockBedrockSend.mockResolvedValueOnce({
      body: Buffer.from(
        JSON.stringify({
          embedding: [0.11, 0.22, 0.33, 0.44],
          inputTextTokenCount: 42,
        })
      ),
    });

    mockEventBridgeSend.mockResolvedValueOnce({});

    const event = createEvent('POST', '/api/v1/networking/profile/embedding', {
      eventId: 'event-456',
    });

    const response = await handler(event);
    const body = JSON.parse(response?.body || '{}');

    expect(response?.statusCode).toBe(200);
    expect(body).toMatchObject({
      userId: 'user-123',
      eventId: 'event-456',
      embeddingStatus: 'READY',
      embeddingDimensions: 4,
      hasEmbedding: true,
    });

    expect(mockBedrockSend).toHaveBeenCalledTimes(1);
    expect(mockBedrockSend.mock.calls[0][0].input.modelId).toBe(
      'amazon.titan-embed-text-v2:0'
    );

    expect(mockDocSend).toHaveBeenCalledTimes(2);
    expect(mockDocSend.mock.calls[1][0].input.Key).toEqual({
      PK: 'USER#user-123',
      SK: 'NETWORKPROFILE#event-456',
    });

    expect(mockEventBridgeSend).toHaveBeenCalledTimes(1);
    expect(mockEventBridgeSend.mock.calls[0][0].input.Entries[0].DetailType).toBe(
      'NetworkingProfileEmbeddingUpdated'
    );
  });

  it('returns 404 when the networking profile does not exist on POST', async () => {
    mockDocSend.mockResolvedValueOnce({
      Item: undefined,
    });

    const event = createEvent('POST', '/api/v1/networking/profile/embedding', {
      eventId: 'event-456',
    });

    const response = await handler(event);

    expect(response?.statusCode).toBe(404);
    expect(JSON.parse(response?.body || '{}')).toEqual({
      error: 'Networking profile not found. Please create a profile first.',
    });
    expect(mockBedrockSend).not.toHaveBeenCalled();
  });

  it('marks the profile embedding as FAILED when Bedrock generation fails', async () => {
    mockDocSend
      .mockResolvedValueOnce({
        Item: {
          userId: 'user-123',
          eventId: 'event-456',
          displayName: 'Alice',
          headline: 'CEO',
          company: 'Acme Energy',
          interests: ['energy'],
          goals: [{ type: 'LEARN', description: 'Meet industry experts' }],
        },
      })
      .mockResolvedValueOnce({});

    mockBedrockSend.mockRejectedValueOnce(new Error('Bedrock unavailable'));

    const event = createEvent('POST', '/api/v1/networking/profile/embedding', {
      eventId: 'event-456',
    });

    const response = await handler(event);

    expect(response?.statusCode).toBe(500);
    expect(JSON.parse(response?.body || '{}')).toEqual({
      error: 'Failed to generate embedding',
    });

    expect(mockDocSend).toHaveBeenCalledTimes(2);
    expect(mockDocSend.mock.calls[1][0].input.ExpressionAttributeValues).toMatchObject({
      ':status': 'FAILED',
      ':error': 'Bedrock unavailable',
    });

    expect(mockEventBridgeSend).not.toHaveBeenCalled();
  });
});