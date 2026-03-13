import { GetAttendeeCommand } from "@aws-sdk/client-chime-sdk-meetings";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { chimeClient, docClient, TABLE_NAME } from "./chime-utils";

export async function getAttendee(meetingId: string, attendeeId: string) {
  // Fetch from Chime
  const chimeResponse = await chimeClient.send(
    new GetAttendeeCommand({
      MeetingId: meetingId,
      AttendeeId: attendeeId,
    }),
  );

  // Fetch metadata from DynamoDB
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `MEETING#${meetingId}`,
        SK: `ATTENDEE#${attendeeId}`,
      },
    }),
  );

  if (!result.Item) {
    return null;
  }

  return {
    attendee: chimeResponse.Attendee,
    record: result.Item,
  };
}
