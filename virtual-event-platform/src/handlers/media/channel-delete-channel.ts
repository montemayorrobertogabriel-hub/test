import {
  IvsClient,
  DeleteChannelCommand,
  ListStreamKeysCommand,
  DeleteStreamKeyCommand,
} from "@aws-sdk/client-ivs";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";

const ivsClient = new IvsClient({});
const eventBridgeClient = new EventBridgeClient({});

const ENVIRONMENT = process.env.ENVIRONMENT ?? "dev";
const DOMAIN_EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME ?? "";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface DeleteChannelPayload {
  arn: string;
}

export interface LambdaResponse {
  statusCode: number;
  body: string;
}

// ─── Core Logic ───────────────────────────────────────────────────────────────

export async function deleteChannel(
  payload: DeleteChannelPayload
): Promise<LambdaResponse> {
  // IVS requires all stream keys to be removed before the channel can be deleted
  const listKeysResponse = await ivsClient.send(
    new ListStreamKeysCommand({ channelArn: payload.arn })
  );

  const streamKeys = listKeysResponse.streamKeys ?? [];
  await Promise.all(
    streamKeys.map((key) =>
      ivsClient.send(new DeleteStreamKeyCommand({ arn: key.arn! }))
    )
  );

  await ivsClient.send(new DeleteChannelCommand({ arn: payload.arn }));

  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: DOMAIN_EVENT_BUS_NAME,
          Source: `vem.${ENVIRONMENT}.ivs`,
          DetailType: "ChannelDeleted",
          Detail: JSON.stringify({
            channelArn: payload.arn,
            deletedStreamKeyArns: streamKeys.map((k) => k.arn),
            environment: ENVIRONMENT,
            deletedAt: new Date().toISOString(),
          }),
        },
      ],
    })
  );

  return {
    statusCode: 200,
    body: JSON.stringify({
      deleted: true,
      channelArn: payload.arn,
      deletedStreamKeys: streamKeys.length,
    }),
  };
}

// ─── Lambda Entry Point ───────────────────────────────────────────────────────

export const handler = async (
  event: DeleteChannelPayload
): Promise<LambdaResponse> => {
  console.log("DeleteChannel invoked", JSON.stringify({ arn: event.arn }));

  if (!event.arn) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: "Missing required field: arn" }),
    };
  }

  try {
    return await deleteChannel(event);
  } catch (err) {
    const error = err as Error & { name?: string };
    if (error.name === "ResourceNotFoundException") {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: "Channel not found", arn: event.arn }),
      };
    }
    console.error("DeleteChannel error", err);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Internal server error", message: error.message }),
    };
  }
};