import { CreateMeetingWithAttendeesCommand } from "@aws-sdk/client-chime-sdk-meetings";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { ulid } from "ulid";
import { z } from "zod";
import {
  chimeClient,
  docClient,
  TABLE_NAME,
  publishDomainEvent,
} from "./chime-utils";

// SCHEMA

export const CreateMeetingWithAttendeesSchema = z.object({
  externalMeetingId: z.string().min(1),
  mediaRegion: z.string().default("us-east-1"),
  attendees: z
    .array(
      z.object({
        externalUserId: z.string().min(1),
      }),
    )
    .min(1),
});

// FUNCTION

export async function createMeetingWithAttendees(
  input: z.infer<typeof CreateMeetingWithAttendeesSchema>,
) {
  const now = new Date().toISOString();

  // Call Chime to create meeting with attendees at once
  const chimeResponse = await chimeClient.send(
    new CreateMeetingWithAttendeesCommand({
      ClientRequestToken: ulid(),
      ExternalMeetingId: input.externalMeetingId,
      MediaRegion: input.mediaRegion,
      Attendees: input.attendees.map((a) => ({
        ExternalUserId: a.externalUserId,
      })),
    }),
  );

  const meeting = chimeResponse.Meeting!;
  const attendees = chimeResponse.Attendees || [];

  // Persist meeting record to DynamoDB
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `MEETING#${meeting.MeetingId}`,
        SK: "METADATA",
        meetingId: meeting.MeetingId!,
        externalMeetingId: input.externalMeetingId,
        mediaRegion: input.mediaRegion,
        status: "ACTIVE",
        createdAt: now,
        updatedAt: now,
        GSI1PK: "MEETING#ALL",
        GSI1SK: `MEETING#${now}`,
        entityType: "MEETING",
      },
      ConditionExpression: "attribute_not_exists(PK)",
    }),
  );

  // Persist each attendee record to DynamoDB
  await Promise.all(
    attendees.map((attendee) =>
      docClient.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: {
            PK: `MEETING#${meeting.MeetingId}`,
            SK: `ATTENDEE#${attendee.AttendeeId}`,
            meetingId: meeting.MeetingId!,
            attendeeId: attendee.AttendeeId!,
            externalUserId: attendee.ExternalUserId!,
            attendeeJoinToken: attendee.JoinToken!,
            createdAt: now,
            entityType: "ATTENDEE",
          },
        }),
      ),
    ),
  );

  // Publish domain event
  await publishDomainEvent("MeetingCreated", "vem.media.chime", {
    meetingId: meeting.MeetingId,
    externalMeetingId: input.externalMeetingId,
    attendeeCount: attendees.length,
    createdAt: now,
  });

  return { meeting, attendees };
}
