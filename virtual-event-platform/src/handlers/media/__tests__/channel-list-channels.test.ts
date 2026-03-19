import { mockClient } from "aws-sdk-client-mock";
import { IvsClient, ListChannelsCommand } from "@aws-sdk/client-ivs";
import { listChannels, handler, ListChannelsPayload } from "./../channel-list-channels";

const ivsMock = mockClient(IvsClient);

const RECORDING_CONFIG_ARN =
  "arn:aws:ivs:us-east-1:123456789012:recording-configuration/rec123";

const MOCK_CHANNELS = [
  {
    arn: "arn:aws:ivs:us-east-1:123456789012:channel/ch1",
    name: "channel-one",
    type: "STANDARD",
    latencyMode: "LOW",
    authorized: false,
    recordingConfigurationArn: RECORDING_CONFIG_ARN,
    tags: { environment: "test" },
  },
  {
    arn: "arn:aws:ivs:us-east-1:123456789012:channel/ch2",
    name: "channel-two",
    type: "BASIC",
    latencyMode: "NORMAL",
    authorized: true,
    recordingConfigurationArn: RECORDING_CONFIG_ARN,
    tags: { environment: "test" },
  },
] as const;

beforeEach(() => {
  ivsMock.reset();
  process.env.ENVIRONMENT = "test";

  // Default happy-path mock
  ivsMock.on(ListChannelsCommand).resolves({
    channels: [...MOCK_CHANNELS],
    nextToken: undefined,
  });
});

// ─── listChannels (core function) ─────────────────────────────────────────────

describe("listChannels", () => {
  it("returns 200 with mapped channel array", async () => {
    const result = await listChannels({});

    expect(result.statusCode).toBe(200);

    const body = JSON.parse(result.body);
    expect(body.channels).toHaveLength(2);
    expect(body.channels[0].arn).toBe(MOCK_CHANNELS[0].arn);
    expect(body.channels[0].name).toBe(MOCK_CHANNELS[0].name);
    expect(body.channels[0].type).toBe(MOCK_CHANNELS[0].type);
    expect(body.channels[0].latencyMode).toBe(MOCK_CHANNELS[0].latencyMode);
    expect(body.channels[0].authorized).toBe(MOCK_CHANNELS[0].authorized);
    expect(body.channels[0].recordingConfigurationArn).toBe(RECORDING_CONFIG_ARN);
  });

  it("returns correct count matching the number of channels", async () => {
    const result = await listChannels({});
    const body = JSON.parse(result.body);

    expect(body.count).toBe(2);
  });

  it("includes environment in the response body", async () => {
    // ENVIRONMENT is captured at module load time, so we isolate the module
    // after setting the env var to ensure the correct value is used.
    process.env.ENVIRONMENT = "test";
    let result!: Promise<{ statusCode: number; body: string }>;
    jest.isolateModules(() => {
      const { listChannels: fn } = require("./../channel-list-channels");
      result = fn({});
    });
    const body = JSON.parse((await result).body);
    expect(body.environment).toBe("test");
  });

  it("returns nextToken as null when there are no more pages", async () => {
    const result = await listChannels({});
    const body = JSON.parse(result.body);

    expect(body.nextToken).toBeNull();
  });

  it("forwards nextToken from IVS when more pages exist", async () => {
    ivsMock
      .on(ListChannelsCommand)
      .resolves({ channels: [...MOCK_CHANNELS], nextToken: "page-2-token" });

    const result = await listChannels({});
    const body = JSON.parse(result.body);

    expect(body.nextToken).toBe("page-2-token");
  });

  it("passes nextToken to IVS for paginated requests", async () => {
    await listChannels({ nextToken: "page-2-token" });

    const input = ivsMock.commandCalls(ListChannelsCommand)[0].args[0].input;
    expect(input.nextToken).toBe("page-2-token");
  });

  it("uses default maxResults of 50 when not specified", async () => {
    await listChannels({});

    const input = ivsMock.commandCalls(ListChannelsCommand)[0].args[0].input;
    expect(input.maxResults).toBe(50);
  });

  it("forwards a custom maxResults to IVS", async () => {
    await listChannels({ maxResults: 10 });

    const input = ivsMock.commandCalls(ListChannelsCommand)[0].args[0].input;
    expect(input.maxResults).toBe(10);
  });

  it("forwards filterByName to IVS when provided", async () => {
    await listChannels({ filterByName: "channel-one" });

    const input = ivsMock.commandCalls(ListChannelsCommand)[0].args[0].input;
    expect(input.filterByName).toBe("channel-one");
  });

  it("forwards filterByRecordingConfigurationArn to IVS when provided", async () => {
    await listChannels({ filterByRecordingConfigurationArn: RECORDING_CONFIG_ARN });

    const input = ivsMock.commandCalls(ListChannelsCommand)[0].args[0].input;
    expect(input.filterByRecordingConfigurationArn).toBe(RECORDING_CONFIG_ARN);
  });

  it("returns empty channels array and count of 0 when IVS returns no channels", async () => {
    ivsMock.on(ListChannelsCommand).resolves({ channels: [] });

    const result = await listChannels({});
    const body = JSON.parse(result.body);

    expect(body.channels).toEqual([]);
    expect(body.count).toBe(0);
  });

  it("handles undefined channels from IVS gracefully", async () => {
    ivsMock.on(ListChannelsCommand).resolves({ channels: undefined });

    const result = await listChannels({});
    const body = JSON.parse(result.body);

    expect(body.channels).toEqual([]);
    expect(body.count).toBe(0);
  });

  it("throws when IVS ListChannelsCommand fails", async () => {
    ivsMock.on(ListChannelsCommand).rejects(new Error("IVS service error"));

    await expect(listChannels({})).rejects.toThrow("IVS service error");
  });
});

// ─── handler (Lambda entry point) ────────────────────────────────────────────

describe("handler", () => {
  it("returns 200 with an empty payload", async () => {
    const result = await handler({});
    expect(result.statusCode).toBe(200);
  });

  it("returns 200 with all optional filters provided", async () => {
    const event: ListChannelsPayload = {
      filterByName: "channel-one",
      filterByRecordingConfigurationArn: RECORDING_CONFIG_ARN,
      maxResults: 25,
      nextToken: "some-token",
    };

    ivsMock.on(ListChannelsCommand).resolves({ channels: [MOCK_CHANNELS[0]] });

    const result = await handler(event);
    expect(result.statusCode).toBe(200);
  });

  it("returns 500 when IVS throws an unexpected error", async () => {
    ivsMock.on(ListChannelsCommand).rejects(new Error("Unexpected failure"));

    const result = await handler({});
    expect(result.statusCode).toBe(500);

    const body = JSON.parse(result.body);
    expect(body.error).toBe("Internal server error");
    expect(body.message).toBe("Unexpected failure");
  });

  it("response body is always valid JSON", async () => {
    const result = await handler({});
    expect(() => JSON.parse(result.body)).not.toThrow();
  });
});