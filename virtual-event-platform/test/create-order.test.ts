/// <reference types="jest" />

// test/create-order.test.ts

// ── Mocks ──────────────────────────────────────────────────────────────────
const mockSend = jest.fn();

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn(() => ({ send: mockSend })),
  },
  GetCommand: jest.fn(),
  QueryCommand: jest.fn(),
  PutCommand: jest.fn(),
  UpdateCommand: jest.fn(),
  TransactWriteCommand: jest.fn(),
}));

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));

jest.mock('@aws-sdk/client-eventbridge', () => ({
  EventBridgeClient: jest.fn(() => ({ send: mockSend })),
  PutEventsCommand: jest.fn(),
}));

jest.mock('ulid', () => ({
  ulid: jest.fn(() => 'mock-order-id-001'),
}));

// ── Test Setup ─────────────────────────────────────────────────────────────
process.env.MAIN_TABLE_NAME = 'mock-main-table';
process.env.DOMAIN_EVENT_BUS_NAME = 'mock-event-bus';

import { handler } from '../src/handlers/ticketing/create-order';

// ── Mock Data ──────────────────────────────────────────────────────────────
const mockTicketType = {
  ticketTypeId: 'ticket-type-001',
  name: 'General Admission',
  price: 100,
  eventId: 'event-001',
  capacity: 100,
  available: 50,
};

function createMockEvent(overrides: any = {}) {
  return {
    requestContext: {
      http: {
        method: 'POST',
      },
      authorizer: {
        jwt: {
          claims: {
            sub: 'user-001',
          },
        },
      },
    },
    rawPath: '/api/v1/orders',
    body: JSON.stringify({
      eventId: 'event-001',
      items: [
        {
          ticketTypeId: 'ticket-type-001',
          quantity: 2,
        },
      ],
      idempotencyKey: 'unique-key-001',
    }),
    ...overrides,
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────
describe('createOrder', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // POINT 1: Successfully create an order without promo code
  it('should create an order successfully and return 201 with order details', async () => {
    mockSend
      .mockResolvedValueOnce({ Items: [] })              // idempotency check - no existing order
      .mockResolvedValueOnce({ Item: mockTicketType })   // fetch ticket type
      .mockResolvedValueOnce({})                         // PutCommand - save order
      .mockResolvedValueOnce({});                        // EventBridge publish

    const response = await handler(createMockEvent(), {} as any, {} as any) as any;

    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.orderId).toBe('mock-order-id-001');
    expect(body.status).toBe('PENDING');
    expect(body.subtotal).toBe(200);
    expect(body.discount).toBe(0);
    expect(body.total).toBe(200);
  });

  // POINT 2: Successfully create an order with promo code
  it('should apply a 10% discount when a promo code is provided', async () => {
    mockSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Item: mockTicketType })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    const response = await handler(
      createMockEvent({
        body: JSON.stringify({
          eventId: 'event-001',
          items: [{ ticketTypeId: 'ticket-type-001', quantity: 2 }],
          idempotencyKey: 'unique-key-002',
          promoCode: 'SAVE10',
        }),
      }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.discount).toBe(20);
    expect(body.total).toBe(180);
    expect(body.promoCode).toBe('SAVE10');
  });

  // POINT 3: Return existing order when idempotency key already exists
  it('should return the existing order when the same idempotency key is used', async () => {
    const existingOrder = {
      orderId: 'existing-order-001',
      status: 'PENDING',
      total: 200,
    };

    mockSend.mockResolvedValueOnce({ Items: [existingOrder] }); // idempotency check - found existing

    const response = await handler(createMockEvent(), {} as any, {} as any) as any;

    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.orderId).toBe('existing-order-001');
  });

  // POINT 4: Successfully create order with multiple ticket types
  it('should calculate correct subtotal for multiple ticket types', async () => {
    const mockTicketTypeVIP = {
      ticketTypeId: 'ticket-type-002',
      name: 'VIP',
      price: 300,
      eventId: 'event-001',
    };

    // Promise.all fetches both ticket types concurrently after idempotency check
    mockSend
      .mockResolvedValueOnce({ Items: [] })               // idempotency check
      .mockResolvedValueOnce({ Item: mockTicketType })    // GetCommand - general admission
      .mockResolvedValueOnce({ Item: mockTicketTypeVIP }) // GetCommand - vip (parallel)
      .mockResolvedValueOnce({})                          // PutCommand - save order
      .mockResolvedValueOnce({});                         // EventBridge publish

    const response = await handler(
      createMockEvent({
        body: JSON.stringify({
          eventId: 'event-001',
          items: [
            { ticketTypeId: 'ticket-type-001', quantity: 1 },
            { ticketTypeId: 'ticket-type-002', quantity: 1 },
          ],
          idempotencyKey: 'unique-key-003',
        }),
      }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(201);
    const body = JSON.parse(response.body);
    expect(body.subtotal).toBe(400);
    expect(body.total).toBe(400);
  });

  // POINT 5: Fail when eventId is missing
  it('should return 400 when eventId is missing from the request body', async () => {
    const response = await handler(
      createMockEvent({
        body: JSON.stringify({
          items: [{ ticketTypeId: 'ticket-type-001', quantity: 2 }],
          idempotencyKey: 'unique-key-004',
        }),
      }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });

  // POINT 6: Fail when items array is empty
  it('should return 400 when items array is empty', async () => {
    const response = await handler(
      createMockEvent({
        body: JSON.stringify({
          eventId: 'event-001',
          items: [],
          idempotencyKey: 'unique-key-005',
        }),
      }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });

  // POINT 7: Fail when quantity exceeds maximum limit
  it('should return 400 when ticket quantity exceeds the maximum of 10', async () => {
    const response = await handler(
      createMockEvent({
        body: JSON.stringify({
          eventId: 'event-001',
          items: [{ ticketTypeId: 'ticket-type-001', quantity: 11 }],
          idempotencyKey: 'unique-key-006',
        }),
      }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });

  // POINT 8: Fail when idempotencyKey is missing
  it('should return 400 when idempotencyKey is missing from the request body', async () => {
    const response = await handler(
      createMockEvent({
        body: JSON.stringify({
          eventId: 'event-001',
          items: [{ ticketTypeId: 'ticket-type-001', quantity: 2 }],
        }),
      }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });

  // POINT 9: Fail when required fields are missing
  it('should return 400 when request body is empty', async () => {
    const response = await handler(
      createMockEvent({ body: JSON.stringify({}) }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });

  // POINT 10: Verify OrderCreated event is published to EventBridge
  it('should publish OrderCreated event to EventBridge after successful order creation', async () => {
    mockSend
      .mockResolvedValueOnce({ Items: [] })
      .mockResolvedValueOnce({ Item: mockTicketType })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    await handler(createMockEvent(), {} as any, {} as any);

    // EventBridge publish is the 4th mockSend call
    expect(mockSend).toHaveBeenCalledTimes(4);
  });
});