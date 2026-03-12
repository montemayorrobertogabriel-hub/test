// src/handlers/ticketing/api.ts

import { DynamoDBClient } from "@aws-sdk/client-dynamodb"
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  PutCommand
} from "@aws-sdk/lib-dynamodb"

import {
  EventBridgeClient,
  PutEventsCommand
} from "@aws-sdk/client-eventbridge"

import { ulid } from "ulid"
import { z } from "zod"


// --------------------------------------------------
// AWS CLIENTS
// --------------------------------------------------

const dynamoClient = new DynamoDBClient({})

const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: {
    removeUndefinedValues: true
  }
})

const eventBridgeClient = new EventBridgeClient({})

const TABLE_NAME = process.env.MAIN_TABLE_NAME!
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!


// --------------------------------------------------
// VALIDATION SCHEMAS
// --------------------------------------------------

const _CreateOrderSchema = z.object({
  eventId: z.string().min(1),

  items: z
    .array(
      z.object({
        ticketTypeId: z.string().min(1),
        quantity: z.number().int().min(1).max(10)
      })
    )
    .min(1),

  promoCode: z.string().optional(),
  idempotencyKey: z.string().min(1)
})


const _CheckInSchema = z.object({
  location: z.string().min(1),
  deviceId: z.string().optional()
})


// --------------------------------------------------
// TYPES
// --------------------------------------------------

interface Order {
  orderId: string
  userId: string
  eventId: string
  items: OrderItem[]

  subtotal: number
  discount: number
  total: number
  currency: string

  status: "PENDING" | "CONFIRMED" | "CANCELLED" | "REFUNDED"

  promoCode?: string
  paymentIntentId?: string

  createdAt: string
  updatedAt: string
}


interface OrderItem {
  ticketTypeId: string
  ticketTypeName: string
  quantity: number
  unitPrice: number
  lineTotal: number
}


interface _Ticket {
  ticketId: string
  orderId: string
  userId: string
  eventId: string

  ticketTypeId: string
  ticketTypeName: string

  qrCode: string
  qrCodeUrl: string

  status: "ACTIVE" | "CHECKED_IN" | "CANCELLED"

  checkedInAt?: string
  createdAt: string
}


// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function _getUserIdFromEvent(event: any): string {
  const claims = event.requestContext?.authorizer?.jwt?.claims
  return claims?.sub || claims?.["cognito:username"]
}

//to add allow methods and headers
function _createResponse(statusCode: number, body: any) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*"
    },
    body: JSON.stringify(body)
  }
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
          Time: new Date()
        }
      ]
    })
  )
}


// --------------------------------------------------
// ORDER OPERATIONS
// --------------------------------------------------

async function _listOrders(userId: string, eventId?: string) {

  const params: any = {
    TableName: TABLE_NAME,
    IndexName: "GSI1",
    KeyConditionExpression: "GSI1PK = :pk",

    ExpressionAttributeValues: {
      ":pk": `USER#${userId}`
    },

    ScanIndexForward: false
  }

  if (eventId) {
    params.FilterExpression = "eventId = :eventId"
    params.ExpressionAttributeValues[":eventId"] = eventId
  }

  const result = await docClient.send(new QueryCommand(params))
  return result.Items || []
}


async function _getOrder(orderId: string, userId: string) {

  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `ORDER#${orderId}`,
        SK: "METADATA"
      }
    })
  )

  if (!result.Item || result.Item.userId !== userId) {
    return null
  }

  return result.Item
}


// --------------------------------------------------
// CREATE ORDER
// --------------------------------------------------

async function _createOrder(
  userId: string,
  input: z.infer<typeof _CreateOrderSchema>
) {

  const orderId = ulid()
  const now = new Date().toISOString()


  // Check idempotency

  const existingOrder = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: "GSI2",

      KeyConditionExpression: "GSI2PK = :pk AND GSI2SK = :sk",

      ExpressionAttributeValues: {
        ":pk": `IDEMPOTENCY#${input.idempotencyKey}`,
        ":sk": `USER#${userId}`
      }
    })
  )

  if (existingOrder.Items && existingOrder.Items.length > 0) {
    return existingOrder.Items[0]
  }


  // Get ticket types

  const ticketTypes = await Promise.all(
    input.items.map(async (item) => {

      const result = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME,
          Key: {
            PK: `EVENT#${input.eventId}`,
            SK: `TICKETTYPE#${item.ticketTypeId}`
          }
        })
      )

      return {
        ...result.Item,
        requestedQuantity: item.quantity
      }

    })
  )


  // Calculate totals

  let subtotal = 0

  const orderItems: OrderItem[] = ticketTypes.map((tt: any) => {

    const lineTotal = tt.price * tt.requestedQuantity
    subtotal += lineTotal

    return {
      ticketTypeId: tt.ticketTypeId,
      ticketTypeName: tt.name,
      quantity: tt.requestedQuantity,
      unitPrice: tt.price,
      lineTotal
    }

  })


  // Promo discount

  let discount = 0

  if (input.promoCode) {
    discount = subtotal * 0.1
  }

  const total = subtotal - discount


  const order: Order = {
    orderId,
    userId,
    eventId: input.eventId,

    items: orderItems,

    subtotal,
    discount,
    total,

    currency: "USD",
    status: "PENDING",

    promoCode: input.promoCode,

    createdAt: now,
    updatedAt: now
  }


  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,

      Item: {
        PK: `ORDER#${orderId}`,
        SK: "METADATA",

        GSI1PK: `USER#${userId}`,
        GSI1SK: `ORDER#${now}`,

        GSI2PK: `IDEMPOTENCY#${input.idempotencyKey}`,
        GSI2SK: `USER#${userId}`,

        GSI3PK: `EVENT#${input.eventId}`,
        GSI3SK: `ORDER#${order.status}#${orderId}`,

        entityType: "ORDER",
        ...order,

        TTL: Math.floor(Date.now() / 1000) + 86400 * 30
      },

      ConditionExpression: "attribute_not_exists(PK)"
    })
  )


  await publishDomainEvent(
    "OrderCreated",
    "vem.ticketing.orders",
    {
      orderId,
      userId,
      eventId: input.eventId,
      items: orderItems,
      total,
      currency: "USD",
      createdAt: now
    }
  )


  return order
}