import { handler } from "../src/handlers/exhibition/leads";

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
    QueryCommand: jest.fn(),
    PutCommand: jest.fn(),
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

// ulid generates real IDs at runtime — no need to mock for these tests
jest.mock("ulid", () => ({
  ulid: () => "01FAKE0000000000000000000",
}));

const { __mockSend } = jest.requireMock("@aws-sdk/lib-dynamodb");

process.env.MAIN_TABLE_NAME = "test-table";
process.env.DOMAIN_EVENT_BUS_NAME = "test-bus";

// Reusable fixture for a fully-resolved visit flow:
// getBooth → getVisitorProfile → PutVisit → QueryLead(none) → PutLead → UpdateInteraction
function mockSuccessfulVisit() {
  __mockSend
    .mockResolvedValueOnce({ Item: { eventId: "event-1", exhibitorId: "exh-1" } }) // getBooth
    .mockResolvedValueOnce({
      // getVisitorProfile
      Item: {
        firstName: "Jane",
        lastName: "Doe",
        company: "Acme",
        email: "jane@example.com",
        jobTitle: "Engineer",
        interests: ["AI"],
      },
    })
    .mockResolvedValueOnce({}) // PutCommand — VISIT record
    .mockResolvedValueOnce({ Items: [] }) // QueryCommand — no existing lead
    .mockResolvedValueOnce({}) // PutCommand  — new LEAD record
    .mockResolvedValueOnce({}); // UpdateCommand — interaction + score
}

describe("Exhibition Leads handler — record booth visits", () => {
  beforeEach(() => {
    __mockSend.mockReset();
    // Suppress handler console.error output during tests. Jest's BufferedConsole
    // crashes when serializing ZodError objects (circular/complex structure).
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // ─── Happy path ───────────────────────────────────────────────────────────

  test("returns 201 with visitId, boothId, leadId and leadScore on ENTER", async () => {
    mockSuccessfulVisit();

    const event: any = {
      requestContext: {
        http: { method: "POST" },
        authorizer: { jwt: { claims: { sub: "visitor-1" } } },
      },
      rawPath: "/api/v1/booths/booth-1/visits",
      body: JSON.stringify({ action: "ENTER" }),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.boothId).toBe("booth-1");
    expect(body.visitId).toBeDefined();
    expect(body.leadId).toBeDefined();
    expect(typeof body.leadScore).toBe("number");
  });

  test("returns 201 and reuses an existing lead when one is found", async () => {
    __mockSend
      .mockResolvedValueOnce({ Item: { eventId: "event-1", exhibitorId: "exh-1" } })
      .mockResolvedValueOnce({
        Item: {
          firstName: "Jane",
          lastName: "Doe",
          company: "Acme",
          email: "jane@example.com",
          jobTitle: "Engineer",
          interests: ["AI"],
        },
      })
      .mockResolvedValueOnce({}) // PutCommand — VISIT
      .mockResolvedValueOnce({
        // QueryCommand — existing lead returned
        Items: [
          {
            leadId: "existing-lead-id",
            boothId: "booth-1",
            exhibitorId: "exh-1",
            visitorId: "visitor-1",
            eventId: "event-1",
            score: 10,
            interactions: [],
            visitorSnapshot: {},
            status: "NEW",
            capturedAt: "2024-01-01T00:00:00.000Z",
            updatedAt: "2024-01-01T00:00:00.000Z",
          },
        ],
      })
      .mockResolvedValueOnce({}); // UpdateCommand — interaction

    const event: any = {
      requestContext: {
        http: { method: "POST" },
        authorizer: { jwt: { claims: { sub: "visitor-1" } } },
      },
      rawPath: "/api/v1/booths/booth-1/visits",
      body: JSON.stringify({ action: "PRODUCT_VIEW", productId: "prod-1" }),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(201);
    const body = JSON.parse(result.body);
    expect(body.leadId).toBe("existing-lead-id");
  });

  // ─── Validation ───────────────────────────────────────────────────────────

  test("returns 400 with validation details for an invalid action", async () => {
    const event: any = {
      requestContext: {
        http: { method: "POST" },
        authorizer: { jwt: { claims: { sub: "visitor-1" } } },
      },
      rawPath: "/api/v1/booths/booth-1/visits",
      body: JSON.stringify({ action: "INVALID_ACTION" }),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body);
    expect(body.error).toBe("Validation error");
    expect(Array.isArray(body.details)).toBe(true);
  });

  test("returns 400 when body is missing the required action field", async () => {
    const event: any = {
      requestContext: {
        http: { method: "POST" },
        authorizer: { jwt: { claims: { sub: "visitor-1" } } },
      },
      rawPath: "/api/v1/booths/booth-1/visits",
      body: JSON.stringify({}),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(400);
  });

  // ─── Not found ────────────────────────────────────────────────────────────

  test("returns 404 when booth does not exist", async () => {
    __mockSend.mockResolvedValue({ Item: undefined }); // getBooth → miss

    const event: any = {
      requestContext: {
        http: { method: "POST" },
        authorizer: { jwt: { claims: { sub: "visitor-1" } } },
      },
      rawPath: "/api/v1/booths/booth-unknown/visits",
      body: JSON.stringify({ action: "ENTER" }),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(404);
    const body = JSON.parse(result.body);
    expect(body.error).toBe("Booth not found");
  });

  test("returns 404 when visitor profile does not exist", async () => {
    __mockSend
      .mockResolvedValueOnce({ Item: { eventId: "event-1", exhibitorId: "exh-1" } }) // getBooth
      .mockResolvedValueOnce({ Item: undefined }); // getVisitorProfile → miss

    const event: any = {
      requestContext: {
        http: { method: "POST" },
        authorizer: { jwt: { claims: { sub: "visitor-1" } } },
      },
      rawPath: "/api/v1/booths/booth-1/visits",
      body: JSON.stringify({ action: "ENTER" }),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(404);
    const body = JSON.parse(result.body);
    expect(body.error).toBe("Visitor profile not found");
  });

  test("returns 404 for an unrecognised route", async () => {
    const event: any = {
      requestContext: {
        http: { method: "POST" },
        authorizer: { jwt: { claims: { sub: "visitor-1" } } },
      },
      rawPath: "/api/v1/booths",
      body: JSON.stringify({ action: "ENTER" }),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(404);
  });

  // ─── Error handling ───────────────────────────────────────────────────────

  test("returns 500 when DynamoDB throws unexpectedly", async () => {
    __mockSend.mockRejectedValue(new Error("Unexpected DynamoDB error"));

    const event: any = {
      requestContext: {
        http: { method: "POST" },
        authorizer: { jwt: { claims: { sub: "visitor-1" } } },
      },
      rawPath: "/api/v1/booths/booth-1/visits",
      body: JSON.stringify({ action: "ENTER" }),
    };

    const result: any = await handler(event, {} as any, {} as any);

    expect(result.statusCode).toBe(500);
    const body = JSON.parse(result.body);
    expect(body.error).toBe("Internal server error");
  });
});
