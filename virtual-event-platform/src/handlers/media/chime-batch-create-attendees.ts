import { BatchCreateAttendeeCommand } from "@aws-sdk/client-chime-sdk-meetings";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { z } from "zod";
import { chimeClient, docClient, TABLE_NAME } from "./chime-utils";

// SCHEMA

export const BatchCreateAttendeeSchema = z.object({
  attendees: z
    .array(
      z.object({
        externalUserId: z.string().min(1),
      }),
    )
    .min(1),
});

// FUNCTION

export async function batchCreateAttendees(
  meetingId: string,
  input: z.infer<typeof BatchCreateAttendeeSchema>,
) {
  const now = new Date().toISOString();

  // Call Chime to batch create attendees
  const chimeResponse = await chimeClient.send(
    new BatchCreateAttendeeCommand({
      MeetingId: meetingId,
      Attendees: input.attendees.map((a) => ({
        ExternalUserId: a.externalUserId,
      })),
    }),
  );

  const attendees = chimeResponse.Attendees || [];

  // Persist each attendee record to DynamoDB
  await Promise.all(
    attendees.map((attendee) =>
      docClient.send(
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
      ),
    ),
  );

  return { attendees };
}
