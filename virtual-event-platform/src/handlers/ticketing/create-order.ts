// src/handlers/ticketing/api.ts
import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  PutCommand,
  UpdateCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import { ulid } from 'ulid';
import { z } from 'zod';

// Initialize clients
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: {
    removeUndefinedValues: true,
  },
});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

// Validation schemas
const CreateOrderSchema = z.object({
  eventId: z.string().min(1),
  items: z.array(
    z.object({
      ticketTypeId: z.string().min(1),
      quantity: z.number().int().min(1).max(10),
    })
  ).min(1),
  promoCode: z.string().optional(),
  idempotencyKey: z.string().min(1),
});

const CheckInSchema = z.object({
  location: z.string().min(1),
  deviceId: z.string().optional(),
});

// Types
interface Order {
  orderId: string;
  userId: string;
  eventId: string;
  items: OrderItem[];
  subtotal: number;
  discount: number;
  total: number;
  currency: string;
  status: 'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'REFUNDED';
  promoCode?: string;
  paymentIntentId?: string;
  createdAt: string;
  updatedAt: string;
}

interface OrderItem {
  ticketTypeId: string;
  ticketTypeName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

interface Ticket {
  ticketId: string;
  orderId: string;
  userId: string;
  eventId: string;
  ticketTypeId: string;
  ticketTypeName: string;
  qrCode: string;
  qrCodeUrl: string;
  status: 'ACTIVE' | 'CHECKED_IN' | 'CANCELLED';
  checkedInAt?: string;
  createdAt: string;
}

// Helper functions
function getUserIdFromEvent(event: any): string {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  return claims?.sub || claims?.['cognito:username'];
}

function createResponse(statusCode: number, body: any) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
    body: JSON.stringify(body),
  };
}

async function publishDomainEvent(
  eventType: string,
  source: string,
  detail: any
) {
  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS_NAME,
          Source: source,
          DetailType: eventType,
          Detail: JSON.stringify(detail),
          Time: new Date(),
        },
      ],
    })
  );
}

// Handlers
async function listOrders(userId: string, eventId?: string) {
  const params: any = {
    TableName: TABLE_NAME,
    IndexName: 'GSI1',
    KeyConditionExpression: 'GSI1PK = :pk',
    ExpressionAttributeValues: {
      ':pk': `USER#${userId}`,
    },
    ScanIndexForward: false,
  };

  if (eventId) {
    params.FilterExpression = 'eventId = :eventId';
    params.ExpressionAttributeValues[':eventId'] = eventId;
  }

  const result = await docClient.send(new QueryCommand(params));
  return result.Items || [];
}

async function getOrder(orderId: string, userId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: 'METADATA',
      },
    })
  );

  if (!result.Item || result.Item.userId !== userId) {
    return null;
  }

  return result.Item;
}

async function createOrder(userId: string, input: z.infer<typeof CreateOrderSchema>) {
  const orderId = ulid();
  const now = new Date().toISOString();

  // Idempotency check — prevents duplicate orders if same request is sent twice
  const existingOrder = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND GSI2SK = :sk',
      ExpressionAttributeValues: {
        ':pk': `IDEMPOTENCY#${input.idempotencyKey}`,
        ':sk': `USER#${userId}`,
      },
    })
  );

  if (existingOrder.Items && existingOrder.Items.length > 0) {
    // Return existing order instead of creating a new one
    return existingOrder.Items[0];
  }

  // Fetch ticket types from DynamoDB based on eventId and ticketTypeId
  const ticketTypes = await Promise.all(
    input.items.map(async (item) => {
      const result = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME,
          Key: {
            PK: `EVENT#${input.eventId}`,
            SK: `TICKETTYPE#${item.ticketTypeId}`,
          },
        })
      );
      return { ...result.Item, requestedQuantity: item.quantity };
    })
  );

  // Calculate subtotal — price x quantity per line item
  let subtotal = 0;
  const orderItems: OrderItem[] = ticketTypes.map((tt: any) => {
    const lineTotal = tt.price * tt.requestedQuantity;
    subtotal += lineTotal;
    return {
      ticketTypeId: tt.ticketTypeId,
      ticketTypeName: tt.name,
      quantity: tt.requestedQuantity,
      unitPrice: tt.price,
      lineTotal,
    };
  });

  // Apply promo code discount 
  let discount = 0;
  if (input.promoCode) {
    // 
    discount = subtotal * 0.1; // Example: 10% off
  }

  const total = subtotal - discount;

  // Build order object
  const order: Order = {
    orderId,
    userId,
    eventId: input.eventId,
    items: orderItems,
    subtotal,
    discount,
    total,
    currency: 'USD',
    status: 'PENDING',
    promoCode: input.promoCode,
    createdAt: now,
    updatedAt: now,
  };

  // Save order to DynamoDB with GSI keys for querying
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `ORDER#${orderId}`,
        SK: 'METADATA',
        GSI1PK: `USER#${userId}`,
        GSI1SK: `ORDER#${now}`,
        GSI2PK: `IDEMPOTENCY#${input.idempotencyKey}`,
        GSI2SK: `USER#${userId}`,
        GSI3PK: `EVENT#${input.eventId}`,
        GSI3SK: `ORDER#${order.status}#${orderId}`,
        entityType: 'ORDER',
        ...order,
        TTL: Math.floor(Date.now() / 1000) + 86400 * 30, // 30 days for pending orders
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    })
  );

  // Publish OrderCreated event to EventBridge for notifications and analytics
  await publishDomainEvent('OrderCreated', 'vem.ticketing.orders', {
    orderId,
    userId,
    eventId: input.eventId,
    items: orderItems,
    total,
    currency: 'USD',
    createdAt: now,
  });

  return order;
}

async function getTicket(ticketId: string, userId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `TICKET#${ticketId}`,
        SK: 'METADATA',
      },
    })
  );

  if (!result.Item || result.Item.userId !== userId) {
    return null;
  }

  return result.Item;
}

async function listTickets(userId: string, eventId?: string) {
  const params: any = {
    TableName: TABLE_NAME,
    IndexName: 'GSI1',
    KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
    ExpressionAttributeValues: {
      ':pk': `USER#${userId}`,
      ':sk': 'TICKET#',
    },
  };

  if (eventId) {
    params.FilterExpression = 'eventId = :eventId';
    params.ExpressionAttributeValues[':eventId'] = eventId;
  }

  const result = await docClient.send(new QueryCommand(params));
  return result.Items || [];
}

async function checkInTicket(
  ticketId: string,
  operatorId: string,
  input: z.infer<typeof CheckInSchema>
) {
  const now = new Date().toISOString();
  const scanId = ulid();

  // Get and validate ticket
  const ticket = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `TICKET#${ticketId}`,
        SK: 'METADATA',
      },
    })
  );

  if (!ticket.Item) {
    throw new Error('Ticket not found');
  }

  if (ticket.Item.status === 'CHECKED_IN') {
    throw new Error('Ticket already checked in');
  }

  if (ticket.Item.status === 'CANCELLED') {
    throw new Error('Ticket is cancelled');
  }

  // Update ticket status
  await docClient.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Update: {
            TableName: TABLE_NAME,
            Key: {
              PK: `TICKET#${ticketId}`,
              SK: 'METADATA',
            },
            UpdateExpression:
              'SET #status = :status, checkedInAt = :checkedInAt, updatedAt = :updatedAt',
            ConditionExpression: '#status = :currentStatus',
            ExpressionAttributeNames: {
              '#status': 'status',
            },
            ExpressionAttributeValues: {
              ':status': 'CHECKED_IN',
              ':currentStatus': 'ACTIVE',
              ':checkedInAt': now,
              ':updatedAt': now,
            },
          },
        },
        {
          Put: {
            TableName: TABLE_NAME,
            Item: {
              PK: `EVENT#${ticket.Item.eventId}`,
              SK: `CHECKIN#${scanId}`,
              GSI1PK: `TICKET#${ticketId}`,
              GSI1SK: `CHECKIN#${now}`,
              entityType: 'CHECKIN',
              scanId,
              ticketId,
              userId: ticket.Item.userId,
              eventId: ticket.Item.eventId,
              operatorId,
              location: input.location,
              deviceId: input.deviceId,
              checkedInAt: now,
            },
          },
        },
      ],
    })
  );

  // Publish event
  await publishDomainEvent('TicketCheckedIn', 'vem.ticketing.checkin', {
    ticketId,
    userId: ticket.Item.userId,
    eventId: ticket.Item.eventId,
    location: input.location,
    deviceId: input.deviceId,
    operatorId,
    checkedInAt: now,
  });

  return {
    ticketId,
    status: 'CHECKED_IN',
    checkedInAt: now,
    attendee: {
      name: ticket.Item.attendeeName,
      ticketType: ticket.Item.ticketTypeName,
    },
  };
}

// Main handler
export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const userId = getUserIdFromEvent(event);
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    // Health check
    if (path === '/health') {
      return createResponse(200, { status: 'healthy' });
    }

    // Route handling
    if (path.match(/\/api\/v1\/orders$/) && method === 'GET') {
      const eventId = event.queryStringParameters?.eventId;
      const orders = await listOrders(userId, eventId);
      return createResponse(200, { items: orders });
    }

    if (path.match(/\/api\/v1\/orders$/) && method === 'POST') {
      const body = JSON.parse(event.body || '{}');
      const validated = CreateOrderSchema.parse(body);
      const order = await createOrder(userId, validated);
      return createResponse(201, order);
    }

    if (path.match(/\/api\/v1\/orders\/[\w-]+$/) && method === 'GET') {
      const orderId = path.split('/').pop()!;
      const order = await getOrder(orderId, userId);
      if (!order) {
        return createResponse(404, { error: 'Order not found' });
      }
      return createResponse(200, order);
    }

    if (path.match(/\/api\/v1\/tickets$/) && method === 'GET') {
      const eventId = event.queryStringParameters?.eventId;
      const tickets = await listTickets(userId, eventId);
      return createResponse(200, { items: tickets });
    }

    if (path.match(/\/api\/v1\/tickets\/[\w-]+$/) && method === 'GET') {
      const ticketId = path.split('/').pop()!;
      const ticket = await getTicket(ticketId, userId);
      if (!ticket) {
        return createResponse(404, { error: 'Ticket not found' });
      }
      return createResponse(200, ticket);
    }

    if (path.match(/\/api\/v1\/tickets\/[\w-]+\/check-in$/) && method === 'POST') {
      const ticketId = path.split('/')[4];
      const body = JSON.parse(event.body || '{}');
      const validated = CheckInSchema.parse(body);
      const result = await checkInTicket(ticketId, userId, validated);
      return createResponse(200, result);
    }

    return createResponse(404, { error: 'Not found' });
  } catch (error: any) {
    console.error('Error:', error);

    if (error instanceof z.ZodError) {
      return createResponse(400, {
        error: 'Validation error',
        details: error.issues,
      });
    }

    if (error.name === 'ConditionalCheckFailedException') {
      return createResponse(409, { error: 'Conflict - resource was modified' });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};