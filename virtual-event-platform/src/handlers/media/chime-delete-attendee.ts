import { DeleteAttendeeCommand } from "@aws-sdk/client-chime-sdk-meetings";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  chimeClient,
  docClient,
  TABLE_NAME,
  publishDomainEvent,
} from "./chime-utils";

export async function deleteAttendee(meetingId: string, attendeeId: string) {
  const now = new Date().toISOString();

  // Call Chime to delete the attendee
  await chimeClient.send(
    new DeleteAttendeeCommand({
      MeetingId: meetingId,
      AttendeeId: attendeeId,
    }),
  );

  // Update attendee record in DynamoDB to 'REMOVED'
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `MEETING#${meetingId}`,
        SK: `ATTENDEE#${attendeeId}`,
      },
      UpdateExpression: "SET #status = :status, updatedAt = :updatedAt",
      ExpressionAttributeNames: {
        "#status": "status",
      },
      ExpressionAttributeValues: {
        ":status": "REMOVED",
        ":updatedAt": now,
      },
    }),
  );

  // Publish domain event
  await publishDomainEvent("AttendeeLeft", "vem.media.chime", {
    meetingId,
    attendeeId,
    leftAt: now,
  });
}
