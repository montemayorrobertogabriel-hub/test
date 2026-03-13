import { mockClient } from "aws-sdk-client-mock";
import { IvsClient, UpdateChannelCommand } from "@aws-sdk/client-ivs";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { updateChannel, handler, UpdateChannelPayload } from "./../channel-update-channel";

const ivsMock = mockClient(IvsClient);
const eventBridgeMock = mockClient(EventBridgeClient);

const CHANNEL_ARN = "arn:aws:ivs:us-east-1:123456789012:channel/abc123";
const RECORDING_CONFIG_ARN =
  "arn:aws:ivs:us-east-1:123456789012:recording-configuration/rec123";

const MOCK_CHANNEL = {
  arn: CHANNEL_ARN,
  name: "updated-channel",
  type: "STANDARD",
  latencyMode: "LOW",
  playbackUrl: "https://playback.example.com/stream",
  ingestEndpoint: "rtmps://ingest.example.com/app",
  authorized: false,
  insecureIngest: false,
  recordingConfigurationArn: RECORDING_CONFIG_ARN,
  tags: { environment: "test" },
} as const;

beforeEach(() => {
  ivsMock.reset();
  eventBridgeMock.reset();

  process.env.ENVIRONMENT = "test";
  process.env.RECORDING_CONFIG_ARN = RECORDING_CONFIG_ARN;
  process.env.DOMAIN_EVENT_BUS_NAME = "test-event-bus";

  ivsMock.on(UpdateChannelCommand).resolves({ channel: MOCK_CHANNEL });
  eventBridgeMock.on(PutEventsCommand).resolves({
    FailedEntryCount: 0,
    Entries: [{ EventId: "event-123" }],
  });
});

describe("updateChannel", () => {
  const validPayload: UpdateChannelPayload = { arn: CHANNEL_ARN };

  it("returns 200 with the updated channel shape", async () => {
    const result = await updateChannel(validPayload);

    expect(result.statusCode).toBe(200);

    const body = JSON.parse(result.body);
    expect(body.channel.arn).toBe(MOCK_CHANNEL.arn);
    expect(body.channel.name).toBe(MOCK_CHANNEL.name);
    expect(body.channel.type).toBe(MOCK_CHANNEL.type);
    expect(body.channel.latencyMode).toBe(MOCK_CHANNEL.latencyMode);
    expect(body.channel.playbackUrl).toBe(MOCK_CHANNEL.playbackUrl);
    expect(body.channel.ingestEndpoint).toBe(MOCK_CHANNEL.ingestEndpoint);
    expect(body.channel.authorized).toBe(MOCK_CHANNEL.authorized);
    expect(body.channel.insecureIngest).toBe(MOCK_CHANNEL.insecureIngest);
    expect(body.channel.recordingConfigurationArn).toBe(RECORDING_CONFIG_ARN);
  });

  it("always sends the arn to IVS", async () => {
    await updateChannel(validPayload);

    const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
    expect(input.arn).toBe(CHANNEL_ARN);
  });

  describe("partial updates — only provided fields are forwarded", () => {
    it("omits name when not provided", async () => {
      await updateChannel({ arn: CHANNEL_ARN });
      const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
      expect(input.name).toBeUndefined();
    });

    it("forwards name when provided", async () => {
      await updateChannel({ arn: CHANNEL_ARN, name: "new-name" });
      const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
      expect(input.name).toBe("new-name");
    });

    it("forwards type when provided", async () => {
      await updateChannel({ arn: CHANNEL_ARN, type: "BASIC" });
      const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
      expect(input.type).toBe("BASIC");
    });

    it("omits type when not provided", async () => {
      await updateChannel({ arn: CHANNEL_ARN });
      const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
      expect(input.type).toBeUndefined();
    });

    it("forwards latencyMode when provided", async () => {
      await updateChannel({ arn: CHANNEL_ARN, latencyMode: "NORMAL" });
      const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
      expect(input.latencyMode).toBe("NORMAL");
    });

    it("forwards authorized when provided", async () => {
      await updateChannel({ arn: CHANNEL_ARN, authorized: true });
      const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
      expect(input.authorized).toBe(true);
    });

    it("forwards insecureIngest when provided", async () => {
      await updateChannel({ arn: CHANNEL_ARN, insecureIngest: true });
      const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
      expect(input.insecureIngest).toBe(true);
    });
  });

  describe("resetRecordingConfiguration logic", () => {
    it("sends empty string to clear recording config when resetRecordingConfiguration is true", async () => {
      await updateChannel({ arn: CHANNEL_ARN, resetRecordingConfiguration: true });
      const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
      expect(input.recordingConfigurationArn).toBe("");
    });

    it("sends the env var ARN to restore recording config when resetRecordingConfiguration is false", async () => {
      process.env.RECORDING_CONFIG_ARN = RECORDING_CONFIG_ARN;
      let call!: Promise<unknown>;
      jest.isolateModules(() => {
        const { updateChannel: fn } = require("./../channel-update-channel");
        call = fn({ arn: CHANNEL_ARN, resetRecordingConfiguration: false });
      });
      await call;
      const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
      expect(input.recordingConfigurationArn).toBe(RECORDING_CONFIG_ARN);
    });

    it("omits recordingConfigurationArn entirely when resetRecordingConfiguration is not provided", async () => {
      await updateChannel({ arn: CHANNEL_ARN });
      const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
      expect(input.recordingConfigurationArn).toBeUndefined();
    });

    it("sends undefined (not empty string) when resetRecordingConfiguration is false and env var is empty", async () => {
      process.env.RECORDING_CONFIG_ARN = "";
      let call!: Promise<unknown>;
      jest.isolateModules(() => {
        const { updateChannel: fn } = require("./../channel-update-channel");
        call = fn({ arn: CHANNEL_ARN, resetRecordingConfiguration: false });
      });
      await call;
      const input = ivsMock.commandCalls(UpdateChannelCommand)[0].args[0].input;
      expect(input.recordingConfigurationArn).toBeUndefined();
    });
  });

  it("publishes a ChannelUpdated event to EventBridge", async () => {
    await updateChannel(validPayload);

    const calls = eventBridgeMock.commandCalls(PutEventsCommand);
    expect(calls).toHaveLength(1);

    const entry = calls[0].args[0].input.Entries![0];
    expect(entry.DetailType).toBe("ChannelUpdated");
    expect(entry.Source).toBe("vem.test.ivs");
    expect(entry.EventBusName).toBe("test-event-bus");

    const detail = JSON.parse(entry.Detail!);
    expect(detail.channelArn).toBe(MOCK_CHANNEL.arn);
    expect(detail.channelName).toBe(MOCK_CHANNEL.name);
    expect(detail.environment).toBe("test");
    expect(detail.updatedAt).toBeDefined();
  });

  it("throws when IVS UpdateChannelCommand fails", async () => {
    ivsMock.on(UpdateChannelCommand).rejects(new Error("IVS service error"));
    await expect(updateChannel(validPayload)).rejects.toThrow("IVS service error");
  });

  it("throws when EventBridge publish fails", async () => {
    eventBridgeMock.on(PutEventsCommand).rejects(new Error("EventBridge down"));
    await expect(updateChannel(validPayload)).rejects.toThrow("EventBridge down");
  });
});

describe("handler", () => {
  const validEvent: UpdateChannelPayload = { arn: CHANNEL_ARN };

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
    ivsMock.on(UpdateChannelCommand).rejects(notFound);

    const result = await handler(validEvent);
    expect(result.statusCode).toBe(404);

    const body = JSON.parse(result.body);
    expect(body.error).toBe("Channel not found");
    expect(body.arn).toBe(CHANNEL_ARN);
  });

  it("returns 409 when IVS throws ConflictException", async () => {
    const conflict = Object.assign(new Error("Stream is live"), {
      name: "ConflictException",
    });
    ivsMock.on(UpdateChannelCommand).rejects(conflict);

    const result = await handler(validEvent);
    expect(result.statusCode).toBe(409);

    const body = JSON.parse(result.body);
    expect(body.error).toMatch(/conflict/i);
    expect(body.arn).toBe(CHANNEL_ARN);
  });

  it("returns 500 on an unexpected error", async () => {
    ivsMock.on(UpdateChannelCommand).rejects(new Error("Unexpected failure"));

    const result = await handler(validEvent);
    expect(result.statusCode).toBe(500);

    const body = JSON.parse(result.body);
    expect(body.error).toBe("Internal server error");
    expect(body.message).toBe("Unexpected failure");
  });

  it("response body is always valid JSON", async () => {
    const result = await handler(validEvent);
    expect(() => JSON.parse(result.body)).not.toThrow();
  });
});