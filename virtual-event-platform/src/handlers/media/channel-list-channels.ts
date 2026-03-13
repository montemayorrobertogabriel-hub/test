import {
  IvsClient,
  ListChannelsCommand,
  ListChannelsCommandInput,
} from "@aws-sdk/client-ivs";

const ivsClient = new IvsClient({});

const ENVIRONMENT = process.env.ENVIRONMENT ?? "dev";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ListChannelsPayload {
  filterByName?: string;
  filterByRecordingConfigurationArn?: string;
  maxResults?: number;
  nextToken?: string;
}

export interface LambdaResponse {
  statusCode: number;
  body: string;
}

// ─── Core Logic ───────────────────────────────────────────────────────────────

export async function listChannels(
  payload: ListChannelsPayload
): Promise<LambdaResponse> {
  const input: ListChannelsCommandInput = {
    filterByName: payload.filterByName,
    filterByRecordingConfigurationArn: payload.filterByRecordingConfigurationArn,
    maxResults: payload.maxResults ?? 50,
    nextToken: payload.nextToken,
  };

  const response = await ivsClient.send(new ListChannelsCommand(input));
  const channels = (response.channels ?? []).map((ch) => ({
    arn: ch.arn,
    name: ch.name,
    type: ch.type,
    latencyMode: ch.latencyMode,
    authorized: ch.authorized,
    recordingConfigurationArn: ch.recordingConfigurationArn,
    tags: ch.tags,
  }));

  return {
    statusCode: 200,
    body: JSON.stringify({
      channels,
      count: channels.length,
      nextToken: response.nextToken ?? null,
      environment: ENVIRONMENT,
    }),
  };
}

// ─── Lambda Entry Point ───────────────────────────────────────────────────────

export const handler = async (
  event: ListChannelsPayload
): Promise<LambdaResponse> => {
  console.log("ListChannels invoked", JSON.stringify(event));

  try {
    return await listChannels(event);
  } catch (err) {
    console.error("ListChannels error", err);
    const error = err as Error;
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Internal server error", message: error.message }),
    };
  }
};