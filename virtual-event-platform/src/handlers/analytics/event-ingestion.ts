import { EventBridgeEvent, Handler } from "aws-lambda";
import { KinesisClient, PutRecordCommand } from "@aws-sdk/client-kinesis";

const getStreamName = () => process.env.KINESIS_STREAM_NAME!;
const getEnvironment = () => process.env.ENVIRONMENT!;

export const kinesisClient = new KinesisClient({});

interface AnalyticsRecord {
  event_id: string;
  event_type: string;
  source: string;
  timestamp: string;
  user_id?: string;
  event_context_id?: string;
  session_id?: string;
  booth_id?: string;
  detail: string;
  metadata: Record<string, string>;
  environment: string;
  ingested_at: string;
}

export const handler: Handler<
  EventBridgeEvent<string, Record<string, unknown>>
> = async (event) => {
  const detail = event.detail as Record<string, unknown>;
  const ENVIRONMENT = getEnvironment();

  const record: AnalyticsRecord = {
    event_id: event.id,
    event_type: event["detail-type"],
    source: event.source,
    timestamp: event.time,
    user_id: extractString(detail, [
      "userId",
      "user_id",
      "attendeeId",
      "exhibitorId",
      "organizerId",
    ]),
    event_context_id: extractString(detail, ["eventId", "event_id"]),
    session_id: extractString(detail, ["sessionId", "session_id"]),
    booth_id: extractString(detail, ["boothId", "booth_id"]),
    detail: JSON.stringify(detail),
    metadata: buildMetadata(event),
    environment: ENVIRONMENT,
    ingested_at: new Date().toISOString(),
  };

  const partitionKey = record.event_context_id ?? record.event_id;

  await kinesisClient.send(
    new PutRecordCommand({
      StreamName: getStreamName(),
      Data: Buffer.from(JSON.stringify(record)),
      PartitionKey: partitionKey,
    }),
  );
};

function extractString(
  obj: Record<string, unknown>,
  keys: string[],
): string | undefined {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      const val = obj[key];
      if (typeof val === "string" && val.length > 0) return val;
    }
  }
  return undefined;
}

function buildMetadata(
  event: EventBridgeEvent<string, Record<string, unknown>>,
): Record<string, string> {
  return {
    account: event.account,
    region: event.region,
    environment: getEnvironment(),
  };
}
