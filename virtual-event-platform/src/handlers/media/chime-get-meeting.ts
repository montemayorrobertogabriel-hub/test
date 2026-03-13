import { GetMeetingCommand } from "@aws-sdk/client-chime-sdk-meetings";
import { GetCommand } from "@aws-sdk/lib-dynamodb";
import { chimeClient, docClient, TABLE_NAME } from "./chime-utils";

export async function getMeeting(meetingId: string) {
  // Fetch from Chime
  const chimeResponse = await chimeClient.send(
    new GetMeetingCommand({
      MeetingId: meetingId,
    }),
  );

  // Fetch metadata from DynamoDB
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `MEETING#${meetingId}`,
        SK: "METADATA",
      },
    }),
  );

  if (!result.Item) {
    return null;
  }

  return {
    meeting: chimeResponse.Meeting,
    record: result.Item,
  };
}
