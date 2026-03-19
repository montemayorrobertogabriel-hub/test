// src/handlers/sponsors/assets.ts
import { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { EventBridgeClient, PutEventsCommand } from "@aws-sdk/client-eventbridge";
import { ulid } from "ulid";
import { z } from "zod";
import { createResponse } from "../../shared/utils/http";

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const s3 = new S3Client({});
const eb = new EventBridgeClient({});

const TABLE = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS = process.env.DOMAIN_EVENT_BUS_NAME!;
const UPLOADS_BUCKET = process.env.UPLOADS_BUCKET_NAME!;
const ASSETS_PREFIX = process.env.SPONSOR_ASSETS_PREFIX ?? "sponsors/";
const PRESIGNED_TTL = parseInt(process.env.PRESIGNED_URL_EXPIRES_SECONDS ?? "300", 10);
const GSI_BY_LOCATION = process.env.GSI_ACTIVE_PLACEMENT_BY_LOCATION!; // GSI4

const ALLOWED_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "video/mp4",
  "video/webm",
  "model/gltf-binary", // 3D assets
  "model/gltf+json",
]);

const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB hard ceiling

const AssetTypeSchema = z.enum(["STATIC_IMAGE", "ANIMATED_GIF", "VIDEO", "INTERACTIVE_3D", "LOGO"]);

const GenerateUploadUrlSchema = z.object({
  fileName: z.string().min(1).max(255),
  mimeType: z.string().refine((v) => ALLOWED_MIME_TYPES.has(v), {
    message: "MIME type not permitted",
  }),
  fileSizeBytes: z.number().int().positive().max(MAX_FILE_SIZE_BYTES),
  assetType: AssetTypeSchema,
});

const RegisterAssetSchema = z.object({
  assetId: z.string().min(1), // matches the key returned from generateUploadUrl
  altText: z.string().max(500).optional(),
  dimensions: z
    .object({
      width: z.number().positive(),
      height: z.number().positive(),
    })
    .optional(),
});

const ActivatePlacementSchema = z.object({
  assetId: z.string().min(1),
  eventId: z.string().min(1),
  startDate: z.string().datetime(),
  endDate: z.string().datetime(),
  clickUrl: z.string().url().optional(),
});

async function emit(detailType: string, detail: Record<string, unknown>) {
  await eb.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS,
          Source: "vem.sponsors.placements",
          DetailType: detailType,
          Detail: JSON.stringify(detail),
          Time: new Date(),
        },
      ],
    })
  );
}

/**
 * buildS3Key
 * Constructs the S3 object key following the scoped prefix pattern.
 * sponsors/{sponsorId}/assets/{assetId}/{fileName}
 * This matches the IAM policy prefix restriction in sponsors-stack.ts.
 */
function buildS3Key(sponsorId: string, assetId: string, fileName: string): string {
  // Sanitise fileName to prevent path traversal
  const safeFileName = fileName.replace(/[^a-zA-Z0-9._\-]/g, "_");
  return `${ASSETS_PREFIX}${sponsorId}/assets/${assetId}/${safeFileName}`;
}

/**
 * generateUploadUrl
 * Returns a short-lived presigned S3 PUT URL.
 * The Lambda itself never receives the file binary — the browser/app uploads
 * directly to S3, keeping this Lambda fast and payload-free.
 *
 * Security guarantees:
 *   1. Only permitted MIME types are accepted (enforced by Zod schema above).
 *   2. ContentType is pinned in the presigned URL — S3 rejects mismatches.
 *   3. The key is scoped under sponsors/{sponsorId}/ matching the IAM policy.
 *   4. URL expires in PRESIGNED_TTL seconds (default 300).
 */
async function generateUploadUrl(
  sponsorId: string,
  input: z.infer<typeof GenerateUploadUrlSchema>
) {
  const assetId = ulid();
  const s3Key = buildS3Key(sponsorId, assetId, input.fileName);

  const command = new PutObjectCommand({
    Bucket: UPLOADS_BUCKET,
    Key: s3Key,
    ContentType: input.mimeType,
    ContentLength: input.fileSizeBytes,
    Metadata: {
      sponsorId,
      assetId,
      assetType: input.assetType,
    },
    // Enforce server-side KMS encryption on every upload
    ServerSideEncryption: "aws:kms",
  });

  const uploadUrl = await getSignedUrl(s3, command, { expiresIn: PRESIGNED_TTL });

  return {
    assetId,
    uploadUrl,
    s3Key,
    expiresInSeconds: PRESIGNED_TTL,
  };
}

/**
 * registerAsset
 * Called by the frontend AFTER the binary is uploaded to S3 to persist
 * the SponsorAsset metadata record in DynamoDB.
 * Also appends assetId to the Sponsor.assets[] list atomically.
 */
async function registerAsset(sponsorId: string, input: z.infer<typeof RegisterAssetSchema>) {
  const now = new Date().toISOString();

  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          Put: {
            TableName: TABLE,
            Item: {
              PK: `SPONSOR#${sponsorId}`,
              SK: `ASSET#${input.assetId}`,
              entityType: "SPONSOR_ASSET",
              assetId: input.assetId,
              sponsorId,
              url: `https://cdn.placeholder/${buildS3Key(sponsorId, input.assetId, "file")}`,
              altText: input.altText ?? "",
              dimensions: input.dimensions ?? null,
              status: "PENDING_REVIEW", // approval workflow hook point
              approvedAt: null,
              createdAt: now,
              updatedAt: now,
            },
            ConditionExpression: "attribute_not_exists(PK)",
          },
        },
        {
          // Append assetId to Sponsor.assets list
          Update: {
            TableName: TABLE,
            Key: { PK: `SPONSOR#${sponsorId}`, SK: "METADATA" },
            UpdateExpression:
              "SET assets = list_append(if_not_exists(assets, :empty), :newAsset), updatedAt = :u",
            ConditionExpression: "attribute_exists(PK)",
            ExpressionAttributeValues: {
              ":empty": [],
              ":newAsset": [input.assetId],
              ":u": now,
            },
          },
        },
      ],
    })
  );

  await emit("AssetUploaded", { assetId: input.assetId, sponsorId });
  return { assetId: input.assetId, status: "PENDING_REVIEW" };
}

/**
 * listAssets
 * Returns all SponsorAsset items for a given sponsor.
 * Queries the base table directly via PK = SPONSOR#{sponsorId} + SK begins_with ASSET#.
 */
async function listAssets(sponsorId: string) {
  const result = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :prefix)",
      ExpressionAttributeValues: {
        ":pk": `SPONSOR#${sponsorId}`,
        ":prefix": "ASSET#",
      },
    })
  );
  return result.Items ?? [];
}

/**
 * activatePlacement
 * Atomically:
 *   1. Writes the ActivePlacement item (with GSI4 keys for location queries).
 *   2. Appends placementId to Sponsor.placements[].
 * Uses TransactWriteItems so both writes are atomic — a partial failure
 * never leaves the Sponsor aggregate and GSI4 in an inconsistent state.
 */
async function activatePlacement(
  sponsorId: string,
  placementId: string,
  input: z.infer<typeof ActivatePlacementSchema>
) {
  const now = new Date().toISOString();

  // Fetch placement definition to get its location type for GSI4
  const placDef = await ddb.send(
    new GetCommand({
      TableName: TABLE,
      Key: {
        PK: `EVENT#${input.eventId}`,
        SK: `PLACEMENT#${placementId}`,
      },
    })
  );
  if (!placDef.Item) throw new Error(`Placement ${placementId} not found`);

  const locationType: string = placDef.Item.location;

  await ddb.send(
    new TransactWriteCommand({
      TransactItems: [
        {
          // Write ActivePlacement entity
          Put: {
            TableName: TABLE,
            Item: {
              PK: `SPONSOR#${sponsorId}`,
              SK: `ACTIVE_PLACEMENT#${placementId}`,
              // GSI4 — query by event + location type
              GSI4PK: `EVENT#${input.eventId}#LOC#${locationType}`,
              GSI4SK: `ACTIVE#${input.startDate}#${placementId}`,
              entityType: "ACTIVE_PLACEMENT",
              placementId,
              assetId: input.assetId,
              sponsorId,
              eventId: input.eventId,
              startDate: input.startDate,
              endDate: input.endDate,
              clickUrl: input.clickUrl ?? null,
              impressions: 0,
              clicks: 0,
              status: "ACTIVE",
              createdAt: now,
              updatedAt: now,
            },
            // Prevent double-activation of the same placement
            ConditionExpression: "attribute_not_exists(PK)",
          },
        },
        {
          // Append placementId to Sponsor.placements[]
          Update: {
            TableName: TABLE,
            Key: { PK: `SPONSOR#${sponsorId}`, SK: "METADATA" },
            UpdateExpression:
              "SET placements = list_append(if_not_exists(placements, :empty), :pl), updatedAt = :u",
            ConditionExpression: "attribute_exists(PK)",
            ExpressionAttributeValues: {
              ":empty": [],
              ":pl": [placementId],
              ":u": now,
            },
          },
        },
      ],
    })
  );

  await emit("PlacementActivated", {
    placementId,
    sponsorId,
    eventId: input.eventId,
    locationType,
    startDate: input.startDate,
  });
  return { placementId, sponsorId, status: "ACTIVE", startDate: input.startDate };
}

/**
 * deactivatePlacement
 * Soft-deletes the ActivePlacement by updating its status to INACTIVE
 * and removing it from the GSI4 hot path by clearing GSI4PK.
 *
 * TODO: Dev 3 — decide whether to hard-delete the item or keep it for
 *   audit purposes. If keeping, clear GSI4PK/GSI4SK to remove from index.
 */
async function deactivatePlacement(sponsorId: string, placementId: string) {
  const now = new Date().toISOString();

  await ddb.send(
    new UpdateCommand({
      TableName: TABLE,
      Key: {
        PK: `SPONSOR#${sponsorId}`,
        SK: `ACTIVE_PLACEMENT#${placementId}`,
      },
      UpdateExpression: "SET #st = :inactive, updatedAt = :u REMOVE GSI4PK, GSI4SK",
      ConditionExpression: "attribute_exists(PK) AND #st = :active",
      ExpressionAttributeNames: { "#st": "status" },
      ExpressionAttributeValues: {
        ":inactive": "INACTIVE",
        ":active": "ACTIVE",
        ":u": now,
      },
    })
  );

  await emit("PlacementDeactivated", { placementId, sponsorId, deactivatedAt: now });
  return { placementId, status: "INACTIVE" };
}

/**
 * listActiveByLocation
 * Queries GSI4 to retrieve all active placements for a given event and
 * optional location type.  This is the primary read path for the frontend
 * to render sponsor banners in the virtual venue.
 *
 * GSI4PK = EVENT#{eventId}#LOC#{locationType}
 * GSI4SK between ACTIVE#{from}#{} and ACTIVE#{to}#{}
 */
async function listActiveByLocation(eventId: string, locationType: string, fromDate?: string) {
  const gsi4pk = `EVENT#${eventId}#LOC#${locationType}`;

  const result = await ddb.send(
    new QueryCommand({
      TableName: TABLE,
      IndexName: GSI_BY_LOCATION,
      KeyConditionExpression: fromDate
        ? "GSI4PK = :pk AND GSI4SK >= :from"
        : "GSI4PK = :pk AND begins_with(GSI4SK, :prefix)",
      ExpressionAttributeValues: fromDate
        ? { ":pk": gsi4pk, ":from": `ACTIVE#${fromDate}` }
        : { ":pk": gsi4pk, ":prefix": "ACTIVE#" },
    })
  );

  return result.Items ?? [];
}

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const method = event.requestContext.http.method.toUpperCase();
    const rawPath = event.rawPath;
    const qs = event.queryStringParameters ?? {};

    // POST /api/v1/sponsors/{sponsorId}/assets/upload-url
    const uploadUrlMatch = rawPath.match(/^\/api\/v1\/sponsors\/([\w-]+)\/assets\/upload-url$/);
    if (method === "POST" && uploadUrlMatch) {
      const body = GenerateUploadUrlSchema.parse(JSON.parse(event.body ?? "{}"));
      const result = await generateUploadUrl(uploadUrlMatch[1], body);
      return createResponse(200, result);
    }

    // POST /api/v1/sponsors/{sponsorId}/assets
    const assetPostMatch = rawPath.match(/^\/api\/v1\/sponsors\/([\w-]+)\/assets$/);
    if (method === "POST" && assetPostMatch) {
      const body = RegisterAssetSchema.parse(JSON.parse(event.body ?? "{}"));
      const result = await registerAsset(assetPostMatch[1], body);
      return createResponse(201, { asset: result });
    }

    // GET /api/v1/sponsors/{sponsorId}/assets
    const assetListMatch = rawPath.match(/^\/api\/v1\/sponsors\/([\w-]+)\/assets$/);
    if (method === "GET" && assetListMatch) {
      const assets = await listAssets(assetListMatch[1]);
      return createResponse(200, { assets });
    }

    // POST /api/v1/sponsors/{sponsorId}/placements/{plId}/activate
    const activateMatch = rawPath.match(
      /^\/api\/v1\/sponsors\/([\w-]+)\/placements\/([\w-]+)\/activate$/
    );
    if (method === "POST" && activateMatch) {
      const body = ActivatePlacementSchema.parse(JSON.parse(event.body ?? "{}"));
      const result = await activatePlacement(activateMatch[1], activateMatch[2], body);
      return createResponse(201, { activePlacement: result });
    }

    // DELETE /api/v1/sponsors/{sponsorId}/placements/{plId}
    const deactivateMatch = rawPath.match(/^\/api\/v1\/sponsors\/([\w-]+)\/placements\/([\w-]+)$/);
    if (method === "DELETE" && deactivateMatch) {
      const result = await deactivatePlacement(deactivateMatch[1], deactivateMatch[2]);
      return createResponse(200, { activePlacement: result });
    }

    // GET /api/v1/events/{eventId}/active-placements?locationType=LOBBY_BANNER&from=2026-01-01
    const activePlacementsMatch = rawPath.match(/^\/api\/v1\/events\/([\w-]+)\/active-placements$/);
    if (method === "GET" && activePlacementsMatch) {
      if (!qs.locationType) {
        return createResponse(400, {
          error: "locationType query parameter is required",
        });
      }
      const placements = await listActiveByLocation(
        activePlacementsMatch[1],
        qs.locationType,
        qs.from
      );
      return createResponse(200, { placements });
    }

    return createResponse(404, { error: "Route not found" });
  } catch (err: any) {
    console.error("[sponsors/assets] Error:", err);
    if (err instanceof z.ZodError)
      return createResponse(400, { error: "Validation error", details: err.issues });
    if (err.message?.includes("not found")) return createResponse(404, { error: err.message });
    if (err.name === "ConditionalCheckFailedException")
      return createResponse(409, {
        error: "Placement already active or precondition failed",
      });
    if (err.name === "TransactionCanceledException")
      return createResponse(409, {
        error: "Activation conflict — check placement and sponsor exist",
      });
    return createResponse(500, { error: "Internal server error" });
  }
};
