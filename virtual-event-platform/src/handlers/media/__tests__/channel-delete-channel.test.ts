import { mockClient } from "aws-sdk-client-mock";
import {
  IvsClient,
  DeleteChannelCommand,
  ListStreamKeysCommand,
  DeleteStreamKeyCommand,
} from "@aws-sdk/client-ivs";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { deleteChannel, handler, DeleteChannelPayload } from "./../channel-delete-channel";

const ivsMock = mockClient(IvsClient);
const eventBridgeMock = mockClient(EventBridgeClient);

const CHANNEL_ARN = "arn:aws:ivs:us-east-1:123456789012:channel/abc123";

const MOCK_STREAM_KEYS = [
  { arn: "arn:aws:ivs:us-east-1:123456789012:stream-key/sk1" },
  { arn: "arn:aws:ivs:us-east-1:123456789012:stream-key/sk2" },
] as const;

beforeEach(() => {
  ivsMock.reset();
  eventBridgeMock.reset();

  process.env.ENVIRONMENT = "test";
  process.env.DOMAIN_EVENT_BUS_NAME = "test-event-bus";

  ivsMock.on(ListStreamKeysCommand).resolves({ streamKeys: [...MOCK_STREAM_KEYS] });
  ivsMock.on(DeleteStreamKeyCommand).resolves({});
  ivsMock.on(DeleteChannelCommand).resolves({});
  eventBridgeMock.on(PutEventsCommand).resolves({
    FailedEntryCount: 0,
    Entries: [{ EventId: "event-123" }],
  });
});

describe("deleteChannel", () => {
  const validPayload: DeleteChannelPayload = { arn: CHANNEL_ARN };

  it("returns 200 with deleted=true and correct channelArn", async () => {
    const result = await deleteChannel(validPayload);

    expect(result.statusCode).toBe(200);

    const body = JSON.parse(result.body);
    expect(body.deleted).toBe(true);
    expect(body.channelArn).toBe(CHANNEL_ARN);
    expect(body.deletedStreamKeys).toBe(2);
  });

  it("lists stream keys for the given channelArn before deleting", async () => {
    await deleteChannel(validPayload);

    const listCalls = ivsMock.commandCalls(ListStreamKeysCommand);
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0].args[0].input.channelArn).toBe(CHANNEL_ARN);
  });

  it("deletes each stream key before deleting the channel", async () => {
    await deleteChannel(validPayload);

    const deletedArns = ivsMock
      .commandCalls(DeleteStreamKeyCommand)
      .map((c) => c.args[0].input.arn);

    expect(deletedArns).toHaveLength(2);
    expect(deletedArns).toContain(MOCK_STREAM_KEYS[0].arn);
    expect(deletedArns).toContain(MOCK_STREAM_KEYS[1].arn);
  });

  it("deletes the channel after all stream keys are removed", async () => {
    await deleteChannel(validPayload);

    const deleteCalls = ivsMock.commandCalls(DeleteChannelCommand);
    expect(deleteCalls).toHaveLength(1);
    expect(deleteCalls[0].args[0].input.arn).toBe(CHANNEL_ARN);
  });

  it("handles a channel with no stream keys", async () => {
    ivsMock.on(ListStreamKeysCommand).resolves({ streamKeys: [] });

    const result = await deleteChannel(validPayload);

    expect(result.statusCode).toBe(200);

    const body = JSON.parse(result.body);
    expect(body.deletedStreamKeys).toBe(0);

    expect(ivsMock.commandCalls(DeleteStreamKeyCommand)).toHaveLength(0);
    expect(ivsMock.commandCalls(DeleteChannelCommand)).toHaveLength(1);
  });

  it("publishes a ChannelDeleted event to EventBridge", async () => {
    process.env.ENVIRONMENT = "test";
    process.env.DOMAIN_EVENT_BUS_NAME = "test-event-bus";
    let call!: Promise<unknown>;
    jest.isolateModules(() => {
      const { deleteChannel: fn } = require("./delete-channel");
      call = fn(validPayload);
    });
    await call;

    const calls = eventBridgeMock.commandCalls(PutEventsCommand);
    expect(calls).toHaveLength(1);

    const entry = calls[0].args[0].input.Entries![0];
    expect(entry.DetailType).toBe("ChannelDeleted");
    expect(entry.Source).toBe("vem.test.ivs");
    expect(entry.EventBusName).toBe("test-event-bus");

    const detail = JSON.parse(entry.Detail!);
    expect(detail.channelArn).toBe(CHANNEL_ARN);
    expect(detail.deletedStreamKeyArns).toEqual(MOCK_STREAM_KEYS.map((k) => k.arn));
    expect(detail.environment).toBe("test");
    expect(detail.deletedAt).toBeDefined();
  });

  it("includes all deleted stream key ARNs in the event detail", async () => {
    await deleteChannel(validPayload);

    const detail = JSON.parse(
      eventBridgeMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0].Detail!
    );

    expect(detail.deletedStreamKeyArns).toContain(MOCK_STREAM_KEYS[0].arn);
    expect(detail.deletedStreamKeyArns).toContain(MOCK_STREAM_KEYS[1].arn);
  });

  it("throws when ListStreamKeys fails", async () => {
    ivsMock.on(ListStreamKeysCommand).rejects(new Error("IVS service error"));

    await expect(deleteChannel(validPayload)).rejects.toThrow("IVS service error");
  });

  it("throws when DeleteChannel fails", async () => {
    ivsMock.on(DeleteChannelCommand).rejects(new Error("Delete failed"));

    await expect(deleteChannel(validPayload)).rejects.toThrow("Delete failed");
  });
});

describe("handler", () => {
  const validEvent: DeleteChannelPayload = { arn: CHANNEL_ARN };

  it("returns 200 on a valid event", async () => {
    const result = await handler(validEvent);
    expect(result.statusCode).toBe(200);
  });

  it("returns 400 when arn is missing", async () => {
    const result = await handler({ arn: "" });
    expect(result.statusCode).toBe(400);

    const body = JSON.parse(result.body);
    expect(body.error).toMatch(/arn/i);
  });

  it("returns 404 when IVS throws ResourceNotFoundException", async () => {
    const notFound = Object.assign(new Error("Channel not found"), {
      name: "ResourceNotFoundException",
    });
    ivsMock.on(ListStreamKeysCommand).rejects(notFound);

    const result = await handler(validEvent);
    expect(result.statusCode).toBe(404);

    const body = JSON.parse(result.body);
    expect(body.error).toBe("Channel not found");
    expect(body.arn).toBe(CHANNEL_ARN);
  });

  it("returns 500 on an unexpected error", async () => {
    ivsMock.on(DeleteChannelCommand).rejects(new Error("Unexpected failure"));

    const result = await handler(validEvent);
    expect(result.statusCode).toBe(500);

    const body = JSON.parse(result.body);
    expect(body.error).toBe("Internal server error");
    expect(body.message).toBe("Unexpected failure");
  });

  it("returns 500 when EventBridge publish fails", async () => {
    eventBridgeMock.on(PutEventsCommand).rejects(new Error("EventBridge down"));

    const result = await handler(validEvent);
    expect(result.statusCode).toBe(500);
  });

  it("response body is always valid JSON", async () => {
    const result = await handler(validEvent);
    expect(() => JSON.parse(result.body)).not.toThrow();
  });
});