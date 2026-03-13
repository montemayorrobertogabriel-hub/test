import {
  IvsClient,
  GetChannelCommand,
  GetStreamKeyCommand,
  ListStreamKeysCommand,
} from "@aws-sdk/client-ivs";

const ivsClient = new IvsClient({});

const ENVIRONMENT = process.env.ENVIRONMENT ?? "dev";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface GetChannelPayload {
  arn: string;
  includeStreamKey?: boolean;
}

export interface LambdaResponse {
  statusCode: number;
  body: string;
}

// ─── Core Logic ───────────────────────────────────────────────────────────────

export async function getChannel(
  payload: GetChannelPayload
): Promise<LambdaResponse> {
  const channelResponse = await ivsClient.send(
    new GetChannelCommand({ arn: payload.arn })
  );
  const channel = channelResponse.channel;

  // Optionally fetch the associated stream key(s)
  let streamKeys: Array<{ arn?: string; channelArn?: string }> | undefined;
  if (payload.includeStreamKey) {
    const listResponse = await ivsClient.send(
      new ListStreamKeysCommand({ channelArn: payload.arn })
    );

    // Fetch full detail for each key (value field is only on GetStreamKey)
    streamKeys = await Promise.all(
      (listResponse.streamKeys ?? []).map(async (summary) => {
        const detail = await ivsClient.send(
          new GetStreamKeyCommand({ arn: summary.arn! })
        );
        return {
          arn: detail.streamKey?.arn,
          channelArn: detail.streamKey?.channelArn,
          value: detail.streamKey?.value,
          tags: detail.streamKey?.tags,
        };
      })
    );
  }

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
        recordingConfigurationArn: channel?.recordingConfigurationArn,
        state: channel?.playbackRestrictionPolicyArn,
        tags: channel?.tags,
      },
      ...(streamKeys !== undefined && { streamKeys }),
      environment: ENVIRONMENT,
    }),
  };
}

// ─── Lambda Entry Point ───────────────────────────────────────────────────────

export const handler = async (
  event: GetChannelPayload
): Promise<LambdaResponse> => {
  console.log("GetChannel invoked", JSON.stringify({ arn: event.arn }));

  if (!event.arn) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: "Missing required field: arn" }),
    };
  }

  try {
    return await getChannel(event);
  } catch (err) {
    const error = err as Error & { name?: string };
    if (error.name === "ResourceNotFoundException") {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: "Channel not found", arn: event.arn }),
      };
    }
    console.error("GetChannel error", err);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Internal server error", message: error.message }),
    };
  }
};