import { CreateAttendeeCommand } from "@aws-sdk/client-chime-sdk-meetings";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import {
  chimeClient,
  docClient,
  TABLE_NAME,
  publishDomainEvent,
} from "./chime-utils";

// SCHEMA

export const CreateAttendeeSchema = z.object({
  externalUserId: z.string().min(1),
});

// FUNCTION

export async function createAttendee(
  meetingId: string,
  input: z.infer<typeof CreateAttendeeSchema>,
) {
  const now = new Date().toISOString();

  // Call Chime to create the attendee
  const chimeResponse = await chimeClient.send(
    new CreateAttendeeCommand({
      MeetingId: meetingId,
      ExternalUserId: input.externalUserId,
    }),
  );

  const attendee = chimeResponse.Attendee!;

  // Persist attendee record to DynamoDB
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `MEETING#${meetingId}`,
        SK: `ATTENDEE#${attendee.AttendeeId}`,
        meetingId,
        attendeeId: attendee.AttendeeId!,
        externalUserId: attendee.ExternalUserId!,
        attendeeJoinToken: attendee.JoinToken!,
        createdAt: now,
        entityType: "ATTENDEE",
      },
      ConditionExpression: "attribute_not_exists(SK)",
    }),
  );

  // Publish domain event
  await publishDomainEvent("AttendeeJoined", "vem.media.chime", {
    meetingId,
    attendeeId: attendee.AttendeeId,
    externalUserId: input.externalUserId,
    joinedAt: now,
  });

  return { attendee };
}
