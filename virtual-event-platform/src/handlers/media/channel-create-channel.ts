import {
  IvsClient,
  CreateChannelCommand,
  CreateChannelCommandInput,
} from "@aws-sdk/client-ivs";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";

const ivsClient = new IvsClient({});
const eventBridgeClient = new EventBridgeClient({});

const ENVIRONMENT = process.env.ENVIRONMENT ?? "dev";
const RECORDING_CONFIG_ARN = process.env.RECORDING_CONFIG_ARN ?? "";
const DOMAIN_EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME ?? "";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface CreateChannelPayload {
  name: string;
  type?: "BASIC" | "STANDARD" | "ADVANCED_SD" | "ADVANCED_HD";
  latencyMode?: "LOW" | "NORMAL";
  authorized?: boolean;
  insecureIngest?: boolean;
  tags?: Record<string, string>;
}

export interface LambdaResponse {
  statusCode: number;
  body: string;
}

// ─── Core Logic ───────────────────────────────────────────────────────────────

export async function createChannel(
  payload: CreateChannelPayload
): Promise<LambdaResponse> {
  const input: CreateChannelCommandInput = {
    name: payload.name,
    type: payload.type ?? "STANDARD",
    latencyMode: payload.latencyMode ?? "LOW",
    authorized: payload.authorized ?? false,
    insecureIngest: payload.insecureIngest ?? false,
    recordingConfigurationArn: RECORDING_CONFIG_ARN || undefined,
    tags: { environment: ENVIRONMENT, ...payload.tags },
  };

  const response = await ivsClient.send(new CreateChannelCommand(input));
  const channel = response.channel;
  const streamKey = response.streamKey;

  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: DOMAIN_EVENT_BUS_NAME,
          Source: `vem.${ENVIRONMENT}.ivs`,
          DetailType: "ChannelCreated",
          Detail: JSON.stringify({
            channelArn: channel?.arn,
            channelName: channel?.name,
            channelType: channel?.type,
            latencyMode: channel?.latencyMode,
            playbackUrl: channel?.playbackUrl,
            ingestEndpoint: channel?.ingestEndpoint,
            streamKeyArn: streamKey?.arn,
            environment: ENVIRONMENT,
            createdAt: new Date().toISOString(),
          }),
        },
      ],
    })
  );

  return {
    statusCode: 201,
    body: JSON.stringify({
      channel: {
        arn: channel?.arn,
        name: channel?.name,
        type: channel?.type,
        latencyMode: channel?.latencyMode,
        playbackUrl: channel?.playbackUrl,
        ingestEndpoint: channel?.ingestEndpoint,
        authorized: channel?.authorized,
        recordingConfigurationArn: channel?.recordingConfigurationArn,
        tags: channel?.tags,
      },
      streamKey: {
        arn: streamKey?.arn,
        channelArn: streamKey?.channelArn,
        value: streamKey?.value,
        tags: streamKey?.tags,
      },
    }),
  };
}

// ─── Lambda Entry Point ───────────────────────────────────────────────────────

export const handler = async (
  event: CreateChannelPayload
): Promise<LambdaResponse> => {
  console.log("CreateChannel invoked", JSON.stringify({ name: event.name }));

  if (!event.name) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: "Missing required field: name" }),
    };
  }

  try {
    return await createChannel(event);
  } catch (err) {
    console.error("CreateChannel error", err);
    const error = err as Error;
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Internal server error", message: error.message }),
    };
  }
};