import { handler } from '../src/handlers/ticketing/list-tickets';

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const send = jest.fn();

  return {
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({
        send
      }))
    },

    QueryCommand: jest.fn(),

    __mockSend: send
  };
});

const { __mockSend } = jest.requireMock('@aws-sdk/lib-dynamodb');

describe('Ticketing List Tickets Handler', () => {
  beforeEach(() => {
    __mockSend.mockReset();
    jest.clearAllMocks();
  });

  describe('GET /events/:eventId/tickets', () => {
    test('should list all tickets for an event', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            ticketId: 'ticket-1',
            eventId: 'event-123',
            userId: 'user-1',
            ticketTypeId: 'standard',
            ticketTypeName: 'Standard Pass',
            status: 'ACTIVE',
            qrCode: 'qr123',
            createdAt: '2026-03-13T10:00:00Z'
          },
          {
            ticketId: 'ticket-2',
            eventId: 'event-123',
            userId: 'user-2',
            ticketTypeId: 'vip',
            ticketTypeName: 'VIP Pass',
            status: 'ACTIVE',
            qrCode: 'qr456',
            createdAt: '2026-03-13T10:05:00Z'
          },
          {
            ticketId: 'ticket-3',
            eventId: 'event-123',
            userId: 'user-1',
            ticketTypeId: 'standard',
            ticketTypeName: 'Standard Pass',
            status: 'CHECKED_IN',
            qrCode: 'qr789',
            checkedInAt: '2026-03-13T14:00:00Z',
            createdAt: '2026-03-13T10:10:00Z'
          }
        ],
        Count: 3
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.tickets).toHaveLength(3);
      expect(body.count).toBe(3);
      expect(body.tickets[0].ticketId).toBe('ticket-1');
    });

    test('should return empty list when no tickets exist', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [],
        Count: 0
      });

      const event: any = {
        pathParameters: { eventId: 'event-new' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.tickets).toHaveLength(0);
      expect(body.count).toBe(0);
    });

    test('should return 400 if eventId is missing', async () => {
      const event: any = {
        pathParameters: { eventId: null }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.error).toBe('eventId is required');
    });

    test('should return 400 if eventId is empty', async () => {
      const event: any = {
        pathParameters: { eventId: '' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.error).toBe('eventId is required');
    });

    test('should include ticket type information', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            ticketId: 'ticket-1',
            eventId: 'event-123',
            ticketTypeId: 'standard',
            ticketTypeName: 'Standard Pass',
            status: 'ACTIVE',
            createdAt: '2026-03-13T10:00:00Z'
          }
        ],
        Count: 1
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.tickets[0].ticketTypeId).toBe('standard');
      expect(body.tickets[0].ticketTypeName).toBe('Standard Pass');
    });

    test('should include QR code information', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            ticketId: 'ticket-1',
            eventId: 'event-123',
            qrCode: 'qr123',
            qrCodeUrl: 'https://example.com/qr/qr123',
            status: 'ACTIVE',
            createdAt: '2026-03-13T10:00:00Z'
          }
        ],
        Count: 1
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.tickets[0].qrCode).toBeDefined();
      expect(body.tickets[0].qrCodeUrl).toBeDefined();
    });

    test('should include check-in information when ticket is checked in', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            ticketId: 'ticket-1',
            eventId: 'event-123',
            status: 'CHECKED_IN',
            checkedInAt: '2026-03-13T14:30:00Z',
            createdAt: '2026-03-13T10:00:00Z'
          }
        ],
        Count: 1
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.tickets[0].checkedInAt).toBe('2026-03-13T14:30:00Z');
    });

    test('should include different ticket statuses', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            ticketId: 'ticket-active',
            eventId: 'event-123',
            status: 'ACTIVE',
            createdAt: '2026-03-13T10:00:00Z'
          },
          {
            ticketId: 'ticket-checked-in',
            eventId: 'event-123',
            status: 'CHECKED_IN',
            checkedInAt: '2026-03-13T14:00:00Z',
            createdAt: '2026-03-13T10:00:00Z'
          },
          {
            ticketId: 'ticket-cancelled',
            eventId: 'event-123',
            status: 'CANCELLED',
            createdAt: '2026-03-13T10:00:00Z'
          }
        ],
        Count: 3
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.tickets).toHaveLength(3);
    });

    test('should handle large number of tickets', async () => {
      const manyTickets = Array.from({ length: 100 }, (_, i) => ({
        ticketId: `ticket-${i}`,
        eventId: 'event-123',
        userId: `user-${i % 10}`,
        status: i % 3 === 0 ? 'CHECKED_IN' : 'ACTIVE',
        createdAt: '2026-03-13T10:00:00Z'
      }));

      __mockSend.mockResolvedValueOnce({
        Items: manyTickets,
        Count: 100
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.tickets).toHaveLength(100);
      expect(body.count).toBe(100);
    });

    test('should include userId for each ticket', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            ticketId: 'ticket-1',
            eventId: 'event-123',
            userId: 'user-john-123',
            status: 'ACTIVE',
            createdAt: '2026-03-13T10:00:00Z'
          }
        ],
        Count: 1
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.tickets[0].userId).toBe('user-john-123');
    });

    test('should include creation timestamp', async () => {
      const createdAt = '2026-03-13T10:00:00Z';

      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            ticketId: 'ticket-1',
            eventId: 'event-123',
            createdAt,
            status: 'ACTIVE'
          }
        ],
        Count: 1
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.tickets[0].createdAt).toBe(createdAt);
    });

    test('should return correct HTTP headers', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [],
        Count: 0
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.headers['Content-Type']).toBe('application/json');
      expect(result.headers['Access-Control-Allow-Origin']).toBe('*');
    });
  });

  describe('Error handling', () => {
    test('should return 500 on database error', async () => {
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
      __mockSend.mockRejectedValueOnce(new Error('DynamoDB connection failed'));

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(500);
      const body = JSON.parse(result.body);
      expect(body.error).toBeDefined();
      consoleErrorSpy.mockRestore();
    });

    test('should handle undefined Items in response', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: undefined,
        Count: 0
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.tickets).toEqual([]);
    });

    test('should handle undefined Count in response', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            ticketId: 'ticket-1',
            eventId: 'event-123',
            status: 'ACTIVE',
            createdAt: '2026-03-13T10:00:00Z'
          }
        ],
        Count: undefined
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.count).toBe(0);
    });

    test('should return JSON error message', async () => {
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation();
      __mockSend.mockRejectedValueOnce(new Error('Test error message'));

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(500);
      const body = JSON.parse(result.body);
      expect(typeof body.error).toBe('string');
      consoleErrorSpy.mockRestore();
    });
  });

  describe('Response format', () => {
    test('should return correct response structure', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [
          {
            ticketId: 'ticket-1',
            eventId: 'event-123',
            status: 'ACTIVE',
            createdAt: '2026-03-13T10:00:00Z'
          }
        ],
        Count: 1
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      expect(result.headers).toBeDefined();
      expect(result.body).toBeDefined();

      const body = JSON.parse(result.body);
      expect(body).toHaveProperty('tickets');
      expect(body).toHaveProperty('count');
    });

    test('should always return array for tickets', async () => {
      __mockSend.mockResolvedValueOnce({
        Items: [],
        Count: 0
      });

      const event: any = {
        pathParameters: { eventId: 'event-123' }
      };

      const result: any = await handler(event, {} as any, {} as any);

      const body = JSON.parse(result.body);
      expect(Array.isArray(body.tickets)).toBe(true);
    });
  });
});
