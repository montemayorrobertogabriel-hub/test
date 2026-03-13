import { mockClient } from "aws-sdk-client-mock";
import { IvsClient, CreateChannelCommand } from "@aws-sdk/client-ivs";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { createChannel, handler, CreateChannelPayload } from "./../channel-create-channel";

const ivsMock = mockClient(IvsClient);
const eventBridgeMock = mockClient(EventBridgeClient);

const RECORDING_CONFIG_ARN =
  "arn:aws:ivs:us-east-1:123456789012:recording-configuration/rec123";

const MOCK_CHANNEL = {
  arn: "arn:aws:ivs:us-east-1:123456789012:channel/abc123",
  name: "test-channel",
  type: "STANDARD",
  latencyMode: "LOW",
  playbackUrl: "https://playback.example.com/stream",
  ingestEndpoint: "rtmps://ingest.example.com/app",
  authorized: false,
  insecureIngest: false,
  recordingConfigurationArn: RECORDING_CONFIG_ARN,
  tags: { environment: "test" },
} as const;

const MOCK_STREAM_KEY = {
  arn: "arn:aws:ivs:us-east-1:123456789012:stream-key/sk123",
  channelArn: "arn:aws:ivs:us-east-1:123456789012:channel/abc123",
  value: "sk-us-east-1-abc123",
  tags: {},
} as const;

beforeEach(() => {
  ivsMock.reset();
  eventBridgeMock.reset();

  process.env.ENVIRONMENT = "test";
  process.env.RECORDING_CONFIG_ARN = RECORDING_CONFIG_ARN;
  process.env.DOMAIN_EVENT_BUS_NAME = "test-event-bus";

  ivsMock.on(CreateChannelCommand).resolves({
    channel: MOCK_CHANNEL,
    streamKey: MOCK_STREAM_KEY,
  });

  eventBridgeMock.on(PutEventsCommand).resolves({
    FailedEntryCount: 0,
    Entries: [{ EventId: "event-123" }],
  });
});

describe("createChannel", () => {
  const validPayload: CreateChannelPayload = { name: "test-channel" };

  it("returns 201 with channel and streamKey on success", async () => {
    const result = await createChannel(validPayload);

    expect(result.statusCode).toBe(201);

    const body = JSON.parse(result.body);
    expect(body.channel.arn).toBe(MOCK_CHANNEL.arn);
    expect(body.channel.name).toBe(MOCK_CHANNEL.name);
    expect(body.channel.type).toBe(MOCK_CHANNEL.type);
    expect(body.channel.latencyMode).toBe(MOCK_CHANNEL.latencyMode);
    expect(body.channel.playbackUrl).toBe(MOCK_CHANNEL.playbackUrl);
    expect(body.channel.ingestEndpoint).toBe(MOCK_CHANNEL.ingestEndpoint);
    expect(body.streamKey.arn).toBe(MOCK_STREAM_KEY.arn);
    expect(body.streamKey.value).toBe(MOCK_STREAM_KEY.value);
  });

  it("calls IVS CreateChannelCommand with correct defaults", async () => {
    await createChannel(validPayload);

    const calls = ivsMock.commandCalls(CreateChannelCommand);
    expect(calls).toHaveLength(1);

    const input = calls[0].args[0].input;
    expect(input.name).toBe("test-channel");
    expect(input.type).toBe("STANDARD");
    expect(input.latencyMode).toBe("LOW");
    expect(input.authorized).toBe(false);
    expect(input.insecureIngest).toBe(false);
  });

  it("forwards optional fields when provided", async () => {
    await createChannel({
      name: "test-channel",
      type: "BASIC",
      latencyMode: "NORMAL",
      authorized: true,
      insecureIngest: true,
    });

    const input = ivsMock.commandCalls(CreateChannelCommand)[0].args[0].input;
    expect(input.type).toBe("BASIC");
    expect(input.latencyMode).toBe("NORMAL");
    expect(input.authorized).toBe(true);
    expect(input.insecureIngest).toBe(true);
  });

  it("merges environment tag with caller-supplied tags", async () => {
    process.env.ENVIRONMENT = "test";
    let result!: Promise<{ statusCode: number; body: string }>;
    jest.isolateModules(() => {
      const { createChannel: fn } = require("./../channel-create-channel");
      result = fn({ name: "test-channel", tags: { project: "vem" } });
    });
    await result;

    const input = ivsMock.commandCalls(CreateChannelCommand)[0].args[0].input;
    expect(input.tags).toEqual({ environment: "test", project: "vem" });
  });

  it("omits recordingConfigurationArn when env var is empty", async () => {
    process.env.RECORDING_CONFIG_ARN = "";
    let call!: Promise<unknown>;
    jest.isolateModules(() => {
      const { createChannel: fn } = require("./../channel-create-channel");
      call = fn({ name: "test-channel" });
    });
    await call;

    const input = ivsMock.commandCalls(CreateChannelCommand)[0].args[0].input;
    expect(input.recordingConfigurationArn).toBeUndefined();
  });

  it("forwards recordingConfigurationArn from env var when set", async () => {
    process.env.RECORDING_CONFIG_ARN = RECORDING_CONFIG_ARN;
    let call!: Promise<unknown>;
    jest.isolateModules(() => {
      const { createChannel: fn } = require("./../channel-create-channel");
      call = fn({ name: "test-channel" });
    });
    await call;

    const input = ivsMock.commandCalls(CreateChannelCommand)[0].args[0].input;
    expect(input.recordingConfigurationArn).toBe(RECORDING_CONFIG_ARN);
  });

  it("publishes a ChannelCreated event to EventBridge", async () => {
    process.env.ENVIRONMENT = "test";
    process.env.DOMAIN_EVENT_BUS_NAME = "test-event-bus";
    let call!: Promise<unknown>;
    jest.isolateModules(() => {
      const { createChannel: fn } = require("./../channel-create-channel");
      call = fn({ name: "test-channel" });
    });
    await call;

    const calls = eventBridgeMock.commandCalls(PutEventsCommand);
    expect(calls).toHaveLength(1);

    const entry = calls[0].args[0].input.Entries![0];
    expect(entry.DetailType).toBe("ChannelCreated");
    expect(entry.Source).toBe("vem.test.ivs");
    expect(entry.EventBusName).toBe("test-event-bus");

    const detail = JSON.parse(entry.Detail!);
    expect(detail.channelArn).toBe(MOCK_CHANNEL.arn);
    expect(detail.channelName).toBe(MOCK_CHANNEL.name);
    expect(detail.streamKeyArn).toBe(MOCK_STREAM_KEY.arn);
    expect(detail.environment).toBe("test");
    expect(detail.createdAt).toBeDefined();
  });

  it("throws when IVS call fails", async () => {
    ivsMock.on(CreateChannelCommand).rejects(new Error("IVS service error"));
    await expect(createChannel(validPayload)).rejects.toThrow("IVS service error");
  });

  it("throws when EventBridge publish fails", async () => {
    eventBridgeMock.on(PutEventsCommand).rejects(new Error("EventBridge down"));
    await expect(createChannel(validPayload)).rejects.toThrow("EventBridge down");
  });
});

describe("handler", () => {
  const validEvent: CreateChannelPayload = { name: "test-channel" };

  it("returns 201 on a valid event", async () => {
    const result = await handler(validEvent);
    expect(result.statusCode).toBe(201);
  });

  it("returns 400 when name is missing", async () => {
    const result = await handler({ name: "" });
    expect(result.statusCode).toBe(400);

    const body = JSON.parse(result.body);
    expect(body.error).toMatch(/name/i);
  });

  it("returns 500 when IVS throws an unexpected error", async () => {
    ivsMock.on(CreateChannelCommand).rejects(new Error("Unexpected failure"));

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