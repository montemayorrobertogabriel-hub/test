/// <reference types="jest" />

// test/calculate-price.test.ts

// ── Mocks ──────────────────────────────────────────────────────────────────
const mockSend = jest.fn();

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: {
    from: jest.fn(() => ({ send: mockSend })),
  },
  GetCommand: jest.fn(),
}));

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));

// ── Test Setup ─────────────────────────────────────────────────────────────
process.env.MAIN_TABLE_NAME = 'mock-main-table';

import { handler } from '../src/handlers/ticketing/calculate-price';

// ── Mock Data ──────────────────────────────────────────────────────────────
const mockTicketType = {
  ticketTypeId: 'ticket-type-001',
  name: 'General Admission',
  price: 100,
  eventId: 'event-001',
};

const mockTicketTypeVIP = {
  ticketTypeId: 'ticket-type-002',
  name: 'VIP',
  price: 300,
  eventId: 'event-001',
};

function createMockEvent(overrides: any = {}) {
  return {
    requestContext: {
      http: {
        method: 'POST',
      },
    },
    rawPath: '/api/v1/orders/calculate-price',
    body: JSON.stringify({
      eventId: 'event-001',
      items: [
        {
          ticketTypeId: 'ticket-type-001',
          quantity: 2,
        },
      ],
    }),
    ...overrides,
  };
}

// ── Tests ──────────────────────────────────────────────────────────────────
describe('calculatePrice', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  // POINT 1: Successfully calculate price without promo code
  it('should return correct price breakdown without a promo code', async () => {
    mockSend.mockResolvedValueOnce({ Item: mockTicketType }); // fetch ticket type

    const response = await handler(createMockEvent(), {} as any, {} as any) as any;

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.subtotal).toBe(200);
    expect(body.discount).toBe(0);
    expect(body.total).toBe(200);
    expect(body.currency).toBe('USD');
  });

  // POINT 2: Successfully calculate price with promo code
  it('should apply a 10% discount when a promo code is provided', async () => {
    mockSend.mockResolvedValueOnce({ Item: mockTicketType });

    const response = await handler(
      createMockEvent({
        body: JSON.stringify({
          eventId: 'event-001',
          items: [{ ticketTypeId: 'ticket-type-001', quantity: 2 }],
          promoCode: 'SAVE10',
        }),
      }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.subtotal).toBe(200);
    expect(body.discount).toBe(20);
    expect(body.total).toBe(180);
    expect(body.promoCode).toBe('SAVE10');
  });

  // POINT 3: Successfully calculate price with multiple ticket types
  it('should calculate correct subtotal for multiple ticket types', async () => {
    mockSend
      .mockResolvedValueOnce({ Item: mockTicketType })    // general admission
      .mockResolvedValueOnce({ Item: mockTicketTypeVIP }); // vip

    const response = await handler(
      createMockEvent({
        body: JSON.stringify({
          eventId: 'event-001',
          items: [
            { ticketTypeId: 'ticket-type-001', quantity: 1 },
            { ticketTypeId: 'ticket-type-002', quantity: 1 },
          ],
        }),
      }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.subtotal).toBe(400);
    expect(body.discount).toBe(0);
    expect(body.total).toBe(400);
    expect(body.items).toHaveLength(2);
  });

  // POINT 4: Verify no DynamoDB writes and no EventBridge events are published
  it('should only call DynamoDB GetCommand and not publish any events', async () => {
    mockSend.mockResolvedValueOnce({ Item: mockTicketType });

    await handler(createMockEvent(), {} as any, {} as any);

    // Only 1 DynamoDB read call, no writes, no EventBridge
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  // POINT 5: Verify response contains calculatedAt timestamp
  it('should return a calculatedAt timestamp in the response', async () => {
    mockSend.mockResolvedValueOnce({ Item: mockTicketType });

    const response = await handler(createMockEvent(), {} as any, {} as any) as any;

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.calculatedAt).toBeDefined();
  });

  // POINT 6: Verify correct line item breakdown per ticket type
  it('should return correct line item details for each ticket type', async () => {
    mockSend.mockResolvedValueOnce({ Item: mockTicketType });

    const response = await handler(createMockEvent(), {} as any, {} as any) as any;

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body);
    expect(body.items[0].ticketTypeId).toBe('ticket-type-001');
    expect(body.items[0].unitPrice).toBe(100);
    expect(body.items[0].quantity).toBe(2);
    expect(body.items[0].lineTotal).toBe(200);
  });

  // POINT 7: Fail when eventId is missing
  it('should return 400 when eventId is missing from the request body', async () => {
    const response = await handler(
      createMockEvent({
        body: JSON.stringify({
          items: [{ ticketTypeId: 'ticket-type-001', quantity: 2 }],
        }),
      }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });

  // POINT 8: Fail when items array is empty
  it('should return 400 when items array is empty', async () => {
    const response = await handler(
      createMockEvent({
        body: JSON.stringify({
          eventId: 'event-001',
          items: [],
        }),
      }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });

  // POINT 9: Fail when quantity exceeds maximum limit
  it('should return 400 when ticket quantity exceeds the maximum of 10', async () => {
    const response = await handler(
      createMockEvent({
        body: JSON.stringify({
          eventId: 'event-001',
          items: [{ ticketTypeId: 'ticket-type-001', quantity: 11 }],
        }),
      }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });

  // POINT 10: Fail when request body is empty
  it('should return 400 when request body is empty', async () => {
    const response = await handler(
      createMockEvent({ body: JSON.stringify({}) }),
      {} as any,
      {} as any
    ) as any;

    expect(response.statusCode).toBe(400);
  });
});