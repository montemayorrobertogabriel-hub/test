import { mockClient } from "aws-sdk-client-mock";
import {
  ChimeSDKMeetingsClient,
  CreateAttendeeCommand,
} from "@aws-sdk/client-chime-sdk-meetings";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { createAttendee, CreateAttendeeSchema } from "./../chime-create-attendee";

// Mock the shared chime-utils module so clients and helpers are under our control
jest.mock("./chime-utils", () => ({
  chimeClient: new (require("@aws-sdk/client-chime-sdk-meetings").ChimeSDKMeetingsClient)({}),
  docClient: new (require("@aws-sdk/lib-dynamodb").DynamoDBDocumentClient)({}),
  TABLE_NAME: "test-table",
  publishDomainEvent: jest.fn(),
}));

import {
  chimeClient,
  docClient,
  publishDomainEvent,
} from "./../chime-utils";

import z from "zod";

const chimeMock = mockClient(chimeClient as ChimeSDKMeetingsClient);
const dynamoMock = mockClient(docClient as DynamoDBDocumentClient);
const publishDomainEventMock = publishDomainEvent as jest.MockedFunction<
  typeof publishDomainEvent
>;

const MEETING_ID = "meeting-abc-123";

const MOCK_ATTENDEE = {
  AttendeeId: "attendee-xyz-456",
  ExternalUserId: "user-001",
  JoinToken: "join-token-secret",
} as const;

const validInput: z.infer<typeof CreateAttendeeSchema> = {
  externalUserId: "user-001",
};

beforeEach(() => {
  chimeMock.reset();
  dynamoMock.reset();
  publishDomainEventMock.mockReset();

  chimeMock.on(CreateAttendeeCommand).resolves({ Attendee: MOCK_ATTENDEE });
  dynamoMock.on(PutCommand).resolves({});
  publishDomainEventMock.mockResolvedValue(undefined);
});

describe("CreateAttendeeSchema", () => {
  it("accepts a valid externalUserId", () => {
    expect(() => CreateAttendeeSchema.parse({ externalUserId: "user-001" })).not.toThrow();
  });

  it("rejects an empty externalUserId", () => {
    expect(() => CreateAttendeeSchema.parse({ externalUserId: "" })).toThrow();
  });

  it("rejects a missing externalUserId", () => {
    expect(() => CreateAttendeeSchema.parse({})).toThrow();
  });

  it("rejects a non-string externalUserId", () => {
    expect(() => CreateAttendeeSchema.parse({ externalUserId: 123 })).toThrow();
  });
});

describe("createAttendee", () => {
  it("returns the attendee from Chime on success", async () => {
    const result = await createAttendee(MEETING_ID, validInput);

    expect(result.attendee).toEqual(MOCK_ATTENDEE);
  });

  describe("Chime CreateAttendeeCommand", () => {
    it("calls Chime with the correct MeetingId and ExternalUserId", async () => {
      await createAttendee(MEETING_ID, validInput);

      const calls = chimeMock.commandCalls(CreateAttendeeCommand);
      expect(calls).toHaveLength(1);

      const input = calls[0].args[0].input;
      expect(input.MeetingId).toBe(MEETING_ID);
      expect(input.ExternalUserId).toBe(validInput.externalUserId);
    });

    it("throws when Chime returns no Attendee", async () => {
      chimeMock.on(CreateAttendeeCommand).resolves({ Attendee: undefined });

      await expect(createAttendee(MEETING_ID, validInput)).rejects.toThrow();
    });

    it("throws when Chime call fails", async () => {
      chimeMock.on(CreateAttendeeCommand).rejects(new Error("Chime service error"));

      await expect(createAttendee(MEETING_ID, validInput)).rejects.toThrow(
        "Chime service error"
      );
    });
  });

  describe("DynamoDB PutCommand", () => {
    it("persists attendee with correct PK and SK", async () => {
      await createAttendee(MEETING_ID, validInput);

      const calls = dynamoMock.commandCalls(PutCommand);
      expect(calls).toHaveLength(1);

      const item = calls[0].args[0].input.Item!;
      expect(item.PK).toBe(`MEETING#${MEETING_ID}`);
      expect(item.SK).toBe(`ATTENDEE#${MOCK_ATTENDEE.AttendeeId}`);
    });

    it("persists all required attendee fields", async () => {
      await createAttendee(MEETING_ID, validInput);

      const item = dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item!;
      expect(item.meetingId).toBe(MEETING_ID);
      expect(item.attendeeId).toBe(MOCK_ATTENDEE.AttendeeId);
      expect(item.externalUserId).toBe(MOCK_ATTENDEE.ExternalUserId);
      expect(item.attendeeJoinToken).toBe(MOCK_ATTENDEE.JoinToken);
      expect(item.entityType).toBe("ATTENDEE");
      expect(item.createdAt).toBeDefined();
    });

    it("persists to the correct table", async () => {
      await createAttendee(MEETING_ID, validInput);

      const input = dynamoMock.commandCalls(PutCommand)[0].args[0].input;
      expect(input.TableName).toBe("test-table");
    });

    it("uses attribute_not_exists(SK) condition to prevent duplicates", async () => {
      await createAttendee(MEETING_ID, validInput);

      const input = dynamoMock.commandCalls(PutCommand)[0].args[0].input;
      expect(input.ConditionExpression).toBe("attribute_not_exists(SK)");
    });

    it("stores a valid ISO timestamp in createdAt", async () => {
      await createAttendee(MEETING_ID, validInput);

      const item = dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item!;
      expect(new Date(item.createdAt).toISOString()).toBe(item.createdAt);
    });

    it("throws when DynamoDB put fails", async () => {
      dynamoMock.on(PutCommand).rejects(new Error("DynamoDB error"));

      await expect(createAttendee(MEETING_ID, validInput)).rejects.toThrow(
        "DynamoDB error"
      );
    });

    it("throws ConditionalCheckFailedException when attendee already exists", async () => {
      const conditionalError = Object.assign(
        new Error("The conditional request failed"),
        { name: "ConditionalCheckFailedException" }
      );
      dynamoMock.on(PutCommand).rejects(conditionalError);

      await expect(createAttendee(MEETING_ID, validInput)).rejects.toMatchObject({
        name: "ConditionalCheckFailedException",
      });
    });
  });

  describe("publishDomainEvent", () => {
    it("publishes an AttendeeJoined event with correct arguments", async () => {
      await createAttendee(MEETING_ID, validInput);

      expect(publishDomainEventMock).toHaveBeenCalledTimes(1);
      expect(publishDomainEventMock).toHaveBeenCalledWith(
        "AttendeeJoined",
        "vem.media.chime",
        expect.objectContaining({
          meetingId: MEETING_ID,
          attendeeId: MOCK_ATTENDEE.AttendeeId,
          externalUserId: validInput.externalUserId,
          joinedAt: expect.any(String),
        })
      );
    });

    it("includes a valid ISO timestamp in joinedAt", async () => {
      await createAttendee(MEETING_ID, validInput);

      const detail = publishDomainEventMock.mock.calls[0][2] as Record<string, string>;
      expect(new Date(detail.joinedAt).toISOString()).toBe(detail.joinedAt);
    });

    it("uses the same timestamp for createdAt and joinedAt", async () => {
      await createAttendee(MEETING_ID, validInput);

      const dynamoItem = dynamoMock.commandCalls(PutCommand)[0].args[0].input.Item!;
      const eventDetail = publishDomainEventMock.mock.calls[0][2] as Record<string, string>;

      expect(dynamoItem.createdAt).toBe(eventDetail.joinedAt);
    });

    it("throws when publishDomainEvent fails", async () => {
      publishDomainEventMock.mockRejectedValue(new Error("EventBridge down"));

      await expect(createAttendee(MEETING_ID, validInput)).rejects.toThrow(
        "EventBridge down"
      );
    });
  });

  describe("operation ordering", () => {
    it("calls Chime before writing to DynamoDB", async () => {
      const order: string[] = [];

      chimeMock.on(CreateAttendeeCommand).callsFake(async () => {
        order.push("chime");
        return { Attendee: MOCK_ATTENDEE };
      });

      dynamoMock.on(PutCommand).callsFake(async () => {
        order.push("dynamo");
        return {};
      });

      await createAttendee(MEETING_ID, validInput);

      expect(order.indexOf("chime")).toBeLessThan(order.indexOf("dynamo"));
    });

    it("writes to DynamoDB before publishing the domain event", async () => {
      const order: string[] = [];

      dynamoMock.on(PutCommand).callsFake(async () => {
        order.push("dynamo");
        return {};
      });

      publishDomainEventMock.mockImplementation(async () => {
        order.push("event");
      });

      await createAttendee(MEETING_ID, validInput);

      expect(order.indexOf("dynamo")).toBeLessThan(order.indexOf("event"));
    });
  });
});