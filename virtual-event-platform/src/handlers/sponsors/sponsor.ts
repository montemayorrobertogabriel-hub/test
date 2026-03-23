// src/handlers/sponsors/sponsor.ts
import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  GetCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import {
  Sponsor,
  SponsorContract,
  CreateSponsorInput,
  CreateContractInput,
} from './types';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

// ── Helpers ──────────────────────────────────────────────

function generateId(): string {
  return crypto.randomUUID();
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
  try {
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
  } catch (error) {
    console.warn(`[WARN] Failed to publish domain event: ${eventType}`, error);
  }
}

// ── Sponsor Operations ───────────────────────────────────

async function createSponsor(
  eventId: string,
  input: CreateSponsorInput,
  userId: string
): Promise<Sponsor> {
  const sponsorId = generateId();
  const now = new Date().toISOString();

  const sponsor: Sponsor = {
    sponsorId,
    organizationId: input.organizationId,
    eventId,
    packageId: input.packageId,
    name: input.name,
    description: input.description,
    logoUrl: input.logoUrl,
    websiteUrl: input.websiteUrl,
    contactEmail: input.contactEmail,
    status: 'PENDING',
    createdAt: now,
    updatedAt: now,
  };

  // Write sponsor metadata record
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `SPONSOR#${sponsorId}`,
        SK: 'METADATA',
        GSI1PK: `EVENT#${eventId}#STATUS#PENDING`,
        GSI1SK: now,
        ...sponsor,
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    })
  );

  // Write event-sponsor lookup record
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `EVENT#${eventId}`,
        SK: `SPONSOR#${sponsorId}`,
        sponsorId,
        eventId,
        name: input.name,
        status: 'PENDING',
        createdAt: now,
      },
    })
  );

  return sponsor;
}

async function getSponsor(
  eventId: string,
  sponsorId: string
): Promise<Sponsor | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `SPONSOR#${sponsorId}`,
        SK: 'METADATA',
      },
    })
  );

  if (!result.Item || result.Item.eventId !== eventId) return null;

  const item = result.Item;
  return {
    sponsorId: item.sponsorId,
    organizationId: item.organizationId,
    eventId: item.eventId,
    packageId: item.packageId,
    name: item.name,
    description: item.description,
    logoUrl: item.logoUrl,
    websiteUrl: item.websiteUrl,
    contactEmail: item.contactEmail,
    contract: item.contract,
    status: item.status,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

async function listSponsorsByEvent(eventId: string): Promise<Sponsor[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `EVENT#${eventId}`,
        ':sk': 'SPONSOR#',
      },
      ScanIndexForward: true,
    })
  );

  return (result.Items || []).map((item: any) => ({
    sponsorId: item.sponsorId,
    eventId: item.eventId,
    name: item.name,
    status: item.status,
    createdAt: item.createdAt,
  })) as Sponsor[];
}

async function updateSponsorStatus(
  eventId: string,
  sponsorId: string,
  newStatus: string
): Promise<Sponsor> {
  const now = new Date().toISOString();

  const result = await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `SPONSOR#${sponsorId}`,
        SK: 'METADATA',
      },
      UpdateExpression:
        'SET #status = :newStatus, updatedAt = :now, GSI1PK = :gsi1pk',
      ExpressionAttributeNames: {
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':newStatus': newStatus,
        ':now': now,
        ':gsi1pk': `EVENT#${eventId}#STATUS#${newStatus}`,
        ':eventId': eventId,
      },
      ConditionExpression: 'attribute_exists(PK) AND eventId = :eventId',
      ReturnValues: 'ALL_NEW',
    })
  );

  const item = result.Attributes!;
  return {
    sponsorId: item.sponsorId,
    organizationId: item.organizationId,
    eventId: item.eventId,
    packageId: item.packageId,
    name: item.name,
    description: item.description,
    logoUrl: item.logoUrl,
    websiteUrl: item.websiteUrl,
    contactEmail: item.contactEmail,
    contract: item.contract,
    status: item.status,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

// ── Contract Operations ──────────────────────────────────

async function createContract(
  eventId: string,
  sponsorId: string,
  input: CreateContractInput
): Promise<SponsorContract> {
  const contractId = generateId();
  const now = new Date().toISOString();

  const contract: SponsorContract = {
    contractId,
    sponsorId,
    signedAt: now,
    signedBy: input.signedBy,
    terms: input.terms,
    value: input.value,
    paymentStatus: 'PENDING',
  };

  // Store contract as separate item
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `SPONSOR#${sponsorId}`,
        SK: `CONTRACT#${contractId}`,
        ...contract,
      },
      ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
    })
  );

  // Update sponsor with contract reference
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `SPONSOR#${sponsorId}`,
        SK: 'METADATA',
      },
      UpdateExpression: 'SET contract = :contract, updatedAt = :now',
      ExpressionAttributeValues: {
        ':contract': contract,
        ':now': now,
        ':eventId': eventId,
      },
      ConditionExpression: 'attribute_exists(PK) AND eventId = :eventId',
    })
  );

  return contract;
}

async function getContract(
  eventId: string,
  sponsorId: string
): Promise<SponsorContract | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `SPONSOR#${sponsorId}`,
        ':sk': 'CONTRACT#',
      },
      Limit: 1,
    })
  );

  if (!result.Items || result.Items.length === 0) return null;

  const item = result.Items[0];
  return {
    contractId: item.contractId,
    sponsorId: item.sponsorId,
    signedAt: item.signedAt,
    signedBy: item.signedBy,
    terms: item.terms,
    value: item.value,
    paymentStatus: item.paymentStatus,
  };
}

// ── Route Handler ────────────────────────────────────────

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const userId = getUserIdFromEvent(event);
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    // POST /api/v1/events/{eventId}/sponsors
    if (
      path.match(/\/api\/v1\/events\/[\w-]+\/sponsors$/) &&
      method === 'POST'
    ) {
      const eventId = path.split('/')[4];
      const body = JSON.parse(event.body || '{}');

      if (!body.organizationId || !body.packageId || !body.name || !body.contactEmail) {
        return createResponse(400, {
          error: 'organizationId, packageId, name, and contactEmail are required',
        });
      }

      const sponsor = await createSponsor(eventId, body, userId);

      await publishDomainEvent('SponsorCreated', 'vem.sponsors', {
        sponsorId: sponsor.sponsorId,
        eventId,
        organizationId: sponsor.organizationId,
        packageId: sponsor.packageId,
        status: sponsor.status,
        createdBy: userId,
        createdAt: sponsor.createdAt,
      });

      return createResponse(201, { item: sponsor });
    }

    // GET /api/v1/events/{eventId}/sponsors
    if (
      path.match(/\/api\/v1\/events\/[\w-]+\/sponsors$/) &&
      method === 'GET'
    ) {
      const eventId = path.split('/')[4];
      const sponsors = await listSponsorsByEvent(eventId);

      return createResponse(200, { items: sponsors });
    }

    // GET /api/v1/events/{eventId}/sponsors/{sponsorId}
    if (
      path.match(/\/api\/v1\/events\/[\w-]+\/sponsors\/[\w-]+$/) &&
      method === 'GET'
    ) {
      const eventId = path.split('/')[4];
      const sponsorId = path.split('/')[6];

      const sponsor = await getSponsor(eventId, sponsorId);

      if (!sponsor) {
        return createResponse(404, { error: 'Sponsor not found' });
      }

      return createResponse(200, { item: sponsor });
    }

    // PATCH /api/v1/events/{eventId}/sponsors/{sponsorId}
    if (
      path.match(/\/api\/v1\/events\/[\w-]+\/sponsors\/[\w-]+$/) &&
      method === 'PATCH'
    ) {
      const eventId = path.split('/')[4];
      const sponsorId = path.split('/')[6];
      const body = JSON.parse(event.body || '{}');

      if (!body.status) {
        return createResponse(400, { error: 'status is required' });
      }

      const validStatuses = ['PENDING', 'APPROVED', 'ACTIVE', 'EXPIRED', 'CANCELLED'];
      if (!validStatuses.includes(body.status)) {
        return createResponse(400, {
          error: `Invalid status. Must be one of: ${validStatuses.join(', ')}`,
        });
      }

      const sponsor = await updateSponsorStatus(eventId, sponsorId, body.status);

      await publishDomainEvent('SponsorStatusUpdated', 'vem.sponsors', {
        sponsorId,
        eventId,
        newStatus: body.status,
        updatedBy: userId,
        updatedAt: new Date().toISOString(),
      });

      return createResponse(200, { item: sponsor });
    }

    // POST /api/v1/events/{eventId}/sponsors/{sponsorId}/contract
    if (
      path.match(/\/api\/v1\/events\/[\w-]+\/sponsors\/[\w-]+\/contract$/) &&
      method === 'POST'
    ) {
      const eventId = path.split('/')[4];
      const sponsorId = path.split('/')[6];
      const body = JSON.parse(event.body || '{}');

      if (!body.terms || !body.value || !body.signedBy) {
        return createResponse(400, {
          error: 'terms, value, and signedBy are required',
        });
      }

      const contract = await createContract(eventId, sponsorId, body);

      await publishDomainEvent('ContractSigned', 'vem.sponsors', {
        contractId: contract.contractId,
        sponsorId,
        eventId,
        value: contract.value,
        signedBy: contract.signedBy,
        signedAt: contract.signedAt,
      });

      return createResponse(201, { item: contract });
    }

    // GET /api/v1/events/{eventId}/sponsors/{sponsorId}/contract
    if (
      path.match(/\/api\/v1\/events\/[\w-]+\/sponsors\/[\w-]+\/contract$/) &&
      method === 'GET'
    ) {
      const eventId = path.split('/')[4];
      const sponsorId = path.split('/')[6];

      const contract = await getContract(eventId, sponsorId);

      if (!contract) {
        return createResponse(404, { error: 'Contract not found' });
      }

      return createResponse(200, { item: contract });
    }

    return createResponse(404, { error: 'Not found' });
  } catch (error: any) {
    console.error('Error:', error);

    if (error.name === 'ConditionalCheckFailedException') {
      return createResponse(409, { error: 'Conflict — resource already exists or condition not met' });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};