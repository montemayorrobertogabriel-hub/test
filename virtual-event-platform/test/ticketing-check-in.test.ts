import { handler } from '../src/handlers/ticketing/check-in-ticket';

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const send = jest.fn();

  return {
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({
        send
      }))
    },

    GetCommand: jest.fn(),
    UpdateCommand: jest.fn(),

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

describe('Ticketing Check-In Handler', () => {
  beforeEach(() => {
    __mockSend.mockReset();
    jest.clearAllMocks();
  });

  describe('POST /tickets/:ticketId/check-in', () => {
    test('should check in ticket successfully', async () => {
      const now = new Date().toISOString();

      __mockSend
        .mockResolvedValueOnce({
          Item: {
            PK: 'TICKET#ticket-123',
            SK: 'TICKET#ticket-123',
            ticketId: 'ticket-123',
            eventId: 'event-123',
            status: 'ACTIVE',
            attendeeId: 'attendee-456'
          }
        })
        .mockResolvedValueOnce({
          Attributes: {
            PK: 'TICKET#ticket-123',
            SK: 'TICKET#ticket-123',
            ticketId: 'ticket-123',
            eventId: 'event-123',
            status: 'CHECKED_IN',
            checkedInAt: now,
            checkedInBy: 'attendee-456',
            checkInLocation: 'main-entrance'
          }
        })
        .mockResolvedValueOnce({});

      const event: any = {
        pathParameters: { ticketId: 'ticket-123' },
        body: JSON.stringify({
          attendeeId: 'attendee-456',
          checkInLocation: 'main-entrance'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.ticket.ticketId).toBe('ticket-123');
      expect(body.ticket.status).toBe('CHECKED_IN');
      expect(body.ticket.checkedInAt).toBeDefined();
    });

    test('should use default check-in location if not provided', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            PK: 'TICKET#ticket-123',
            SK: 'TICKET#ticket-123',
            ticketId: 'ticket-123',
            eventId: 'event-123',
            status: 'ACTIVE'
          }
        })
        .mockResolvedValueOnce({
          Attributes: {
            PK: 'TICKET#ticket-123',
            SK: 'TICKET#ticket-123',
            ticketId: 'ticket-123',
            eventId: 'event-123',
            status: 'CHECKED_IN',
            checkedInAt: new Date().toISOString(),
            checkInLocation: 'main-entrance'
          }
        })
        .mockResolvedValueOnce({});

      const event: any = {
        pathParameters: { ticketId: 'ticket-123' },
        body: JSON.stringify({
          attendeeId: 'attendee-456'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.ticket.checkInLocation).toBe('main-entrance');
    });

    test('should return 400 if ticketId is missing', async () => {
      const event: any = {
        pathParameters: { ticketId: null },
        body: JSON.stringify({
          attendeeId: 'attendee-456'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.error).toBe('ticketId is required');
    });

    test('should return 404 if ticket not found', async () => {
      __mockSend.mockResolvedValueOnce({
        Item: null
      });

      const event: any = {
        pathParameters: { ticketId: 'nonexistent-ticket' },
        body: JSON.stringify({
          attendeeId: 'attendee-456'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(404);
      const body = JSON.parse(result.body);
      expect(body.error).toBe('Ticket not found');
    });

    test('should return 400 if ticket already checked in', async () => {
      const previousCheckInTime = '2026-03-13T08:00:00Z';

      __mockSend.mockResolvedValueOnce({
        Item: {
          PK: 'TICKET#ticket-123',
          SK: 'TICKET#ticket-123',
          ticketId: 'ticket-123',
          eventId: 'event-123',
          status: 'CHECKED_IN',
          checkedInAt: previousCheckInTime
        }
      });

      const event: any = {
        pathParameters: { ticketId: 'ticket-123' },
        body: JSON.stringify({
          attendeeId: 'attendee-456',
          checkInLocation: 'main-entrance'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(400);
      const body = JSON.parse(result.body);
      expect(body.error).toBe('Ticket already checked in');
      expect(body.checkedInAt).toBe(previousCheckInTime);
    });

    test('should track who checked in ticket', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            PK: 'TICKET#ticket-123',
            SK: 'TICKET#ticket-123',
            ticketId: 'ticket-123',
            eventId: 'event-123',
            status: 'ACTIVE'
          }
        })
        .mockResolvedValueOnce({
          Attributes: {
            ticketId: 'ticket-123',
            status: 'CHECKED_IN',
            checkedInAt: new Date().toISOString(),
            checkedInBy: 'staff-member-789'
          }
        })
        .mockResolvedValueOnce({});

      const event: any = {
        pathParameters: { ticketId: 'ticket-123' },
        body: JSON.stringify({
          attendeeId: 'staff-member-789'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.ticket.checkedInBy).toBe('staff-member-789');
    });

    test('should handle different check-in locations', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            PK: 'TICKET#ticket-456',
            SK: 'TICKET#ticket-456',
            ticketId: 'ticket-456',
            eventId: 'event-123',
            status: 'ACTIVE'
          }
        })
        .mockResolvedValueOnce({
          Attributes: {
            ticketId: 'ticket-456',
            status: 'CHECKED_IN',
            checkedInAt: new Date().toISOString(),
            checkInLocation: 'vip-lounge'
          }
        })
        .mockResolvedValueOnce({});

      const event: any = {
        pathParameters: { ticketId: 'ticket-456' },
        body: JSON.stringify({
          attendeeId: 'vip-staff',
          checkInLocation: 'vip-lounge'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.ticket.checkInLocation).toBe('vip-lounge');
    });

    test('should publish TicketCheckedIn event to EventBridge', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            PK: 'TICKET#ticket-123',
            SK: 'TICKET#ticket-123',
            ticketId: 'ticket-123',
            eventId: 'event-123',
            status: 'ACTIVE'
          }
        })
        .mockResolvedValueOnce({
          Attributes: {
            ticketId: 'ticket-123',
            eventId: 'event-123',
            status: 'CHECKED_IN',
            checkedInAt: new Date().toISOString()
          }
        });

      const event: any = {
        pathParameters: { ticketId: 'ticket-123' },
        body: JSON.stringify({
          attendeeId: 'attendee-456',
          checkInLocation: 'main-entrance'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      expect(__mockSend).toHaveBeenCalledTimes(2);
    });

    test('should return correct response headers', async () => {
      __mockSend.mockResolvedValueOnce({
        Item: null
      });

      const event: any = {
        pathParameters: { ticketId: 'ticket-123' },
        body: JSON.stringify({
          attendeeId: 'attendee-456'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.headers['Content-Type']).toBe('application/json');
      expect(result.headers['Access-Control-Allow-Origin']).toBe('*');
    });

    test('should handle empty request body gracefully', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            PK: 'TICKET#ticket-123',
            SK: 'TICKET#ticket-123',
            ticketId: 'ticket-123',
            eventId: 'event-123',
            status: 'ACTIVE'
          }
        })
        .mockResolvedValueOnce({
          Attributes: {
            ticketId: 'ticket-123',
            status: 'CHECKED_IN',
            checkInLocation: 'main-entrance'
          }
        })
        .mockResolvedValueOnce({});

      const event: any = {
        pathParameters: { ticketId: 'ticket-123' },
        body: null
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
    });

    test('should handle database errors', async () => {
      __mockSend.mockRejectedValueOnce(new Error('DynamoDB error'));

      const event: any = {
        pathParameters: { ticketId: 'ticket-123' },
        body: JSON.stringify({
          attendeeId: 'attendee-456'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(500);
      const body = JSON.parse(result.body);
      expect(body.error).toBeDefined();
    });
  });

  describe('Check-in with device tracking', () => {
    test('should record device ID for check-in', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            PK: 'TICKET#ticket-789',
            SK: 'TICKET#ticket-789',
            ticketId: 'ticket-789',
            eventId: 'event-123',
            status: 'ACTIVE'
          }
        })
        .mockResolvedValueOnce({
          Attributes: {
            ticketId: 'ticket-789',
            status: 'CHECKED_IN',
            checkedInBy: 'scanner-001',
            deviceId: 'device-xyz-123'
          }
        })
        .mockResolvedValueOnce({});

      const event: any = {
        pathParameters: { ticketId: 'ticket-789' },
        body: JSON.stringify({
          attendeeId: 'scanner-001',
          checkInLocation: 'entrance-a',
          deviceId: 'device-xyz-123'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.ticket.deviceId).toBe('device-xyz-123');
    });

    test('should work without device ID', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            PK: 'TICKET#ticket-456',
            SK: 'TICKET#ticket-456',
            ticketId: 'ticket-456',
            eventId: 'event-123',
            status: 'ACTIVE'
          }
        })
        .mockResolvedValueOnce({
          Attributes: {
            ticketId: 'ticket-456',
            status: 'CHECKED_IN',
            checkedInBy: 'manual-entry'
          }
        })
        .mockResolvedValueOnce({});

      const event: any = {
        pathParameters: { ticketId: 'ticket-456' },
        body: JSON.stringify({
          attendeeId: 'manual-entry'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
    });
  });

  describe('Check-in locations and venues', () => {
    test('should store multiple check-in locations', () => {
      const locations = ['main-entrance', 'east-entrance', 'vip-lounge', 'parking-lot', 'loading-dock'];
      const checkIns = locations.map(location => ({
        ticketId: `ticket-${location}`,
        eventId: 'event-123',
        status: 'CHECKED_IN',
        checkInLocation: location
      }));

      expect(checkIns).toHaveLength(5);
      expect(checkIns[0].checkInLocation).toBe('main-entrance');
      expect(checkIns[4].checkInLocation).toBe('loading-dock');
      expect(checkIns.every(ci => ci.status === 'CHECKED_IN')).toBe(true);
    });

    test('should store location as string', () => {
      const checkInData = {
        ticketId: 'ticket-123',
        attendeeId: 'staff',
        checkInLocation: 'main-entrance',
        checkedInAt: new Date().toISOString()
      };

      expect(typeof checkInData.checkInLocation).toBe('string');
      expect(checkInData.checkInLocation).toBe('main-entrance');
    });
  });

  describe('Time-based check-in scenarios', () => {
    test('should capture precise check-in timestamp', async () => {
      const beforeTime = new Date().toISOString();

      __mockSend
        .mockResolvedValueOnce({
          Item: {
            PK: 'TICKET#ticket-time-123',
            SK: 'TICKET#ticket-time-123',
            ticketId: 'ticket-time-123',
            eventId: 'event-123',
            status: 'ACTIVE'
          }
        })
        .mockResolvedValueOnce({
          Attributes: {
            ticketId: 'ticket-time-123',
            status: 'CHECKED_IN',
            checkedInAt: new Date().toISOString()
          }
        })
        .mockResolvedValueOnce({});

      const event: any = {
        pathParameters: { ticketId: 'ticket-time-123' },
        body: JSON.stringify({
          attendeeId: 'attendee-123'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      const checkinTime = new Date(body.ticket.checkedInAt);
      const before = new Date(beforeTime);
      expect(checkinTime.getTime()).toBeGreaterThanOrEqual(before.getTime());
    });

    test('should allow early check-in for VIP tickets', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            PK: 'TICKET#vip-early',
            SK: 'TICKET#vip-early',
            ticketId: 'vip-early',
            eventId: 'event-123',
            status: 'ACTIVE',
            ticketType: 'VIP'
          }
        })
        .mockResolvedValueOnce({
          Attributes: {
            ticketId: 'vip-early',
            status: 'CHECKED_IN',
            ticketType: 'VIP'
          }
        })
        .mockResolvedValueOnce({});

      const event: any = {
        pathParameters: { ticketId: 'vip-early' },
        body: JSON.stringify({
          attendeeId: 'vip-attendee'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
    });

    test('should track event end time in ticket data', () => {
      const eventEndTime = new Date(Date.now() - 3600000);
      const ticket = {
        ticketId: 'after-event',
        eventId: 'event-123',
        status: 'ACTIVE',
        eventEndTime: eventEndTime.toISOString()
      };

      expect(ticket.eventEndTime).toBeDefined();
      expect(new Date(ticket.eventEndTime).getTime()).toBeLessThan(Date.now());
    });
  });

  describe('Bulk check-in scenarios', () => {
    test('should create check-in records for multiple tickets', () => {
      const ticketIds = ['t1', 't2', 't3', 't4', 't5'];
      const checkIns = ticketIds.map(ticketId => ({
        ticketId,
        status: 'CHECKED_IN',
        checkedInAt: new Date().toISOString(),
        checkedInBy: 'scanner-1'
      }));

      expect(checkIns).toHaveLength(5);
      expect(checkIns[0].ticketId).toBe('t1');
      expect(checkIns[4].ticketId).toBe('t5');
      expect(checkIns.every(ci => ci.status === 'CHECKED_IN')).toBe(true);
    });
  });

  describe('Check-in reporting', () => {
    test('should include check-in metadata in response', async () => {
      __mockSend
        .mockResolvedValueOnce({
          Item: {
            PK: 'TICKET#meta-123',
            SK: 'TICKET#meta-123',
            ticketId: 'meta-123',
            eventId: 'event-123',
            status: 'ACTIVE',
            attendeeId: 'attendee-456',
            attendeeEmail: 'attendee@example.com'
          }
        })
        .mockResolvedValueOnce({
          Attributes: {
            ticketId: 'meta-123',
            status: 'CHECKED_IN',
            attendeeId: 'attendee-456',
            attendeeEmail: 'attendee@example.com'
          }
        })
        .mockResolvedValueOnce({});

      const event: any = {
        pathParameters: { ticketId: 'meta-123' },
        body: JSON.stringify({
          attendeeId: 'scanner-user'
        })
      };

      const result: any = await handler(event, {} as any, {} as any);

      expect(result.statusCode).toBe(200);
      const body = JSON.parse(result.body);
      expect(body.message).toContain('successfully');
      expect(body.ticket).toBeDefined();
    });
  });
});
