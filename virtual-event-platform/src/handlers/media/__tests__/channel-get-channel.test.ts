import { mockClient } from "aws-sdk-client-mock";
import {
  IvsClient,
  GetChannelCommand,
  GetStreamKeyCommand,
  ListStreamKeysCommand,
} from "@aws-sdk/client-ivs";
import { getChannel, handler, GetChannelPayload } from "../channel-get-channel";

const ivsMock = mockClient(IvsClient);

const CHANNEL_ARN = "arn:aws:ivs:us-east-1:123456789012:channel/abc123";

const MOCK_CHANNEL = {
  arn: CHANNEL_ARN,
  name: "test-channel",
  type: "STANDARD",
  latencyMode: "LOW",
  playbackUrl: "https://playback.example.com/stream",
  ingestEndpoint: "rtmps://ingest.example.com/app",
  authorized: false,
  recordingConfigurationArn:
    "arn:aws:ivs:us-east-1:123456789012:recording-configuration/rec123",
  playbackRestrictionPolicyArn: undefined,
  tags: { environment: "test" },
} as const;

const MOCK_STREAM_KEY_SUMMARIES = [
  { arn: "arn:aws:ivs:us-east-1:123456789012:stream-key/sk1" },
] as const;

const MOCK_STREAM_KEY_DETAIL = {
  arn: "arn:aws:ivs:us-east-1:123456789012:stream-key/sk1",
  channelArn: CHANNEL_ARN,
  value: "sk-us-east-1-abc123",
  tags: {},
} as const;

beforeEach(() => {
  ivsMock.reset();
  process.env.ENVIRONMENT = "test";

  // Default happy-path mocks
  ivsMock.on(GetChannelCommand).resolves({ channel: MOCK_CHANNEL });
  ivsMock
    .on(ListStreamKeysCommand)
    .resolves({ streamKeys: [...MOCK_STREAM_KEY_SUMMARIES] });
  ivsMock
    .on(GetStreamKeyCommand)
    .resolves({ streamKey: MOCK_STREAM_KEY_DETAIL });
});

describe("getChannel", () => {
  const validPayload: GetChannelPayload = { arn: CHANNEL_ARN };

  it("returns 200 with correct channel shape", async () => {
    const result = await getChannel(validPayload);

    expect(result.statusCode).toBe(200);

    const body = JSON.parse(result.body);
    expect(body.channel.arn).toBe(MOCK_CHANNEL.arn);
    expect(body.channel.name).toBe(MOCK_CHANNEL.name);
    expect(body.channel.type).toBe(MOCK_CHANNEL.type);
    expect(body.channel.latencyMode).toBe(MOCK_CHANNEL.latencyMode);
    expect(body.channel.playbackUrl).toBe(MOCK_CHANNEL.playbackUrl);
    expect(body.channel.ingestEndpoint).toBe(MOCK_CHANNEL.ingestEndpoint);
    expect(body.channel.authorized).toBe(MOCK_CHANNEL.authorized);
    expect(body.channel.recordingConfigurationArn).toBe(
      MOCK_CHANNEL.recordingConfigurationArn
    );
  });

  it("calls GetChannelCommand with the correct ARN", async () => {
    await getChannel(validPayload);

    const calls = ivsMock.commandCalls(GetChannelCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.arn).toBe(CHANNEL_ARN);
  });

  it("includes environment in the response body", async () => {
    // ENVIRONMENT is captured at module load time, so we isolate the module
    // after setting the env var to ensure the correct value is used.
    process.env.ENVIRONMENT = "test";
    let result!: Awaited<ReturnType<typeof import("./../channel-get-channel").getChannel>>;
    jest.isolateModules(() => {
      const { getChannel: fn } = require("./../channel-get-channel");
      result = fn(validPayload);
    });
    const body = JSON.parse((await result).body);
    expect(body.environment).toBe("test");
  });

  it("does not include streamKeys when includeStreamKey is omitted", async () => {
    const result = await getChannel(validPayload);
    const body = JSON.parse(result.body);

    expect(body.streamKeys).toBeUndefined();
    expect(ivsMock.commandCalls(ListStreamKeysCommand)).toHaveLength(0);
    expect(ivsMock.commandCalls(GetStreamKeyCommand)).toHaveLength(0);
  });

  it("does not include streamKeys when includeStreamKey is false", async () => {
    const result = await getChannel({ arn: CHANNEL_ARN, includeStreamKey: false });
    const body = JSON.parse(result.body);

    expect(body.streamKeys).toBeUndefined();
    expect(ivsMock.commandCalls(ListStreamKeysCommand)).toHaveLength(0);
  });

  describe("when includeStreamKey is true", () => {
    const payloadWithKey: GetChannelPayload = {
      arn: CHANNEL_ARN,
      includeStreamKey: true,
    };

    it("lists stream keys for the channel", async () => {
      await getChannel(payloadWithKey);

      const calls = ivsMock.commandCalls(ListStreamKeysCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input.channelArn).toBe(CHANNEL_ARN);
    });

    it("fetches full detail for each stream key", async () => {
      await getChannel(payloadWithKey);

      const calls = ivsMock.commandCalls(GetStreamKeyCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0].args[0].input.arn).toBe(MOCK_STREAM_KEY_SUMMARIES[0].arn);
    });

    it("includes hydrated streamKeys in the response body", async () => {
      const result = await getChannel(payloadWithKey);
      const body = JSON.parse(result.body);

      expect(body.streamKeys).toHaveLength(1);
      expect(body.streamKeys[0].arn).toBe(MOCK_STREAM_KEY_DETAIL.arn);
      expect(body.streamKeys[0].channelArn).toBe(MOCK_STREAM_KEY_DETAIL.channelArn);
      expect(body.streamKeys[0].value).toBe(MOCK_STREAM_KEY_DETAIL.value);
    });

    it("returns an empty streamKeys array when the channel has no stream keys", async () => {
      ivsMock.on(ListStreamKeysCommand).resolves({ streamKeys: [] });

      const result = await getChannel(payloadWithKey);
      const body = JSON.parse(result.body);

      expect(body.streamKeys).toEqual([]);
      expect(ivsMock.commandCalls(GetStreamKeyCommand)).toHaveLength(0);
    });

    it("fetches detail for each key when multiple stream keys exist", async () => {
      ivsMock.on(ListStreamKeysCommand).resolves({
        streamKeys: [
          { arn: "arn:aws:ivs:us-east-1:123456789012:stream-key/sk1" },
          { arn: "arn:aws:ivs:us-east-1:123456789012:stream-key/sk2" },
        ],
      });

      await getChannel(payloadWithKey);

      expect(ivsMock.commandCalls(GetStreamKeyCommand)).toHaveLength(2);
    });
  });

  it("throws when GetChannelCommand fails", async () => {
    ivsMock.on(GetChannelCommand).rejects(new Error("IVS service error"));

    await expect(getChannel(validPayload)).rejects.toThrow("IVS service error");
  });

  it("throws when ListStreamKeysCommand fails", async () => {
    ivsMock.on(ListStreamKeysCommand).rejects(new Error("List failed"));

    await expect(
      getChannel({ arn: CHANNEL_ARN, includeStreamKey: true })
    ).rejects.toThrow("List failed");
  });

  it("throws when GetStreamKeyCommand fails", async () => {
    ivsMock.on(GetStreamKeyCommand).rejects(new Error("Key fetch failed"));

    await expect(
      getChannel({ arn: CHANNEL_ARN, includeStreamKey: true })
    ).rejects.toThrow("Key fetch failed");
  });
});

// ─── handler (Lambda entry point) ────────────────────────────────────────────

describe("handler", () => {
  const validEvent: GetChannelPayload = { arn: CHANNEL_ARN };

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
    ivsMock.on(GetChannelCommand).rejects(notFound);

    const result = await handler(validEvent);
    expect(result.statusCode).toBe(404);

    const body = JSON.parse(result.body);
    expect(body.error).toBe("Channel not found");
    expect(body.arn).toBe(CHANNEL_ARN);
  });

  it("returns 500 on an unexpected error", async () => {
    ivsMock.on(GetChannelCommand).rejects(new Error("Unexpected failure"));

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