// src/handlers/ticketing/pricing.ts
import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
} from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';

// Initialize clients
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: {
    removeUndefinedValues: true,
  },
});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;

// Validation schema
const CalculatePriceSchema = z.object({
  eventId: z.string().min(1),
  items: z.array(
    z.object({
      ticketTypeId: z.string().min(1),
      quantity: z.number().int().min(1).max(10),
    })
  ).min(1),
  promoCode: z.string().optional(),
});

// Helper functions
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

// Calculate price handler
async function calculatePrice(input: z.infer<typeof CalculatePriceSchema>) {
  // Fetch ticket types from DynamoDB, same pattern as createOrder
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

  // Calculate subtotal, same pricing logic as createOrder
  let subtotal = 0;
  const items = ticketTypes.map((tt: any) => {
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

  // Apply promo code discount, simplified for now, ready to be extended
  let discount = 0;
  if (input.promoCode) {
    // In real implementation, validate and calculate promo discount
    discount = subtotal * 0.1; // Example: 10% off
  }

  const total = subtotal - discount;

  // Return price breakdown only, no DynamoDB writes, no events published
  return {
    items,
    subtotal,
    discount,
    total,
    currency: 'USD',
    promoCode: input.promoCode,
    calculatedAt: new Date().toISOString(),
  };
}

// Main handler
export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    if (path.match(/\/api\/v1\/orders\/calculate-price$/) && method === 'POST') {
      const body = JSON.parse(event.body || '{}');
      const validated = CalculatePriceSchema.parse(body);
      const result = await calculatePrice(validated);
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

    return createResponse(500, { error: 'Internal server error' });
  }
};