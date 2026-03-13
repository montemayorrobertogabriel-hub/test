import { ListAttendeesCommand } from "@aws-sdk/client-chime-sdk-meetings";
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { chimeClient, docClient, TABLE_NAME } from "./chime-utils";

export async function listAttendees(meetingId: string) {
  // Call Chime to list attendees
  const chimeResponse = await chimeClient.send(
    new ListAttendeesCommand({
      MeetingId: meetingId,
    }),
  );

  // Fetch attendee records from DynamoDB
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
      ExpressionAttributeValues: {
        ":pk": `MEETING#${meetingId}`,
        ":sk": "ATTENDEE#",
      },
    }),
  );

  return {
    attendees: chimeResponse.Attendees || [],
    records: result.Items || [],
  };
}
