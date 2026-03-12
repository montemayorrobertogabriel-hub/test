export {};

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
  ulid: jest.fn(() => 'card-123'),
}));

const { handler: businessCardHandler } = require('../src/handlers/networking/business-card');
const { __mockDocSend } = jest.requireMock('@aws-sdk/lib-dynamodb');
const { __mockEventSend } = jest.requireMock('@aws-sdk/client-eventbridge');

describe('Networking Business Card Handler', () => {
  let consoleErrorSpy: jest.SpyInstance;

  beforeAll(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(() => {
    consoleErrorSpy.mockRestore();
  });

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
      rawPath: '/api/v1/networking/business-card',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await businessCardHandler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(401);
  });

  test('should return 400 when eventId is missing for get own business card', async () => {
    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/business-card',
      queryStringParameters: {},
    };

    const result: any = await businessCardHandler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(400);
  });

  test('should return own business card', async () => {
    __mockDocSend.mockResolvedValue({
      Item: {
        PK: 'USER#user123',
        SK: 'BUSINESS_CARD#EVENT#event123',
        entityType: 'BUSINESS_CARD',
        cardId: 'card-123',
        userId: 'user123',
        eventId: 'event123',
        template: 'CLASSIC',
        details: {
          fullName: 'John Doe',
          jobTitle: 'Software Engineer',
          company: 'Tech Corp',
          email: 'john@example.com',
          phone: '09171234567',
          skills: ['AWS', 'TypeScript'],
          interests: ['AI', 'Networking'],
        },
        qrCode: {
          code: 'CARD#card-123',
          url: '/api/v1/networking/business-card/card-123?eventId=event123',
        },
        createdAt: '2026-03-12T10:00:00.000Z',
        updatedAt: '2026-03-12T10:00:00.000Z',
        GSI1PK: 'EVENT#event123#BUSINESS_CARD',
        GSI1SK: 'USER#user123',
        GSI2PK: 'BUSINESS_CARD#USER#user123',
        GSI2SK: 'EVENT#event123',
      },
    });

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/business-card',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await businessCardHandler(event, {} as any, {} as any);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.cardId).toBe('card-123');
    expect(body.template).toBe('CLASSIC');
    expect(body.details.fullName).toBe('John Doe');
    expect(body.details.email).toBe('john@example.com');
    expect(body.qrCode.code).toBe('CARD#card-123');
  });

  test('should return 404 when own business card is not found', async () => {
    __mockDocSend.mockResolvedValue({});

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/business-card',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await businessCardHandler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(404);
  });

  test('should return another user business card', async () => {
    __mockDocSend.mockResolvedValue({
      Item: {
        PK: 'USER#user456',
        SK: 'BUSINESS_CARD#EVENT#event123',
        entityType: 'BUSINESS_CARD',
        cardId: 'card-456',
        userId: 'user456',
        eventId: 'event123',
        template: 'MODERN',
        details: {
          fullName: 'Jane Smith',
          jobTitle: 'Product Manager',
          company: 'Biz Corp',
          email: 'jane@example.com',
          phone: '09998887777',
          skills: ['Strategy'],
          interests: ['Startups'],
        },
        qrCode: {
          code: 'CARD#card-456',
          url: '/api/v1/networking/business-card/card-456?eventId=event123',
        },
        createdAt: '2026-03-12T10:00:00.000Z',
        updatedAt: '2026-03-12T10:00:00.000Z',
        GSI1PK: 'EVENT#event123#BUSINESS_CARD',
        GSI1SK: 'USER#user456',
        GSI2PK: 'BUSINESS_CARD#USER#user456',
        GSI2SK: 'EVENT#event123',
      },
    });

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/business-card/user456',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await businessCardHandler(event, {} as any, {} as any);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.userId).toBe('user456');
    expect(body.template).toBe('MODERN');
    expect(body.details.fullName).toBe('Jane Smith');
  });

  test('should return 404 when target business card is not found by user route', async () => {
    __mockDocSend.mockResolvedValue({});

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/business-card/user456',
      queryStringParameters: { eventId: 'event123' },
    };

    const result: any = await businessCardHandler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(404);
  });

  test('should upsert current user business card', async () => {
    __mockDocSend
      .mockResolvedValueOnce({}) // getBusinessCard -> no existing card
      .mockResolvedValueOnce({}); // putBusinessCard

    const event: any = {
      requestContext: {
        http: { method: 'PUT' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/business-card',
      body: JSON.stringify({
        eventId: 'event123',
        template: 'CLASSIC',
        details: {
          fullName: 'John Doe',
          jobTitle: 'Software Engineer',
          company: 'Tech Corp',
          email: 'john@example.com',
          phone: '09171234567',
          bio: 'I love building cloud solutions.',
          skills: ['AWS', 'TypeScript'],
          interests: ['AI', 'Networking'],
        },
      }),
    };

    const result: any = await businessCardHandler(event, {} as any, {} as any);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.cardId).toBe('card-123');
    expect(body.userId).toBe('user123');
    expect(body.eventId).toBe('event123');
    expect(body.template).toBe('CLASSIC');
    expect(body.details.fullName).toBe('John Doe');
    expect(body.qrCode.code).toBe('CARD#card-123');
    expect(__mockEventSend).toHaveBeenCalledTimes(1);
  });

  test('should return 400 when exchanging business card with self', async () => {
    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/business-card/exchange',
      body: JSON.stringify({
        eventId: 'event123',
        recipientId: 'user123',
        context: 'PROFILE',
      }),
    };

    const result: any = await businessCardHandler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(400);
  });

  test('should return 404 when target business card does not exist', async () => {
    __mockDocSend
      .mockResolvedValueOnce({
        Item: {
          PK: 'USER#user123',
          SK: 'BUSINESS_CARD#EVENT#event123',
          entityType: 'BUSINESS_CARD',
          cardId: 'owner-card',
          userId: 'user123',
          eventId: 'event123',
          template: 'CLASSIC',
          details: {
            fullName: 'John Doe',
            skills: [],
            interests: [],
          },
          qrCode: {
            code: 'CARD#owner-card',
          },
          createdAt: '2026-03-12T10:00:00.000Z',
          updatedAt: '2026-03-12T10:00:00.000Z',
          GSI1PK: 'EVENT#event123#BUSINESS_CARD',
          GSI1SK: 'USER#user123',
          GSI2PK: 'BUSINESS_CARD#USER#user123',
          GSI2SK: 'EVENT#event123',
        },
      }) // sender card exists
      .mockResolvedValueOnce({}); // recipient card missing

    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/business-card/exchange',
      body: JSON.stringify({
        eventId: 'event123',
        recipientId: 'user456',
        context: 'PROFILE',
      }),
    };

    const result: any = await businessCardHandler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(404);
  });

  test('should exchange business card with another attendee', async () => {
    __mockDocSend
      .mockResolvedValueOnce({
        Item: {
          PK: 'USER#user123',
          SK: 'BUSINESS_CARD#EVENT#event123',
          entityType: 'BUSINESS_CARD',
          cardId: 'owner-card',
          userId: 'user123',
          eventId: 'event123',
          template: 'CLASSIC',
          details: {
            fullName: 'John Doe',
            skills: [],
            interests: [],
          },
          qrCode: {
            code: 'CARD#owner-card',
          },
          createdAt: '2026-03-12T10:00:00.000Z',
          updatedAt: '2026-03-12T10:00:00.000Z',
          GSI1PK: 'EVENT#event123#BUSINESS_CARD',
          GSI1SK: 'USER#user123',
          GSI2PK: 'BUSINESS_CARD#USER#user123',
          GSI2SK: 'EVENT#event123',
        },
      }) // sender card
      .mockResolvedValueOnce({
        Item: {
          PK: 'USER#user456',
          SK: 'BUSINESS_CARD#EVENT#event123',
          entityType: 'BUSINESS_CARD',
          cardId: 'target-card',
          userId: 'user456',
          eventId: 'event123',
          template: 'MODERN',
          details: {
            fullName: 'Jane Smith',
            skills: [],
            interests: [],
          },
          qrCode: {
            code: 'CARD#target-card',
          },
          createdAt: '2026-03-12T10:00:00.000Z',
          updatedAt: '2026-03-12T10:00:00.000Z',
          GSI1PK: 'EVENT#event123#BUSINESS_CARD',
          GSI1SK: 'USER#user456',
          GSI2PK: 'BUSINESS_CARD#USER#user456',
          GSI2SK: 'EVENT#event123',
        },
      }) // recipient card
      .mockResolvedValueOnce({}) // put sender exchange
      .mockResolvedValueOnce({}); // put recipient exchange

    const event: any = {
      requestContext: {
        http: { method: 'POST' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/business-card/exchange',
      body: JSON.stringify({
        eventId: 'event123',
        recipientId: 'user456',
        context: 'PROFILE',
        message: 'Nice meeting you!',
      }),
    };

    const result: any = await businessCardHandler(event, {} as any, {} as any);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(201);
    expect(body.exchangeId).toBe('card-123');
    expect(body.senderId).toBe('user123');
    expect(body.recipientId).toBe('user456');
    expect(body.direction).toBe('SENT');
    expect(__mockEventSend).toHaveBeenCalledTimes(1);
  });

  test('should list business card exchanges', async () => {
    __mockDocSend.mockResolvedValue({
      Items: [
        {
          PK: 'USER#user123',
          SK: 'CARD_EXCHANGE#EVENT#event123#2026-03-12T10:00:00.000Z#exchange-1',
          entityType: 'CARD_EXCHANGE',
          exchangeId: 'exchange-1',
          ownerUserId: 'user123',
          senderId: 'user123',
          recipientId: 'user456',
          senderCardId: 'owner-card',
          recipientCardId: 'target-card',
          exchangedAt: '2026-03-12T10:00:00.000Z',
          context: 'PROFILE',
          direction: 'SENT',
          GSI1PK: 'EVENT#event123#CARD_EXCHANGE',
          GSI1SK: 'USER#user123#SENT#2026-03-12T10:00:00.000Z',
          GSI2PK: 'CARD_EXCHANGE#USER#user123',
          GSI2SK: 'EVENT#event123#SENT#2026-03-12T10:00:00.000Z',
        },
      ],
    });

    const event: any = {
      requestContext: {
        http: { method: 'GET' },
        authorizer: { jwt: { claims: { sub: 'user123' } } },
      },
      rawPath: '/api/v1/networking/business-card/exchanges',
      queryStringParameters: {
        eventId: 'event123',
        direction: 'ALL',
      },
    };

    const result: any = await businessCardHandler(event, {} as any, {} as any);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].exchangeId).toBe('exchange-1');
  });
});