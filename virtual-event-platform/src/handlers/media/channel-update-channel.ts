import {
  IvsClient,
  UpdateChannelCommand,
  UpdateChannelCommandInput,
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

export interface UpdateChannelPayload {
  arn: string;
  name?: string;
  type?: "BASIC" | "STANDARD" | "ADVANCED_SD" | "ADVANCED_HD";
  latencyMode?: "LOW" | "NORMAL";
  authorized?: boolean;
  insecureIngest?: boolean;
  resetRecordingConfiguration?: boolean;
}

export interface LambdaResponse {
  statusCode: number;
  body: string;
}

// ─── Core Logic ───────────────────────────────────────────────────────────────

export async function updateChannel(
  payload: UpdateChannelPayload
): Promise<LambdaResponse> {
  const input: UpdateChannelCommandInput = {
    arn: payload.arn,
    ...(payload.name !== undefined && { name: payload.name }),
    ...(payload.type !== undefined && { type: payload.type }),
    ...(payload.latencyMode !== undefined && { latencyMode: payload.latencyMode }),
    ...(payload.authorized !== undefined && { authorized: payload.authorized }),
    ...(payload.insecureIngest !== undefined && { insecureIngest: payload.insecureIngest }),
    ...(payload.resetRecordingConfiguration === true
      ? { recordingConfigurationArn: "" }
      : payload.resetRecordingConfiguration === false
        ? { recordingConfigurationArn: RECORDING_CONFIG_ARN || undefined }
        : {}),
  };

  const response = await ivsClient.send(new UpdateChannelCommand(input));
  const channel = response.channel;

  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: DOMAIN_EVENT_BUS_NAME,
          Source: `vem.${ENVIRONMENT}.ivs`,
          DetailType: "ChannelUpdated",
          Detail: JSON.stringify({
            channelArn: channel?.arn,
            channelName: channel?.name,
            channelType: channel?.type,
            latencyMode: channel?.latencyMode,
            authorized: channel?.authorized,
            recordingConfigurationArn: channel?.recordingConfigurationArn,
            environment: ENVIRONMENT,
            updatedAt: new Date().toISOString(),
          }),
        },
      ],
    })
  );

  return {
    statusCode: 200,
    body: JSON.stringify({
      channel: {
        arn: channel?.arn,
        name: channel?.name,
        type: channel?.type,
        latencyMode: channel?.latencyMode,
        playbackUrl: channel?.playbackUrl,
        ingestEndpoint: channel?.ingestEndpoint,
        authorized: channel?.authorized,
        insecureIngest: channel?.insecureIngest,
        recordingConfigurationArn: channel?.recordingConfigurationArn,
        tags: channel?.tags,
      },
    }),
  };
}

// ─── Lambda Entry Point ───────────────────────────────────────────────────────

export const handler = async (
  event: UpdateChannelPayload
): Promise<LambdaResponse> => {
  console.log("UpdateChannel invoked", JSON.stringify({ arn: event.arn }));

  if (!event.arn) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: "Missing required field: arn" }),
    };
  }

  try {
    return await updateChannel(event);
  } catch (err) {
    const error = err as Error & { name?: string };
    if (error.name === "ResourceNotFoundException") {
      return { statusCode: 404, body: JSON.stringify({ error: "Channel not found", arn: event.arn }) };
    }
    if (error.name === "ConflictException") {
      return { statusCode: 409, body: JSON.stringify({ error: "Conflict: a live stream may be active", arn: event.arn }) };
    }
    console.error("UpdateChannel error", err);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Internal server error", message: error.message }),
    };
  }
};