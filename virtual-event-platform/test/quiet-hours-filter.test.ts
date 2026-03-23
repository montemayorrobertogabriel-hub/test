import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import {
  SQSClient,
  SendMessageCommand,
  type SendMessageCommandOutput,
} from '@aws-sdk/client-sqs';
import { marshall } from '@aws-sdk/util-dynamodb';
import { handler } from '../src/handlers/events/quiet-hours-filter';
import type { QuietHoursFilterInput } from '../src/shared/utils/types';

const ddbMock = mockClient(DynamoDBClient);
const sqsMock = mockClient(SQSClient);

beforeEach(() => {
  ddbMock.reset();
  sqsMock.reset();
  sqsMock.on(SendMessageCommand).resolves({
    MessageId: 'mock-msg-id',
    $metadata: { httpStatusCode: 200 },
  } as SendMessageCommandOutput);
  process.env.MAIN_TABLE_NAME = 'test-table';
  process.env.NOTIFICATION_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789/test-queue';
});

// Fixtures
const baseInput: QuietHoursFilterInput = {
  notificationId: 'notif-001',
  userId: 'user-001',
  channel: 'EMAIL',
  priority: 'MEDIUM',
  originalPayload: { templateId: 'tmpl-001' },
};

function mockPreferences(quietHours: { start: string; end: string } | null, timezone = 'UTC') {
  ddbMock.on(GetItemCommand).resolves({
    Item: quietHours
      ? marshall({
          userId: 'user-001',
          timezone,
          quietHours,
          channels: [],
          categories: [],
          createdAt: '2025-01-01T00:00:00Z',
          updatedAt: '2025-01-01T00:00:00Z',
        })
      : undefined,
  });
}

// Priority Exemptions
describe('priority exemptions', () => {
  it.each(['CRITICAL', 'HIGH'] as const)(
    'returns PROCEED for %s priority without checking quiet hours',
    async (priority) => {
      // DynamoDB should never be called for exempt priorities
      ddbMock.on(GetItemCommand).rejects(new Error('Should not be called'));

      const result = await handler({ ...baseInput, priority });

      expect(result.action).toBe('PROCEED');
      expect(result.reason).toContain(priority);
      expect(ddbMock.calls()).toHaveLength(0);
    }
  );

  it.each(['MEDIUM', 'LOW'] as const)(
    'does not exempt %s priority — checks quiet hours',
    async (priority) => {
      mockPreferences(null);

      const result = await handler({ ...baseInput, priority });

      expect(ddbMock.calls()).toHaveLength(1);
      expect(result.action).toBe('PROCEED'); // no quiet hours configured
    }
  );
});

// Channel Exemptions
describe('channel exemptions', () => {
  it.each(['IN_APP', 'WEBHOOK'] as const)(
    'returns PROCEED for %s channel without checking quiet hours',
    async (channel) => {
      ddbMock.on(GetItemCommand).rejects(new Error('Should not be called'));

      const result = await handler({ ...baseInput, channel, priority: 'LOW' });

      expect(result.action).toBe('PROCEED');
      expect(result.reason).toContain(channel);
      expect(ddbMock.calls()).toHaveLength(0);
    }
  );
});

// Pre-scheduled
describe('pre-scheduled notifications', () => {
  it('returns PROCEED when scheduledFor is set, skipping quiet hours check', async () => {
    ddbMock.on(GetItemCommand).rejects(new Error('Should not be called'));

    const result = await handler({
      ...baseInput,
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
    });

    expect(result.action).toBe('PROCEED');
    expect(result.reason).toContain('pre-scheduled');
    expect(ddbMock.calls()).toHaveLength(0);
  });
});

// No Quiet Hours Configured
describe('no quiet hours configured', () => {
  it('returns PROCEED when user has no preferences record', async () => {
    mockPreferences(null);

    const result = await handler(baseInput);

    expect(result.action).toBe('PROCEED');
    expect(result.reason).toContain('No quiet hours configured');
  });

  it('returns PROCEED when preferences exist but quietHours is not set', async () => {
    ddbMock.on(GetItemCommand).resolves({
      Item: marshall({
        userId: 'user-001',
        timezone: 'UTC',
        channels: [],
        categories: [],
        createdAt: '2025-01-01T00:00:00Z',
        updatedAt: '2025-01-01T00:00:00Z',
        // no quietHours field
      }),
    });

    const result = await handler(baseInput);

    expect(result.action).toBe('PROCEED');
  });

  it('returns PROCEED when DynamoDB throws', async () => {
    ddbMock.on(GetItemCommand).rejects(new Error('DynamoDB unavailable'));

    const result = await handler(baseInput);

    expect(result.action).toBe('PROCEED');
  });
});

// Outside Quiet Hours
describe('current time outside quiet hours', () => {
  it('returns PROCEED when current UTC time is outside the quiet window', async () => {
    // Set quiet hours to a window that does NOT include the current time.
    // We use a 1-minute window starting 2 hours in the future so it will
    // never overlap regardless of when the test runs.
    const now = new Date();
    const futureHour = (now.getUTCHours() + 2) % 24;
    const start = `${String(futureHour).padStart(2, '0')}:00`;
    const end   = `${String(futureHour).padStart(2, '0')}:01`;

    mockPreferences({ start, end }, 'UTC');

    const result = await handler(baseInput);

    expect(result.action).toBe('PROCEED');
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });
});

// Inside Quiet Hours
describe('current time inside quiet hours', () => {
  it('returns DELAY and re-queues notification when inside quiet hours', async () => {
    // All-day quiet window 00:00–23:59 guarantees we are always inside it
    mockPreferences({ start: '00:00', end: '23:59' }, 'UTC');

    const result = await handler(baseInput);

    expect(result.action).toBe('DELAY');
    expect(result.deliverAt).toBeDefined();
    expect(new Date(result.deliverAt!).getTime()).toBeGreaterThan(Date.now());
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(1);
  });

  it('includes _quietHoursDelay flag and deliverAt in re-queued message body', async () => {
    mockPreferences({ start: '00:00', end: '23:59' }, 'UTC');

    await handler(baseInput);

    const sqsCall = sqsMock.commandCalls(SendMessageCommand)[0];
    const body = JSON.parse(sqsCall.args[0].input.MessageBody!);

    expect(body._quietHoursDelay).toBe(true);
    expect(body.scheduledFor).toBeDefined();
    expect(body.notificationId).toBe(baseInput.notificationId);
    expect(body.userId).toBe(baseInput.userId);
  });

  it('passes original payload fields into re-queued message', async () => {
    mockPreferences({ start: '00:00', end: '23:59' }, 'UTC');

    await handler({
      ...baseInput,
      originalPayload: { templateId: 'tmpl-abc', category: 'MARKETING' },
    });

    const sqsCall = sqsMock.commandCalls(SendMessageCommand)[0];
    const body = JSON.parse(sqsCall.args[0].input.MessageBody!);
    expect(body.templateId).toBe('tmpl-abc');
    expect(body.category).toBe('MARKETING');
  });

  it('caps SQS DelaySeconds at 900', async () => {
    mockPreferences({ start: '00:00', end: '23:59' }, 'UTC');

    await handler(baseInput);

    const sqsCall = sqsMock.commandCalls(SendMessageCommand)[0];
    expect(sqsCall.args[0].input.DelaySeconds).toBeLessThanOrEqual(900);
  });
});

// Output Shape
describe('output shape', () => {
  it('always returns notificationId and userId', async () => {
    mockPreferences(null);

    const result = await handler(baseInput);

    expect(result.notificationId).toBe(baseInput.notificationId);
    expect(result.userId).toBe(baseInput.userId);
  });

  it('does not include deliverAt when action is PROCEED', async () => {
    mockPreferences(null);

    const result = await handler(baseInput);

    expect(result.deliverAt).toBeUndefined();
  });
});