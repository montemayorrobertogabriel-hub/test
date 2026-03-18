import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBClient, GetItemCommand, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { marshall } from '@aws-sdk/util-dynamodb';
import { handler } from '../src/handlers/events/delivery-tracker';
import type { SNSEvent } from 'aws-lambda';

const ddbMock = mockClient(DynamoDBClient);
const ebMock  = mockClient(EventBridgeClient);

beforeEach(() => {
  ddbMock.reset();
  ebMock.reset();
  ddbMock.on(GetItemCommand).resolves({ Item: undefined });
  ddbMock.on(PutItemCommand).resolves({});
  ddbMock.on(UpdateItemCommand).resolves({});
  ebMock.on(PutEventsCommand).resolves({ FailedEntryCount: 0, Entries: [] });
  process.env.MAIN_TABLE_NAME        = 'test-table';
  process.env.DOMAIN_EVENT_BUS_NAME  = 'test-event-bus';
  process.env.ENVIRONMENT            = 'test';
});

// Helpers
function makeSnsEvent(message: object): SNSEvent {
  return {
    Records: [
      {
        EventSource: 'aws:sns',
        EventVersion: '1.0',
        EventSubscriptionArn: 'arn:aws:sns:us-east-1:123:test',
        Sns: {
          Type: 'Notification',
          MessageId: 'msg-001',
          TopicArn: 'arn:aws:sns:us-east-1:123:test',
          Subject: null as any,
          Message: JSON.stringify(message),
          Timestamp: new Date().toISOString(),
          SignatureVersion: '1',
          Signature: '',
          SigningCertUrl: '',
          UnsubscribeUrl: '',
          MessageAttributes: {},
        },
      },
    ],
  };
}

function mockNotificationRef(notificationId: string) {
  ddbMock.on(GetItemCommand).resolvesOnce({
    Item: marshall({ notificationId }),
  });
}

const sesDeliveryMessage = {
  notificationType: 'Delivery',
  mail: {
    messageId: 'ses-msg-001',
    timestamp: '2026-03-17T10:00:00Z',
    destination: ['user@example.com'],
    source: 'noreply@vem.io',
    headers: [{ name: 'x-vem-notification-id', value: 'notif-001' }],
  },
  delivery: {
    timestamp: '2026-03-17T10:00:01Z',
    processingTimeMillis: 100,
    recipients: ['user@example.com'],
    smtpResponse: '250 OK',
  },
};

const sesBounceMessage = {
  notificationType: 'Bounce',
  mail: {
    messageId: 'ses-msg-002',
    timestamp: '2026-03-17T10:00:00Z',
    destination: ['bounce@example.com'],
    source: 'noreply@vem.io',
    headers: [{ name: 'x-vem-notification-id', value: 'notif-002' }],
  },
  bounce: {
    bounceType: 'Permanent',
    bounceSubType: 'General',
    bouncedRecipients: [
      { emailAddress: 'bounce@example.com', diagnosticCode: '550 User unknown' },
    ],
    timestamp: '2026-03-17T10:00:02Z',
    feedbackId: 'feedback-001',
  },
};

const sesComplaintMessage = {
  notificationType: 'Complaint',
  mail: {
    messageId: 'ses-msg-003',
    timestamp: '2026-03-17T10:00:00Z',
    destination: ['complaint@example.com'],
    source: 'noreply@vem.io',
    headers: [{ name: 'x-vem-notification-id', value: 'notif-003' }],
  },
  complaint: {
    complainedRecipients: [{ emailAddress: 'complaint@example.com' }],
    timestamp: '2026-03-17T10:00:03Z',
    feedbackId: 'feedback-002',
    complaintFeedbackType: 'abuse',
  },
};

const pinpointSmsSuccess = {
  eventType: 'sms.SUCCESS',
  attributes: {
    message_id: 'pp-msg-001',
    record_status: 'DELIVERED',
    destination_phone_number: '+15005550001',
  },
};

const pinpointPushFailure = {
  eventType: 'push.FAILURE',
  attributes: {
    message_id: 'pp-msg-002',
    record_status: 'INVALID_TOKEN',
  },
};

// SES Delivery
describe('SES Delivery events', () => {
  it('writes a DELIVERED attempt record to DynamoDB', async () => {
    await handler(makeSnsEvent(sesDeliveryMessage), {} as any, () => {});

    const putCalls = ddbMock.commandCalls(PutItemCommand);
    expect(putCalls.length).toBeGreaterThanOrEqual(1);
    const attempt = putCalls.find((c) =>
      JSON.stringify(c.args[0].input.Item).includes('DELIVERED')
    );
    expect(attempt).toBeDefined();
  });

  it('updates notification status to DELIVERED', async () => {
    await handler(makeSnsEvent(sesDeliveryMessage), {} as any, () => {});

    const updateCalls = ddbMock.commandCalls(UpdateItemCommand);
    expect(updateCalls.length).toBeGreaterThanOrEqual(1);
  });

  it('publishes NotificationDelivered domain event to EventBridge', async () => {
    await handler(makeSnsEvent(sesDeliveryMessage), {} as any, () => {});

    const ebCalls = ebMock.commandCalls(PutEventsCommand);
    expect(ebCalls).toHaveLength(1);
    const entry = ebCalls[0].args[0].input.Entries![0];
    expect(entry.DetailType).toBe('NotificationDelivered');
    expect(entry.Source).toBe('vem.notifications.delivery');
  });

  it('resolves notificationId from x-vem-notification-id header', async () => {
    await handler(makeSnsEvent(sesDeliveryMessage), {} as any, () => {});

    // DynamoDB lookup should not be needed — header was present
    const getCalls = ddbMock.commandCalls(GetItemCommand);
    expect(getCalls).toHaveLength(0);
  });
});

// SES Bounce
describe('SES Bounce events', () => {
  it('writes a BOUNCED attempt record', async () => {
    await handler(makeSnsEvent(sesBounceMessage), {} as any, () => {});

    const putCalls = ddbMock.commandCalls(PutItemCommand);
    const attempt = putCalls.find((c) =>
      JSON.stringify(c.args[0].input.Item).includes('BOUNCED')
    );
    expect(attempt).toBeDefined();
  });

  it('adds permanent bounce address to suppression list', async () => {
    await handler(makeSnsEvent(sesBounceMessage), {} as any, () => {});

    const putCalls = ddbMock.commandCalls(PutItemCommand);
    const suppression = putCalls.find((c) =>
      JSON.stringify(c.args[0].input.Item).includes('SUPPRESSION#')
    );
    expect(suppression).toBeDefined();
  });

  it('publishes NotificationBounced domain event', async () => {
    await handler(makeSnsEvent(sesBounceMessage), {} as any, () => {});

    const entry = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0];
    expect(entry.DetailType).toBe('NotificationBounced');
  });

  it('does NOT suppress transient bounce addresses', async () => {
    const transientBounce = {
      ...sesBounceMessage,
      bounce: { ...sesBounceMessage.bounce, bounceType: 'Transient' },
    };

    await handler(makeSnsEvent(transientBounce), {} as any, () => {});

    const putCalls = ddbMock.commandCalls(PutItemCommand);
    const suppression = putCalls.find((c) =>
      JSON.stringify(c.args[0].input.Item).includes('SUPPRESSION#')
    );
    expect(suppression).toBeUndefined();
  });
});

// SES Complaint
describe('SES Complaint events', () => {
  it('writes a COMPLAINED attempt record', async () => {
    await handler(makeSnsEvent(sesComplaintMessage), {} as any, () => {});

    const putCalls = ddbMock.commandCalls(PutItemCommand);
    const attempt = putCalls.find((c) =>
      JSON.stringify(c.args[0].input.Item).includes('COMPLAINED')
    );
    expect(attempt).toBeDefined();
  });

  it('always adds complained address to suppression list', async () => {
    await handler(makeSnsEvent(sesComplaintMessage), {} as any, () => {});

    const putCalls = ddbMock.commandCalls(PutItemCommand);
    const suppression = putCalls.find((c) =>
      JSON.stringify(c.args[0].input.Item).includes('SUPPRESSION#')
    );
    expect(suppression).toBeDefined();
  });

  it('publishes NotificationComplained domain event', async () => {
    await handler(makeSnsEvent(sesComplaintMessage), {} as any, () => {});

    const entry = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0];
    expect(entry.DetailType).toBe('NotificationComplained');
  });
});

// Pinpoint Events
describe('Pinpoint SMS events', () => {
  it('writes DELIVERED attempt for sms.SUCCESS', async () => {
    mockNotificationRef('notif-pp-001');

    await handler(makeSnsEvent(pinpointSmsSuccess), {} as any, () => {});

    const putCalls = ddbMock.commandCalls(PutItemCommand);
    const attempt = putCalls.find((c) =>
      JSON.stringify(c.args[0].input.Item).includes('DELIVERED')
    );
    expect(attempt).toBeDefined();
  });

  it('publishes NotificationDelivered for sms.SUCCESS', async () => {
    mockNotificationRef('notif-pp-001');

    await handler(makeSnsEvent(pinpointSmsSuccess), {} as any, () => {});

    const entry = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0];
    expect(entry.DetailType).toBe('NotificationDelivered');
  });
});

describe('Pinpoint Push events', () => {
  it('writes FAILED attempt for push.FAILURE', async () => {
    mockNotificationRef('notif-pp-002');

    await handler(makeSnsEvent(pinpointPushFailure), {} as any, () => {});

    const putCalls = ddbMock.commandCalls(PutItemCommand);
    const attempt = putCalls.find((c) =>
      JSON.stringify(c.args[0].input.Item).includes('FAILED')
    );
    expect(attempt).toBeDefined();
  });

  it('publishes NotificationFailed for push.FAILURE', async () => {
    mockNotificationRef('notif-pp-002');

    await handler(makeSnsEvent(pinpointPushFailure), {} as any, () => {});

    const entry = ebMock.commandCalls(PutEventsCommand)[0].args[0].input.Entries![0];
    expect(entry.DetailType).toBe('NotificationFailed');
  });
});

// notificationId Resolution
describe('notificationId resolution', () => {
  it('falls back to DynamoDB lookup when no header present', async () => {
    mockNotificationRef('notif-fallback');

    const messageWithoutHeader = {
      ...sesDeliveryMessage,
      mail: { ...sesDeliveryMessage.mail, headers: [] },
    };

    await handler(makeSnsEvent(messageWithoutHeader), {} as any, () => {});

    expect(ddbMock.commandCalls(GetItemCommand)).toHaveLength(1);
  });

  it('skips processing gracefully when notificationId cannot be resolved', async () => {
    ddbMock.on(GetItemCommand).resolves({ Item: undefined });

    const messageWithoutHeader = {
      ...sesDeliveryMessage,
      mail: { ...sesDeliveryMessage.mail, headers: [] },
    };

    await expect(
      handler(makeSnsEvent(messageWithoutHeader), {} as any, () => {})
    ).resolves.not.toThrow();

    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });
});

// Batch Processing
describe('batch processing', () => {
  it('processes multiple SNS records in a single invocation', async () => {
    const event: SNSEvent = {
      Records: [
        { ...makeSnsEvent(sesDeliveryMessage).Records[0] },
        { ...makeSnsEvent(sesBounceMessage).Records[0] },
      ],
    };

    await handler(event, {} as any, () => {});

    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(2);
  });

  it('throws when any record fails, to trigger Lambda retry', async () => {
    ebMock.on(PutEventsCommand).rejectsOnce(new Error('EventBridge error'));

    await expect(
      handler(makeSnsEvent(sesDeliveryMessage), {} as any, () => {})
    ).rejects.toThrow('1 record(s) failed processing');
  });

  it('skips non-JSON messages without throwing', async () => {
    const event: SNSEvent = {
      Records: [
        {
          ...makeSnsEvent({}).Records[0],
          Sns: { ...makeSnsEvent({}).Records[0].Sns, Message: 'not-json' },
        },
      ],
    };

    await expect(handler(event, {} as any, () => {})).resolves.not.toThrow();
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  it('skips unknown message shapes without throwing', async () => {
    await expect(
      handler(makeSnsEvent({ unknownField: true }), {} as any, () => {})
    ).resolves.not.toThrow();
  });
});

// Suppressiom
describe('suppression list', () => {
  it('does not error when address is already suppressed (ConditionalCheckFailedException)', async () => {
    // First PutItemCommand = attempt record (should succeed)
    // Second PutItemCommand = suppression entry (should get ConditionalCheckFailedException)
    ddbMock
      .on(PutItemCommand)
      .resolvesOnce({})  // attempt record succeeds
      .rejectsOnce(
        Object.assign(new Error('Conditional check failed'), {
          name: 'ConditionalCheckFailedException',
        })
      );

    await expect(
      handler(makeSnsEvent(sesBounceMessage), {} as any, () => {})
    ).resolves.not.toThrow();
  });
});