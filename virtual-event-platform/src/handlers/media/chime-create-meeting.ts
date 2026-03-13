import { CreateMeetingCommand } from "@aws-sdk/client-chime-sdk-meetings";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { ulid } from "ulid";
import { z } from "zod";
import {
  chimeClient,
  docClient,
  TABLE_NAME,
  publishDomainEvent,
  MeetingRecord,
} from "./chime-utils";

// SCHEMA

export const CreateMeetingSchema = z.object({
  externalMeetingId: z.string().min(1),
  mediaRegion: z.string().default("us-east-1"),
});

// FUNCTION

export async function createMeeting(
  input: z.infer<typeof CreateMeetingSchema>,
) {
  const now = new Date().toISOString();

  // Call Chime to create the meeting
  const chimeResponse = await chimeClient.send(
    new CreateMeetingCommand({
      ClientRequestToken: ulid(),
      ExternalMeetingId: input.externalMeetingId,
      MediaRegion: input.mediaRegion,
    }),
  );

  const meeting = chimeResponse.Meeting!;

  // Persist meeting record to DynamoDB
  const record: MeetingRecord = {
    PK: `MEETING#${meeting.MeetingId}`,
    SK: "METADATA",
    meetingId: meeting.MeetingId!,
    externalMeetingId: input.externalMeetingId,
    mediaRegion: input.mediaRegion,
    status: "ACTIVE",
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        ...record,
        GSI1PK: "MEETING#ALL",
        GSI1SK: `MEETING#${now}`,
        entityType: "MEETING",
      },
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );

  // Publish domain event
  await publishDomainEvent("MeetingCreated", "vem.media.chime", {
    meetingId: meeting.MeetingId,
    externalMeetingId: input.externalMeetingId,
    mediaRegion: input.mediaRegion,
    createdAt: now,
  });

  return { meeting, record };
}
