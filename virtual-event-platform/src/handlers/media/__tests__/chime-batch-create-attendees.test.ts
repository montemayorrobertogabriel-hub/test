import { mockClient } from "aws-sdk-client-mock";
import {
  ChimeSDKMeetingsClient,
  BatchCreateAttendeeCommand,
} from "@aws-sdk/client-chime-sdk-meetings";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import {
  batchCreateAttendees,
  BatchCreateAttendeeSchema,
} from "./../chime-batch-create-attendees";

jest.mock("./chime-utils", () => ({
  chimeClient: new (require("@aws-sdk/client-chime-sdk-meetings").ChimeSDKMeetingsClient)({}),
  docClient: new (require("@aws-sdk/lib-dynamodb").DynamoDBDocumentClient)({}),
  TABLE_NAME: "test-table",
}));

import { chimeClient, docClient } from "./../chime-utils";
import z from "zod";

const chimeMock = mockClient(chimeClient as ChimeSDKMeetingsClient);
const dynamoMock = mockClient(docClient as DynamoDBDocumentClient);

const MEETING_ID = "meeting-abc-123";

const MOCK_ATTENDEES = [
  { AttendeeId: "attendee-001", ExternalUserId: "user-001", JoinToken: "join-token-001" },
  { AttendeeId: "attendee-002", ExternalUserId: "user-002", JoinToken: "join-token-002" },
  { AttendeeId: "attendee-003", ExternalUserId: "user-003", JoinToken: "join-token-003" },
] as const;

const validInput: z.infer<typeof BatchCreateAttendeeSchema> = {
  attendees: [
    { externalUserId: "user-001" },
    { externalUserId: "user-002" },
    { externalUserId: "user-003" },
  ],
};

beforeEach(() => {
  chimeMock.reset();
  dynamoMock.reset();

  chimeMock.on(BatchCreateAttendeeCommand).resolves({ Attendees: [...MOCK_ATTENDEES] });
  dynamoMock.on(PutCommand).resolves({});
});

describe("BatchCreateAttendeeSchema", () => {
  it("accepts a valid attendees array", () => {
    expect(() => BatchCreateAttendeeSchema.parse(validInput)).not.toThrow();
  });

  it("accepts a single attendee", () => {
    expect(() =>
      BatchCreateAttendeeSchema.parse({ attendees: [{ externalUserId: "user-001" }] })
    ).not.toThrow();
  });

  it("rejects an empty attendees array", () => {
    expect(() =>
      BatchCreateAttendeeSchema.parse({ attendees: [] })
    ).toThrow();
  });

  it("rejects a missing attendees field", () => {
    expect(() => BatchCreateAttendeeSchema.parse({})).toThrow();
  });

  it("rejects an attendee with an empty externalUserId", () => {
    expect(() =>
      BatchCreateAttendeeSchema.parse({ attendees: [{ externalUserId: "" }] })
    ).toThrow();
  });

  it("rejects an attendee with a missing externalUserId", () => {
    expect(() =>
      BatchCreateAttendeeSchema.parse({ attendees: [{}] })
    ).toThrow();
  });

  it("rejects a non-string externalUserId", () => {
    expect(() =>
      BatchCreateAttendeeSchema.parse({ attendees: [{ externalUserId: 42 }] })
    ).toThrow();
  });
});

describe("batchCreateAttendees", () => {
  it("returns the attendees from Chime on success", async () => {
    const result = await batchCreateAttendees(MEETING_ID, validInput);
    expect(result.attendees).toEqual(MOCK_ATTENDEES);
  });

  describe("Chime BatchCreateAttendeeCommand", () => {
    it("calls Chime with the correct MeetingId", async () => {
      await batchCreateAttendees(MEETING_ID, validInput);

      const calls = chimeMock.commandCalls(BatchCreateAttendeeCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input.MeetingId).toBe(MEETING_ID);
    });

    it("maps all attendees to Chime input format", async () => {
      await batchCreateAttendees(MEETING_ID, validInput);

      const input = chimeMock.commandCalls(BatchCreateAttendeeCommand)[0].args[0].input;
      expect(input.Attendees).toEqual([
        { ExternalUserId: "user-001" },
        { ExternalUserId: "user-002" },
        { ExternalUserId: "user-003" },
      ]);
    });

    it("returns an empty attendees array when Chime returns undefined Attendees", async () => {
      chimeMock.on(BatchCreateAttendeeCommand).resolves({ Attendees: undefined });

      const result = await batchCreateAttendees(MEETING_ID, validInput);
      expect(result.attendees).toEqual([]);
    });

    it("returns an empty attendees array when Chime returns an empty list", async () => {
      chimeMock.on(BatchCreateAttendeeCommand).resolves({ Attendees: [] });

      const result = await batchCreateAttendees(MEETING_ID, validInput);
      expect(result.attendees).toEqual([]);
    });

    it("throws when Chime call fails", async () => {
      chimeMock.on(BatchCreateAttendeeCommand).rejects(new Error("Chime service error"));

      await expect(batchCreateAttendees(MEETING_ID, validInput)).rejects.toThrow(
        "Chime service error"
      );
    });
  });

  describe("DynamoDB PutCommand", () => {
    it("persists one record per attendee returned by Chime", async () => {
      await batchCreateAttendees(MEETING_ID, validInput);

      const puts = dynamoMock.commandCalls(PutCommand);
      expect(puts).toHaveLength(MOCK_ATTENDEES.length);
    });

    it("persists each attendee with correct PK and SK", async () => {
      await batchCreateAttendees(MEETING_ID, validInput);

      const items = dynamoMock
        .commandCalls(PutCommand)
        .map((c) => c.args[0].input.Item!);

      for (const attendee of MOCK_ATTENDEES) {
        const item = items.find((i) => i.SK === `ATTENDEE#${attendee.AttendeeId}`);
        expect(item).toBeDefined();
        expect(item!.PK).toBe(`MEETING#${MEETING_ID}`);
      }
    });

    it("persists all required attendee fields", async () => {
      await batchCreateAttendees(MEETING_ID, validInput);

      const item = dynamoMock
        .commandCalls(PutCommand)
        .map((c) => c.args[0].input.Item!)
        .find((i) => i.attendeeId === MOCK_ATTENDEES[0].AttendeeId)!;

      expect(item.meetingId).toBe(MEETING_ID);
      expect(item.attendeeId).toBe(MOCK_ATTENDEES[0].AttendeeId);
      expect(item.externalUserId).toBe(MOCK_ATTENDEES[0].ExternalUserId);
      expect(item.attendeeJoinToken).toBe(MOCK_ATTENDEES[0].JoinToken);
      expect(item.entityType).toBe("ATTENDEE");
      expect(item.createdAt).toBeDefined();
    });

    it("uses attribute_not_exists(SK) condition on every put", async () => {
      await batchCreateAttendees(MEETING_ID, validInput);

      const puts = dynamoMock.commandCalls(PutCommand);
      for (const put of puts) {
        expect(put.args[0].input.ConditionExpression).toBe("attribute_not_exists(SK)");
      }
    });

    it("persists attendees to the correct table", async () => {
      await batchCreateAttendees(MEETING_ID, validInput);

      const puts = dynamoMock.commandCalls(PutCommand);
      for (const put of puts) {
        expect(put.args[0].input.TableName).toBe("test-table");
      }
    });

    it("stores a valid ISO timestamp in createdAt", async () => {
      await batchCreateAttendees(MEETING_ID, validInput);

      const item = dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item!;
      expect(new Date(item.createdAt).toISOString()).toBe(item.createdAt);
    });

    it("uses the same createdAt timestamp across all attendee records", async () => {
      await batchCreateAttendees(MEETING_ID, validInput);

      const timestamps = dynamoMock
        .commandCalls(PutCommand)
        .map((c) => c.args[0].input.Item!.createdAt);

      expect(new Set(timestamps).size).toBe(1);
    });

    it("skips DynamoDB writes when Chime returns no attendees", async () => {
      chimeMock.on(BatchCreateAttendeeCommand).resolves({ Attendees: [] });

      await batchCreateAttendees(MEETING_ID, validInput);

      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
    });

    it("throws when a DynamoDB put fails", async () => {
      dynamoMock.on(PutCommand).rejects(new Error("DynamoDB write failed"));

      await expect(batchCreateAttendees(MEETING_ID, validInput)).rejects.toThrow(
        "DynamoDB write failed"
      );
    });

    it("throws ConditionalCheckFailedException when an attendee already exists", async () => {
      const conditionalError = Object.assign(
        new Error("The conditional request failed"),
        { name: "ConditionalCheckFailedException" }
      );
      dynamoMock.on(PutCommand).rejects(conditionalError);

      await expect(batchCreateAttendees(MEETING_ID, validInput)).rejects.toMatchObject({
        name: "ConditionalCheckFailedException",
      });
    });
  });

  describe("operation ordering", () => {
    it("calls Chime before writing to DynamoDB", async () => {
      const order: string[] = [];

      chimeMock.on(BatchCreateAttendeeCommand).callsFake(async () => {
        order.push("chime");
        return { Attendees: [...MOCK_ATTENDEES] };
      });

      dynamoMock.on(PutCommand).callsFake(async () => {
        order.push("dynamo");
        return {};
      });

      await batchCreateAttendees(MEETING_ID, validInput);

      expect(order.indexOf("chime")).toBeLessThan(order.indexOf("dynamo"));
    });
  });
});