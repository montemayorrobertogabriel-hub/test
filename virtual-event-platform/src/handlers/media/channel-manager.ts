import { createChannel, CreateChannelPayload } from "./channel-create-channel";
import { deleteChannel, DeleteChannelPayload } from "./channel-delete-channel";
import { getChannel, GetChannelPayload } from "./channel-get-channel";
import { listChannels, ListChannelsPayload } from "./channel-list-channels";
import { updateChannel, UpdateChannelPayload } from "./channel-update-channel";

// ─── Types ────────────────────────────────────────────────────────────────────

interface CreateChannelRequest {
  action: "CREATE_CHANNEL";
  payload: CreateChannelPayload;
}

interface DeleteChannelRequest {
  action: "DELETE_CHANNEL";
  payload: DeleteChannelPayload;
}

interface GetChannelRequest {
  action: "GET_CHANNEL";
  payload: GetChannelPayload;
}

interface ListChannelsRequest {
  action: "LIST_CHANNELS";
  payload: ListChannelsPayload;
}

interface UpdateChannelRequest {
  action: "UPDATE_CHANNEL";
  payload: UpdateChannelPayload;
}

type ChannelManagerRequest =
  | CreateChannelRequest
  | DeleteChannelRequest
  | GetChannelRequest
  | ListChannelsRequest
  | UpdateChannelRequest;

interface LambdaResponse {
  statusCode: number;
  body: string;
}

// ─── Error Classifier ─────────────────────────────────────────────────────────

function classifyError(
  err: unknown
): { statusCode: number; error: string } | null {
  const e = err as Error & { name?: string };
  if (e.name === "ResourceNotFoundException")
    return { statusCode: 404, error: "Resource not found" };
  if (e.name === "ConflictException")
    return { statusCode: 409, error: "Conflict: a live stream may be active" };
  if (e.name === "ValidationException")
    return { statusCode: 422, error: e.message };
  return null;
}

// ─── Main Handler ─────────────────────────────────────────────────────────────

export const handler = async (
  event: ChannelManagerRequest
): Promise<LambdaResponse> => {
  console.log("ChannelManager invoked", JSON.stringify({ action: event.action }));

  try {
    switch (event.action) {
      case "CREATE_CHANNEL":
        return await createChannel(event.payload);
      case "DELETE_CHANNEL":
        return await deleteChannel(event.payload);
      case "GET_CHANNEL":
        return await getChannel(event.payload);
      case "LIST_CHANNELS":
        return await listChannels(event.payload);
      case "UPDATE_CHANNEL":
        return await updateChannel(event.payload);
      default:
        return {
          statusCode: 400,
          body: JSON.stringify({
            error: "Unknown action",
            action: (event as ChannelManagerRequest).action,
          }),
        };
    }
  } catch (err) {
    const classified = classifyError(err);
    if (classified) {
      return {
        statusCode: classified.statusCode,
        body: JSON.stringify({ error: classified.error }),
      };
    }
    console.error("ChannelManager unhandled error", err);
    const error = err as Error;
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Internal server error", message: error.message }),
    };
  }
};