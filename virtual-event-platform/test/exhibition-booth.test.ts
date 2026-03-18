import { handler } from "../src/handlers/exhibition/booth";

jest.mock("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({})),
}));

jest.mock("@aws-sdk/lib-dynamodb", () => {
  const send = jest.fn();

  return {
    DynamoDBDocumentClient: {
      from: jest.fn(() => ({ send })),
    },
    GetCommand: jest.fn(),
    UpdateCommand: jest.fn(),
    __mockSend: send,
  };
});

jest.mock("@aws-sdk/client-eventbridge", () => ({
  EventBridgeClient: jest.fn(() => ({
    send: jest.fn().mockResolvedValue({}),
  })),
  PutEventsCommand: jest.fn(),
}));

const { __mockSend } = jest.requireMock("@aws-sdk/lib-dynamodb");

process.env.MAIN_TABLE_NAME = "test-table";
process.env.DOMAIN_EVENT_BUS_NAME = "test-bus";

describe("Exhibition Booth handler", () => {
  beforeEach(() => {
    __mockSend.mockReset();
    // Suppress handler console.error output during tests. Jest's BufferedConsole
    // crashes when serializing ZodError objects (circular/complex structure).
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("GET returns 400 when eventId query param is missing", async () => {
    const event: any = {
      requestContext: {
        http: { method: "GET" },
        authorizer: { jwt: { claims: { sub: "user-123" } } },
      },
      rawPath: "/api/v1/exhibition/booths/booth-1",
      queryStringParameters: {},
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body);
    expect(body.error).toBe("eventId required");
  });

  test("GET returns 404 when booth does not exist in DynamoDB", async () => {
    __mockSend.mockResolvedValue({ Item: undefined });

    const event: any = {
      requestContext: {
        http: { method: "GET" },
        authorizer: { jwt: { claims: { sub: "user-123" } } },
      },
      rawPath: "/api/v1/exhibition/booths/booth-1",
      queryStringParameters: { eventId: "event-1" },
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(404);
    const body = JSON.parse(result.body);
    expect(body.error).toBe("Booth not found");
  });

  test("GET returns 200 with booth data", async () => {
    __mockSend.mockResolvedValue({
      Item: {
        boothId: "booth-1",
        eventId: "event-1",
        exhibitorId: "exh-1",
        exhibitorName: "Acme Corp",
      },
    });

    const event: any = {
      requestContext: {
        http: { method: "GET" },
        authorizer: { jwt: { claims: { sub: "user-123" } } },
      },
      rawPath: "/api/v1/exhibition/booths/booth-1",
      queryStringParameters: { eventId: "event-1" },
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body.boothId).toBe("booth-1");
    expect(body.exhibitorName).toBe("Acme Corp");
  });

  test("PUT returns 400 when eventId query param is missing", async () => {
    const event: any = {
      requestContext: {
        http: { method: "PUT" },
        authorizer: { jwt: { claims: { sub: "user-123" } } },
      },
      rawPath: "/api/v1/exhibition/booths/booth-1",
      queryStringParameters: {},
      body: JSON.stringify({ design: { modelUrl: "https://example.com/model.glb" } }),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(400);
  });

  test("PUT returns 400 when body fails Zod validation (invalid URL)", async () => {
    const event: any = {
      requestContext: {
        http: { method: "PUT" },
        authorizer: { jwt: { claims: { sub: "user-123" } } },
      },
      rawPath: "/api/v1/exhibition/booths/booth-1",
      queryStringParameters: { eventId: "event-1" },
      body: JSON.stringify({ design: { modelUrl: "not-a-url" } }),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body);
    expect(body.error).toBe("Invalid request body");
  });

  test("PUT returns 200 with updated booth attributes on success", async () => {
    __mockSend.mockResolvedValue({
      Attributes: {
        boothId: "booth-1",
        eventId: "event-1",
        updatedBy: "user-123",
      },
    });

    const event: any = {
      requestContext: {
        http: { method: "PUT" },
        authorizer: { jwt: { claims: { sub: "user-123" } } },
      },
      rawPath: "/api/v1/exhibition/booths/booth-1",
      queryStringParameters: { eventId: "event-1" },
      body: JSON.stringify({
        design: { modelUrl: "https://example.com/model.glb" },
      }),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(200);
    const body = JSON.parse(result.body);
    expect(body.updatedBy).toBe("user-123");
  });

  test("returns 404 for an unrecognised route", async () => {
    const event: any = {
      requestContext: {
        http: { method: "GET" },
        authorizer: { jwt: { claims: { sub: "user-123" } } },
      },
      rawPath: "/api/v1/exhibition/unknown",
      queryStringParameters: {},
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(404);
  });

  test("returns 500 when DynamoDB throws on update", async () => {
    __mockSend.mockRejectedValue(new Error("DynamoDB error"));

    const event: any = {
      requestContext: {
        http: { method: "PUT" },
        authorizer: { jwt: { claims: { sub: "user-123" } } },
      },
      rawPath: "/api/v1/exhibition/booths/booth-1",
      queryStringParameters: { eventId: "event-1" },
      body: JSON.stringify({
        design: { modelUrl: "https://example.com/model.glb" },
      }),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(500);
    const body = JSON.parse(result.body);
    expect(body.error).toBe("Internal server error");
  });
});
