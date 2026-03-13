import { DeleteMeetingCommand } from "@aws-sdk/client-chime-sdk-meetings";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  chimeClient,
  docClient,
  TABLE_NAME,
  publishDomainEvent,
} from "./chime-utils";

export async function deleteMeeting(meetingId: string) {
  const now = new Date().toISOString();

  // Call Chime to delete the meeting
  await chimeClient.send(
    new DeleteMeetingCommand({
      MeetingId: meetingId,
    }),
  );

  // Update meeting status in DynamoDB to 'ENDED'
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `MEETING#${meetingId}`,
        SK: "METADATA",
      },
      UpdateExpression: "SET #status = :status, updatedAt = :updatedAt",
      ExpressionAttributeNames: {
        "#status": "status",
      },
      ExpressionAttributeValues: {
        ":status": "ENDED",
        ":updatedAt": now,
      },
    }),
  );

  // Publish domain event
  await publishDomainEvent("MeetingEnded", "vem.media.chime", {
    meetingId,
    endedAt: now,
  });
}
