// src/handlers/sponsors/packages.ts
import { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { randomUUID } from "crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";

import { createResponse } from "../../shared/utils/http";
import type {
  CreatePlacementRequest,
  CreateSponsorPackageRequest,
  PlacementAllocation,
  PlacementDefinition,
  PurchasePackageRequest,
} from "./types";

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

type HttpEventV2 = Parameters<APIGatewayProxyHandlerV2>[0];

function parseJsonBody<T>(event: HttpEventV2): T {
  if (!event.body) return {} as T;
  return JSON.parse(event.body) as T;
}

function stripKeys<T extends Record<string, unknown>>(item: T): Omit<T, "PK" | "SK"> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { PK, SK, ...rest } = item as any;
  return rest;
}

async function publishDomainEvent(
  source: string,
  detailType: string,
  detail: Record<string, unknown>
) {
  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS_NAME,
          Source: source,
          DetailType: detailType,
          Detail: JSON.stringify(detail),
          Time: new Date(),
        },
      ],
    })
  );
}

// ── Placements ────────────────────────────────────────────

async function createPlacement(body: CreatePlacementRequest) {
  if (!body.eventId || !body.name || !body.location || !body.type || body.totalSlots == null) {
    return createResponse(400, {
      error: "eventId, name, location, type, and totalSlots are required",
    });
  }

  const now = new Date().toISOString();
  const placementId = `pl_${randomUUID()}`;

  const placement: PlacementDefinition = {
    placementId,
    eventId: body.eventId,
    name: body.name,
    location: body.location,
    type: body.type,
    dimensions: body.dimensions,
    specifications: body.specifications,
    totalSlots: body.totalSlots,
    availableSlots: body.totalSlots,
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `EVENT#${body.eventId}`,
        SK: `PLACEMENT#${placementId}`,
        entityType: "PLACEMENT_DEFINITION",
        ...placement,
      },
      ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
    })
  );

  return createResponse(201, { item: placement });
}

async function listPlacements(eventId: string) {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: {
        ":pk": `EVENT#${eventId}`,
        ":sk": "PLACEMENT#",
      },
      ScanIndexForward: true,
    })
  );

  return createResponse(200, {
    items: (result.Items ?? []).map((i) => stripKeys(i as any)),
    count: result.Count ?? 0,
  });
}

// ── Sponsor Packages ──────────────────────────────────────

async function assertPlacementsExist(eventId: string, placements: PlacementAllocation[]) {
  for (const placementRef of placements) {
    const res = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVENT#${eventId}`,
          SK: `PLACEMENT#${placementRef.placementId}`,
        },
      })
    );

    if (!res.Item) {
      return createResponse(400, { error: `Placement not found: ${placementRef.placementId}` });
    }
  }

  return null;
}

async function createSponsorPackage(eventId: string, body: CreateSponsorPackageRequest) {
  if (!body.name || !body.tier || body.price == null || body.availability == null) {
    return createResponse(400, { error: "name, tier, price, and availability are required" });
  }

  const placements = body.placements ?? [];
  const benefits = body.benefits ?? [];

  const placementsErr = await assertPlacementsExist(eventId, placements);
  if (placementsErr) return placementsErr;

  const packageId = `pkg_${randomUUID()}`;
  const now = new Date().toISOString();

  const item = {
    PK: `EVENT#${eventId}`,
    SK: `SPONSOR_PACKAGE#${packageId}`,
    entityType: "SPONSOR_PACKAGE",
    packageId,
    eventId,
    name: body.name,
    tier: body.tier,
    price: body.price,
    benefits,
    placements,
    availability: body.availability,
    sold: 0,
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: item,
      ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
    })
  );

  return createResponse(201, { item: stripKeys(item) });
}

async function listSponsorPackages(eventId: string) {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: {
        ":pk": `EVENT#${eventId}`,
        ":sk": "SPONSOR_PACKAGE#",
      },
      ScanIndexForward: true,
    })
  );

  return createResponse(200, {
    items: (result.Items ?? []).map((i) => stripKeys(i as any)),
    count: result.Count ?? 0,
  });
}

async function getSponsorPackage(eventId: string, pkgId: string) {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${eventId}`,
        SK: `SPONSOR_PACKAGE#${pkgId}`,
      },
    })
  );

  if (!result.Item) {
    return createResponse(404, { error: "Sponsor package not found" });
  }

  const pkg = result.Item as any;
  const placementDetails: Array<{
    allocation: PlacementAllocation;
    placement: PlacementDefinition | null;
  }> = [];

  for (const allocation of (pkg.placements ?? []) as PlacementAllocation[]) {
    const placement = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVENT#${eventId}`,
          SK: `PLACEMENT#${allocation.placementId}`,
        },
      })
    );

    placementDetails.push({
      allocation,
      placement: placement.Item ? (stripKeys(placement.Item as any) as any) : null,
    });
  }

  return createResponse(200, {
    item: {
      ...stripKeys(pkg),
      placementDetails,
    },
  });
}

async function purchaseSponsorPackage(
  eventId: string,
  pkgId: string,
  body: PurchasePackageRequest
) {
  if (!body.sponsorId) {
    return createResponse(400, { error: "sponsorId is required" });
  }

  const packageKey = {
    PK: `EVENT#${eventId}`,
    SK: `SPONSOR_PACKAGE#${pkgId}`,
  };

  const packageResult = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: packageKey,
    })
  );

  if (!packageResult.Item) {
    return createResponse(404, { error: "Sponsor package not found" });
  }

  const pkg = packageResult.Item as any;
  const availabilityLeft = Number(pkg.availability) - Number(pkg.sold);

  if (availabilityLeft <= 0) {
    return createResponse(409, { error: "Package is sold out" });
  }

  // Preflight validate placement inventory for clearer errors (transaction still enforces ACID)
  for (const allocation of (pkg.placements ?? []) as PlacementAllocation[]) {
    const placementResult = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `EVENT#${eventId}`,
          SK: `PLACEMENT#${allocation.placementId}`,
        },
      })
    );

    if (!placementResult.Item) {
      return createResponse(400, { error: `Placement not found: ${allocation.placementId}` });
    }

    if (Number((placementResult.Item as any).availableSlots) < Number(allocation.quantity)) {
      return createResponse(409, {
        error: `Not enough placement slots for ${allocation.placementId}`,
      });
    }
  }

  const now = new Date().toISOString();
  const purchaseId = `purchase_${randomUUID()}`;

  const transactItems: any[] = [
    {
      Update: {
        TableName: TABLE_NAME,
        Key: packageKey,
        UpdateExpression: "SET sold = sold + :one, updatedAt = :now",
        ConditionExpression: "sold < availability",
        ExpressionAttributeValues: {
          ":one": 1,
          ":now": now,
        },
      },
    },
  ];

  for (const allocation of (pkg.placements ?? []) as PlacementAllocation[]) {
    transactItems.push({
      Update: {
        TableName: TABLE_NAME,
        Key: {
          PK: `EVENT#${eventId}`,
          SK: `PLACEMENT#${allocation.placementId}`,
        },
        UpdateExpression: "SET availableSlots = availableSlots - :qty, updatedAt = :now",
        ConditionExpression: "availableSlots >= :qty",
        ExpressionAttributeValues: {
          ":qty": allocation.quantity,
          ":now": now,
        },
      },
    });

    transactItems.push({
      Put: {
        TableName: TABLE_NAME,
        Item: {
          PK: `SPONSOR#${body.sponsorId}`,
          SK: `PLACEMENT_ALLOCATION#${allocation.placementId}#${purchaseId}`,
          entityType: "PLACEMENT_ALLOCATION",
          sponsorId: body.sponsorId,
          eventId,
          packageId: pkgId,
          purchaseId,
          placementId: allocation.placementId,
          quantity: allocation.quantity,
          createdAt: now,
        },
        ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
      },
    });
  }

  transactItems.push({
    Put: {
      TableName: TABLE_NAME,
      Item: {
        PK: `SPONSOR#${body.sponsorId}`,
        SK: `PACKAGE_PURCHASE#${purchaseId}`,
        entityType: "SPONSOR_PACKAGE_PURCHASE",
        sponsorId: body.sponsorId,
        eventId,
        packageId: pkgId,
        purchaseId,
        tier: pkg.tier,
        price: pkg.price,
        purchasedAt: now,
      },
      ConditionExpression: "attribute_not_exists(PK) AND attribute_not_exists(SK)",
    },
  });

  await docClient.send(
    new TransactWriteCommand({
      TransactItems: transactItems,
    })
  );

  await publishDomainEvent("vem.sponsors.packages", "PackagePurchased", {
    sponsorId: body.sponsorId,
    eventId,
    packageId: pkgId,
    tier: pkg.tier,
    price: pkg.price,
    purchasedAt: now,
  });

  for (const allocation of (pkg.placements ?? []) as PlacementAllocation[]) {
    await publishDomainEvent("vem.sponsors.placements", "PlacementAllocated", {
      sponsorId: body.sponsorId,
      eventId,
      packageId: pkgId,
      placementId: allocation.placementId,
      quantity: allocation.quantity,
      allocatedAt: now,
    });
  }

  return createResponse(201, {
    message: "Sponsor package purchased successfully",
    purchaseId,
    sponsorId: body.sponsorId,
    eventId,
    packageId: pkgId,
  });
}

// ── Route Handler ────────────────────────────────────────

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    // POST /api/v1/placements
    if (path === "/api/v1/placements" && method === "POST") {
      const body = parseJsonBody<CreatePlacementRequest>(event);
      return await createPlacement(body);
    }

    // GET /api/v1/placements?eventId=...
    if (path === "/api/v1/placements" && method === "GET") {
      const eventId = event.queryStringParameters?.eventId;
      if (!eventId) return createResponse(400, { error: "eventId is required" });
      return await listPlacements(eventId);
    }

    // POST /api/v1/events/{eventId}/sponsor-packages
    if (path.match(/\/api\/v1\/events\/[\w-]+\/sponsor-packages$/) && method === "POST") {
      const eventId = path.split("/")[4];
      const body = parseJsonBody<CreateSponsorPackageRequest>(event);
      return await createSponsorPackage(eventId, body);
    }

    // GET /api/v1/events/{eventId}/sponsor-packages
    if (path.match(/\/api\/v1\/events\/[\w-]+\/sponsor-packages$/) && method === "GET") {
      const eventId = path.split("/")[4];
      return await listSponsorPackages(eventId);
    }

    // GET /api/v1/events/{eventId}/sponsor-packages/{pkgId}
    if (path.match(/\/api\/v1\/events\/[\w-]+\/sponsor-packages\/[\w-]+$/) && method === "GET") {
      const eventId = path.split("/")[4];
      const pkgId = path.split("/")[6];
      return await getSponsorPackage(eventId, pkgId);
    }

    // POST /api/v1/events/{eventId}/sponsor-packages/{pkgId}/purchase
    if (
      path.match(/\/api\/v1\/events\/[\w-]+\/sponsor-packages\/[\w-]+\/purchase$/) &&
      method === "POST"
    ) {
      const eventId = path.split("/")[4];
      const pkgId = path.split("/")[6];
      const body = parseJsonBody<PurchasePackageRequest>(event);
      return await purchaseSponsorPackage(eventId, pkgId, body);
    }

    return createResponse(404, { error: "Not found" });
  } catch (error: any) {
    console.error("packages handler error:", error);

    if (error?.name === "ConditionalCheckFailedException") {
      return createResponse(409, { error: "Conflict — condition not met" });
    }

    return createResponse(500, { error: "Internal server error" });
  }
};
