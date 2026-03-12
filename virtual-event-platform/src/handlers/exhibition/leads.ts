import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import { ulid } from 'ulid';
import { z } from 'zod';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: {
    removeUndefinedValues: true,
  },
});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

const RecordVisitSchema = z.object({
  action: z.enum(['ENTER', 'EXIT', 'PRODUCT_VIEW', 'DOWNLOAD', 'CHAT_START']),
  productId: z.string().optional(),
  contentId: z.string().optional(),
  duration: z.number().optional(),
});

const INTERACTION_SCORES: Record<string, number> = {
  BOOTH_ENTER: 5,
  BOOTH_EXIT: 0,
  PRODUCT_VIEW: 10,
  DOCUMENT_DOWNLOAD: 15,
  CHAT_START: 25,
};

interface Lead {
  leadId: string;
  boothId: string;
  exhibitorId: string;
  visitorId: string;
  eventId: string;
  score: number;
  interactions: Interaction[];
  visitorSnapshot: VisitorSnapshot;
  status: 'NEW' | 'CONTACTED' | 'QUALIFIED' | 'CONVERTED';
  capturedAt: string;
  updatedAt: string;
}

interface Interaction {
  type: string;
  timestamp: string;
  duration?: number;
  productId?: string;
  contentId?: string;
}

interface VisitorSnapshot {
  name: string;
  company: string;
  email: string;
  jobTitle: string;
  interests: string[];
}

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

async function getVisitorProfile(userId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: 'PROFILE',
      },
    })
  );

  return result.Item;
}

async function getBooth(boothId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `BOOTH#${boothId}`,
        SK: 'METADATA',
      },
    })
  );

  return result.Item;
}

async function getOrCreateLead(
  boothId: string,
  visitorId: string,
  eventId: string,
  exhibitorId: string,
  visitorProfile: any
): Promise<Lead> {
  const existingLead = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      FilterExpression: 'visitorId = :visitorId',
      ExpressionAttributeValues: {
        ':pk': `BOOTH#${boothId}`,
        ':sk': 'LEAD#',
        ':visitorId': visitorId,
      },
    })
  );

  if (existingLead.Items && existingLead.Items.length > 0) {
    return existingLead.Items[0] as Lead;
  }

  const leadId = ulid();
  const now = new Date().toISOString();

  const visitorSnapshot: VisitorSnapshot = {
    name: `${visitorProfile.firstName} ${visitorProfile.lastName}`,
    company: visitorProfile.company || '',
    email: visitorProfile.email || '',
    jobTitle: visitorProfile.jobTitle || '',
    interests: visitorProfile.interests || [],
  };

  const lead: Lead = {
    leadId,
    boothId,
    exhibitorId,
    visitorId,
    eventId,
    score: 0,
    interactions: [],
    visitorSnapshot,
    status: 'NEW',
    capturedAt: now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `BOOTH#${boothId}`,
        SK: `LEAD#${leadId}`,
        GSI1PK: `EVENT#${eventId}`,
        GSI1SK: `LEAD#${now}`,
        GSI2PK: `EXHIBITOR#${exhibitorId}`,
        GSI2SK: `LEAD#0#${leadId}`,
        entityType: 'LEAD',
        ...lead,
      },
    })
  );

  await publishDomainEvent('LeadCaptured', 'vem.exhibition.leads', {
    leadId,
    boothId,
    exhibitorId,
    visitorId,
    eventId,
    capturedAt: now,
  });

  return lead;
}

async function recordInteraction(
  lead: Lead,
  interactionType: string,
  details: { productId?: string; contentId?: string; duration?: number }
) {
  const now = new Date().toISOString();

  const interaction: Interaction = {
    type: interactionType,
    timestamp: now,
    ...details,
  };

  const interactionScore = INTERACTION_SCORES[interactionType] || 5;
  const newScore = Math.min(100, lead.score + interactionScore);

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `BOOTH#${lead.boothId}`,
        SK: `LEAD#${lead.leadId}`,
      },
      UpdateExpression:
        'SET interactions = list_append(interactions, :interaction), score = :score, updatedAt = :updatedAt, GSI2SK = :gsi2sk',
      ExpressionAttributeValues: {
        ':interaction': [interaction],
        ':score': newScore,
        ':updatedAt': now,
        ':gsi2sk': `LEAD#${newScore}#${lead.leadId}`,
      },
    })
  );

  await publishDomainEvent('LeadInteractionRecorded', 'vem.exhibition.leads', {
    leadId: lead.leadId,
    boothId: lead.boothId,
    visitorId: lead.visitorId,
    interactionType,
    previousScore: lead.score,
    newScore,
    timestamp: now,
  });

  return {
    ...lead,
    score: newScore,
    interactions: [...lead.interactions, interaction],
    updatedAt: now,
  };
}

async function recordBoothVisit(
  boothId: string,
  visitorId: string,
  input: z.infer<typeof RecordVisitSchema>
) {
  const now = new Date().toISOString();
  const booth = await getBooth(boothId);

  if (!booth) {
    throw new Error('Booth not found');
  }

  const visitorProfile = await getVisitorProfile(visitorId);

  if (!visitorProfile) {
    throw new Error('Visitor profile not found');
  }

  const interactionTypeMap: Record<string, string> = {
    ENTER: 'BOOTH_ENTER',
    EXIT: 'BOOTH_EXIT',
    PRODUCT_VIEW: 'PRODUCT_VIEW',
    DOWNLOAD: 'DOCUMENT_DOWNLOAD',
    CHAT_START: 'CHAT_START',
  };

  const interactionType = interactionTypeMap[input.action];
  const visitId = ulid();

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `BOOTH#${boothId}`,
        SK: `VISIT#${visitId}`,
        GSI1PK: `VISITOR#${visitorId}`,
        GSI1SK: `VISIT#${now}`,
        entityType: 'VISIT',
        visitId,
        boothId,
        visitorId,
        eventId: booth.eventId,
        action: input.action,
        productId: input.productId,
        contentId: input.contentId,
        duration: input.duration,
        timestamp: now,
        TTL: Math.floor(Date.now() / 1000) + 86400 * 90,
      },
    })
  );

  const lead = await getOrCreateLead(
    boothId,
    visitorId,
    booth.eventId,
    booth.exhibitorId,
    visitorProfile
  );

  const updatedLead = await recordInteraction(lead, interactionType, {
    productId: input.productId,
    contentId: input.contentId,
    duration: input.duration,
  });

  await publishDomainEvent(
    input.action === 'ENTER' ? 'BoothVisitStarted' : 'BoothInteraction',
    'vem.exhibition.visits',
    {
      visitId,
      boothId,
      visitorId,
      eventId: booth.eventId,
      action: input.action,
      timestamp: now,
    }
  );

  return {
    visitId,
    boothId,
    leadId: updatedLead.leadId,
    leadScore: updatedLead.score,
    timestamp: now,
  };
}

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const userId = getUserIdFromEvent(event);
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    if (path.match(/\/api\/v1\/booths\/[\w-]+\/visits$/) && method === 'POST') {
      const boothId = path.split('/')[4];
      const body = JSON.parse(event.body || '{}');
      const validated = RecordVisitSchema.parse(body);
      const result = await recordBoothVisit(boothId, userId, validated);
      return createResponse(201, result);
    }

    return createResponse(404, { error: 'Not found' });
  } catch (error: any) {
    console.error('Error:', error);

    if (error instanceof z.ZodError) {
  return createResponse(400, {
    error: 'Validation error',
    details: error.issues,});
    }

    if (error.message?.includes('not found')) {
      return createResponse(404, { error: error.message });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};