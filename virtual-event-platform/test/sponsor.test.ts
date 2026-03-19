import { handler } from '../src/handlers/sponsors/sponsor';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { mockClient } from 'aws-sdk-client-mock';

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);

beforeEach(() => {
  ddbMock.reset();
  ebMock.reset();
  process.env.MAIN_TABLE_NAME = 'test-table';
  process.env.DOMAIN_EVENT_BUS_NAME = 'test-event-bus';
});

function createEvent(method: string, path: string, body?: any) {
  return {
    requestContext: {
      http: { method, path },
      authorizer: {
        jwt: {
          claims: { sub: 'user-123', 'cognito:username': 'testuser' },
        },
      },
    },
    rawPath: path,
    body: body ? JSON.stringify(body) : undefined,
  } as any;
}

async function invoke(event: any) {
  return await handler(event, {} as any, {} as any) as any;
}

describe('POST /api/v1/events/{eventId}/sponsors', () => {
  it('should return 201 when all required fields are provided', async () => {
    ddbMock.resolves({});
    ebMock.resolves({});

    const event = createEvent('POST', '/api/v1/events/evt-001/sponsors', {
      organizationId: 'org-001',
      packageId: 'pkg-001',
      name: 'TechCorp',
      contactEmail: 'sponsor@techcorp.com',
    });

    const result = await invoke(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(201);
    expect(body.item.name).toBe('TechCorp');
    expect(body.item.status).toBe('PENDING');
    expect(body.item.sponsorId).toBeDefined();
  });

  it('should return 400 when organizationId is missing', async () => {
    const event = createEvent('POST', '/api/v1/events/evt-001/sponsors', {
      name: 'TechCorp',
    });

    const result = await invoke(event);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toContain('organizationId');
  });

  it('should return 400 when body is empty', async () => {
    const event = createEvent('POST', '/api/v1/events/evt-001/sponsors', {});

    const result = await invoke(event);

    expect(result.statusCode).toBe(400);
  });

  it('should return 409 when sponsor already exists', async () => {
    const error = new Error('Condition not met');
    error.name = 'ConditionalCheckFailedException';
    ddbMock.rejectsOnce(error);

    const event = createEvent('POST', '/api/v1/events/evt-001/sponsors', {
      organizationId: 'org-001',
      packageId: 'pkg-001',
      name: 'TechCorp',
      contactEmail: 'sponsor@techcorp.com',
    });

    const result = await invoke(event);

    expect(result.statusCode).toBe(409);
  });
});

describe('GET /api/v1/events/{eventId}/sponsors', () => {
  it('should return 200 with list of sponsors', async () => {
    ddbMock.resolves({
      Items: [
        {
          sponsorId: 'sp-001',
          eventId: 'evt-001',
          name: 'TechCorp',
          status: 'PENDING',
          createdAt: '2026-03-19T00:00:00.000Z',
        },
      ],
    });

    const event = createEvent('GET', '/api/v1/events/evt-001/sponsors');

    const result = await invoke(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].name).toBe('TechCorp');
  });

  it('should return 200 with empty list when no sponsors exist', async () => {
    ddbMock.resolves({ Items: [] });

    const event = createEvent('GET', '/api/v1/events/evt-001/sponsors');

    const result = await invoke(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.items).toHaveLength(0);
  });
});

describe('GET /api/v1/events/{eventId}/sponsors/{sponsorId}', () => {
  it('should return 200 with sponsor details', async () => {
    ddbMock.resolves({
      Item: {
        sponsorId: 'sp-001',
        organizationId: 'org-001',
        eventId: 'evt-001',
        packageId: 'pkg-001',
        name: 'TechCorp',
        contactEmail: 'sponsor@techcorp.com',
        status: 'PENDING',
        createdAt: '2026-03-19T00:00:00.000Z',
        updatedAt: '2026-03-19T00:00:00.000Z',
      },
    });

    const event = createEvent('GET', '/api/v1/events/evt-001/sponsors/sp-001');

    const result = await invoke(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.item.sponsorId).toBe('sp-001');
    expect(body.item.name).toBe('TechCorp');
  });

  it('should return 404 when sponsor does not exist', async () => {
    ddbMock.resolves({ Item: undefined });

    const event = createEvent('GET', '/api/v1/events/evt-001/sponsors/sp-999');

    const result = await invoke(event);

    expect(result.statusCode).toBe(404);
  });
});

describe('PATCH /api/v1/events/{eventId}/sponsors/{sponsorId}', () => {
  it('should return 200 when status is updated', async () => {
    ddbMock.resolves({
      Attributes: {
        sponsorId: 'sp-001',
        organizationId: 'org-001',
        eventId: 'evt-001',
        packageId: 'pkg-001',
        name: 'TechCorp',
        contactEmail: 'sponsor@techcorp.com',
        status: 'APPROVED',
        createdAt: '2026-03-19T00:00:00.000Z',
        updatedAt: '2026-03-19T01:00:00.000Z',
      },
    });
    ebMock.resolves({});

    const event = createEvent('PATCH', '/api/v1/events/evt-001/sponsors/sp-001', {
      status: 'APPROVED',
    });

    const result = await invoke(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.item.status).toBe('APPROVED');
  });

  it('should return 400 when status is missing', async () => {
    const event = createEvent('PATCH', '/api/v1/events/evt-001/sponsors/sp-001', {});

    const result = await invoke(event);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toContain('status');
  });

  it('should return 400 when status is invalid', async () => {
    const event = createEvent('PATCH', '/api/v1/events/evt-001/sponsors/sp-001', {
      status: 'INVALID',
    });

    const result = await invoke(event);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toContain('Invalid status');
  });

  it('should return 409 when condition check fails', async () => {
    const error = new Error('Condition not met');
    error.name = 'ConditionalCheckFailedException';
    ddbMock.rejectsOnce(error);
    ebMock.resolves({});

    const event = createEvent('PATCH', '/api/v1/events/evt-001/sponsors/sp-001', {
      status: 'APPROVED',
    });

    const result = await invoke(event);

    expect(result.statusCode).toBe(409);
  });
});

describe('POST /api/v1/events/{eventId}/sponsors/{sponsorId}/contract', () => {
  it('should return 201 when contract is created', async () => {
    ddbMock.resolves({});
    ebMock.resolves({});

    const event = createEvent('POST', '/api/v1/events/evt-001/sponsors/sp-001/contract', {
      terms: {
        duration: '12 months',
        startDate: '2026-04-01',
        endDate: '2027-03-31',
        conditions: ['Exclusive booth placement'],
      },
      value: { amount: 50000, currency: 'USD' },
      signedBy: 'user-123',
    });

    const result = await invoke(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(201);
    expect(body.item.contractId).toBeDefined();
    expect(body.item.value.amount).toBe(50000);
    expect(body.item.paymentStatus).toBe('PENDING');
  });

  it('should return 400 when terms are missing', async () => {
    const event = createEvent('POST', '/api/v1/events/evt-001/sponsors/sp-001/contract', {
      value: { amount: 50000, currency: 'USD' },
    });

    const result = await invoke(event);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toContain('terms');
  });

  it('should return 409 when contract already exists', async () => {
    const error = new Error('Condition not met');
    error.name = 'ConditionalCheckFailedException';
    ddbMock.rejectsOnce(error);

    const event = createEvent('POST', '/api/v1/events/evt-001/sponsors/sp-001/contract', {
      terms: {
        duration: '12 months',
        startDate: '2026-04-01',
        endDate: '2027-03-31',
        conditions: ['Exclusive booth placement'],
      },
      value: { amount: 50000, currency: 'USD' },
      signedBy: 'user-123',
    });

    const result = await invoke(event);

    expect(result.statusCode).toBe(409);
  });
});

describe('GET /api/v1/events/{eventId}/sponsors/{sponsorId}/contract', () => {
  it('should return 200 with contract details', async () => {
    ddbMock.resolves({
      Items: [
        {
          contractId: 'ct-001',
          sponsorId: 'sp-001',
          signedAt: '2026-03-19T00:00:00.000Z',
          signedBy: 'user-123',
          terms: {
            duration: '12 months',
            startDate: '2026-04-01',
            endDate: '2027-03-31',
            conditions: ['Exclusive booth placement'],
          },
          value: { amount: 50000, currency: 'USD' },
          paymentStatus: 'PENDING',
        },
      ],
    });

    const event = createEvent('GET', '/api/v1/events/evt-001/sponsors/sp-001/contract');

    const result = await invoke(event);
    const body = JSON.parse(result.body);

    expect(result.statusCode).toBe(200);
    expect(body.item.contractId).toBe('ct-001');
    expect(body.item.value.amount).toBe(50000);
  });

  it('should return 404 when no contract exists', async () => {
    ddbMock.resolves({ Items: [] });

    const event = createEvent('GET', '/api/v1/events/evt-001/sponsors/sp-001/contract');

    const result = await invoke(event);

    expect(result.statusCode).toBe(404);
  });
});

describe('Unknown routes', () => {
  it('should return 404 for unknown path', async () => {
    const event = createEvent('GET', '/api/v1/unknown');

    const result = await invoke(event);

    expect(result.statusCode).toBe(404);
  });

  it('should return 500 for unexpected errors', async () => {
    ddbMock.rejectsOnce(new Error('Unexpected failure'));

    const event = createEvent('POST', '/api/v1/events/evt-001/sponsors', {
      organizationId: 'org-001',
      packageId: 'pkg-001',
      name: 'TechCorp',
      contactEmail: 'sponsor@techcorp.com',
    });

    const result = await invoke(event);

    expect(result.statusCode).toBe(500);
  });
});