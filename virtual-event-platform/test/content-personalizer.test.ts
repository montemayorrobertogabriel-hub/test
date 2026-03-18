import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';
import { handler } from '../src/handlers/events/content-personalizer';
import type { PersonalizeContentInput } from '../src/shared/utils/types';

const ddbMock = mockClient(DynamoDBClient);

beforeEach(() => {
  ddbMock.reset();
  process.env.MAIN_TABLE_NAME = 'test-table';
});

// Fixtures
const basePreferences = {
  userId: 'user-001',
  firstName: 'John',
  lastName: 'Doe',
  displayName: 'John Doe',
  timezone: 'America/New_York',
  locale: 'en-US',
  channels: [],
  categories: [],
  createdAt: '2025-01-01T00:00:00Z',
  updatedAt: '2025-01-01T00:00:00Z',
};

const baseInput: PersonalizeContentInput = {
  userId: 'user-001',
  templateId: 'tmpl-001',
  channel: 'EMAIL',
  rawContent: {
    subject: 'Hello {{user.firstName}}',
    body: '<p>Welcome, {{user.displayName}}!</p>',
  },
};

function mockPreferences(prefs: object | null) {
  ddbMock.on(GetItemCommand).resolves({
    Item: prefs ? marshall(prefs) : undefined,
  });
}

// Variable Interpolation 
describe('variable interpolation', () => {
  it('substitutes user preference variables into subject and body', async () => {
    mockPreferences(basePreferences);

    const result = await handler(baseInput);

    expect(result.personalizedContent.subject).toBe('Hello John');
    expect(result.personalizedContent.body).toBe('<p>Welcome, John Doe!</p>');
    expect(result.personalizationApplied).toContain('var:user.firstName');
    expect(result.personalizationApplied).toContain('var:user.displayName');
  });

  it('substitutes explicit variables and they override preference variables', async () => {
    mockPreferences(basePreferences);

    const result = await handler({
      ...baseInput,
      rawContent: { body: 'Order {{orderId}} confirmed' },
      variables: { orderId: 'ORD-999' },
    });

    expect(result.personalizedContent.body).toBe('Order ORD-999 confirmed');
    expect(result.personalizationApplied).toContain('var:orderId');
  });

  it('substitutes event context variables', async () => {
    mockPreferences(null);

    const result = await handler({
      ...baseInput,
      rawContent: { body: 'Booth {{event.boothName}} visited' },
      eventContext: { boothName: 'Tech Expo' },
    });

    expect(result.personalizedContent.body).toBe('Booth Tech Expo visited');
  });

  it('leaves unresolved variables as-is without throwing', async () => {
    mockPreferences(null);

    const result = await handler({
      ...baseInput,
      rawContent: { body: 'Hello {{unknown.var}}' },
    });

    expect(result.personalizedContent.body).toBe('Hello {{unknown.var}}');
  });

  it('does not interpolate imageUrl for security', async () => {
    mockPreferences(basePreferences);
    const imageUrl = 'https://cdn.example.com/image.png';

    const result = await handler({
      ...baseInput,
      rawContent: { body: 'body', imageUrl },
    });

    expect(result.personalizedContent.imageUrl).toBe(imageUrl);
  });
});

// No Preferences 
describe('missing preferences', () => {
  it('returns en-US locale when no preferences found', async () => {
    mockPreferences(null);

    const result = await handler({
      ...baseInput,
      rawContent: { body: 'Hello' },
    });

    expect(result.locale).toBe('en-US');
  });

  it('proceeds without error when DynamoDB returns no item', async () => {
    mockPreferences(null);

    await expect(handler({ ...baseInput, rawContent: { body: 'Hi' } })).resolves.toBeDefined();
  });

  it('proceeds without error when DynamoDB throws', async () => {
    ddbMock.on(GetItemCommand).rejects(new Error('DynamoDB unavailable'));

    await expect(handler({ ...baseInput, rawContent: { body: 'Hi' } })).resolves.toBeDefined();
  });
});

// Channel Adaptations 
describe('SMS channel adaptations', () => {
  it('strips HTML tags from body', async () => {
    mockPreferences(null);

    const result = await handler({
      ...baseInput,
      channel: 'SMS',
      rawContent: { body: '<p>Hello <strong>world</strong></p>' },
    });

    expect(result.personalizedContent.body).toBe('Hello world');
    expect(result.personalizationApplied).toContain('sms:stripped-html');
  });

  it('truncates body to 160 chars', async () => {
    mockPreferences(null);
    const longBody = 'A'.repeat(200);

    const result = await handler({
      ...baseInput,
      channel: 'SMS',
      rawContent: { body: longBody },
    });

    expect(result.personalizedContent.body.length).toBeLessThanOrEqual(160);
    expect(result.personalizedContent.body.endsWith('...')).toBe(true);
    expect(result.personalizationApplied).toContain('sms:truncated');
  });

  it('removes subject, ctaText, and imageUrl for SMS', async () => {
    mockPreferences(null);

    const result = await handler({
      ...baseInput,
      channel: 'SMS',
      rawContent: {
        subject: 'Subject',
        body: 'Body',
        ctaText: 'Click here',
        imageUrl: 'https://example.com/img.png',
      },
    });

    expect(result.personalizedContent.subject).toBeUndefined();
    expect(result.personalizedContent.ctaText).toBeUndefined();
    expect(result.personalizedContent.imageUrl).toBeUndefined();
  });

  it('does not truncate body at or under 160 chars', async () => {
    mockPreferences(null);
    const shortBody = 'A'.repeat(160);

    const result = await handler({
      ...baseInput,
      channel: 'SMS',
      rawContent: { body: shortBody },
    });

    expect(result.personalizationApplied).not.toContain('sms:truncated');
  });
});

describe('PUSH channel adaptations', () => {
  it('strips HTML and truncates long body', async () => {
    mockPreferences(null);

    const result = await handler({
      ...baseInput,
      channel: 'PUSH',
      rawContent: { body: '<p>' + 'B'.repeat(200) + '</p>' },
    });

    expect(result.personalizedContent.body).not.toContain('<p>');
    expect(result.personalizedContent.body.length).toBeLessThanOrEqual(178);
    expect(result.personalizationApplied).toContain('push:truncated-body');
  });

  it('truncates subject over 65 chars', async () => {
    mockPreferences(null);

    const result = await handler({
      ...baseInput,
      channel: 'PUSH',
      rawContent: { subject: 'S'.repeat(70), body: 'body' },
    });

    expect(result.personalizedContent.subject!.length).toBeLessThanOrEqual(65);
    expect(result.personalizationApplied).toContain('push:truncated-subject');
  });
});

describe('EMAIL and IN_APP channel adaptations', () => {
  it('does not strip HTML for EMAIL', async () => {
    mockPreferences(null);
    const htmlBody = '<p>Hello <strong>world</strong></p>';

    const result = await handler({
      ...baseInput,
      channel: 'EMAIL',
      rawContent: { body: htmlBody },
    });

    expect(result.personalizedContent.body).toBe(htmlBody);
    expect(result.personalizationApplied).toContain('email:no-change');
  });

  it('does not strip HTML for IN_APP', async () => {
    mockPreferences(null);
    const htmlBody = '<p>In-app content</p>';

    const result = await handler({
      ...baseInput,
      channel: 'IN_APP',
      rawContent: { body: htmlBody },
    });

    expect(result.personalizedContent.body).toBe(htmlBody);
    expect(result.personalizationApplied).toContain('in_app:no-change');
  });
});

describe('SLACK and WEBHOOK channel adaptations', () => {
  it.each(['SLACK', 'WEBHOOK'] as const)('strips HTML for %s channel', async (channel) => {
    mockPreferences(null);

    const result = await handler({
      ...baseInput,
      channel,
      rawContent: { body: '<b>Alert</b>' },
    });

    expect(result.personalizedContent.body).toBe('Alert');
    expect(result.personalizationApplied).toContain(`${channel.toLowerCase()}:stripped-html`);
  });
});

// Output Shape 
describe('output shape', () => {
  it('returns correct userId and channel in output', async () => {
    mockPreferences(basePreferences);

    const result = await handler(baseInput);

    expect(result.userId).toBe(baseInput.userId);
    expect(result.channel).toBe(baseInput.channel);
  });

  it('returns locale from user preferences', async () => {
    mockPreferences({ ...basePreferences, locale: 'fr-FR' });

    const result = await handler({ ...baseInput, rawContent: { body: 'Bonjour' } });

    expect(result.locale).toBe('fr-FR');
  });
});