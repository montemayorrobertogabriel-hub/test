import { Logger } from '@aws-lambda-powertools/logger';
import { DynamoDBClient, UpdateItemCommand, PutItemCommand, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { SNSEvent, SNSHandler } from 'aws-lambda';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { randomUUID } from 'node:crypto';
import type {
  DeliveryAttempt,
  AttemptStatus,
  NotificationStatus,
  NotificationChannel,
  SesNotificationMessage,
  SesDeliveryMessage,
  SesBounceMessage,
  SesComplaintMessage,
  PinpointDeliveryMessage,
  NotificationDeliveredEvent,
  NotificationBouncedEvent,
  NotificationComplainedEvent,
  NotificationFailedEvent,
  SuppressionReason,
} from '../../shared/utils/types';

const logger = new Logger({ serviceName: 'delivery-tracker' });
const dynamoClient = new DynamoDBClient({});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const DOMAIN_EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;
const ENVIRONMENT = process.env.ENVIRONMENT!;

// Handler
export const handler: SNSHandler = async (event: SNSEvent) => {
  logger.info('Processing delivery tracker event', { recordCount: event.Records.length });

  const results = await Promise.allSettled(
    event.Records.map((record) => processRecord(record.Sns.Message))
  );

  const failures = results.filter((r) => r.status === 'rejected');
  if (failures.length > 0) {
    logger.error('Some delivery records failed to process', { failureCount: failures.length });
    throw new Error(`${failures.length} record(s) failed processing`);
  }
};

// Record Routing
async function processRecord(rawMessage: string): Promise<void> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    logger.warn('Non-JSON SNS message, skipping', { rawMessage: rawMessage.substring(0, 200) });
    return;
  }

  const message = parsed as Record<string, unknown>;

  if ('notificationType' in message) {
    await processSesEvent(message as unknown as SesNotificationMessage);
  } else if ('eventType' in message) {
    await processPinpointEvent(message as unknown as PinpointDeliveryMessage);
  } else {
    logger.warn('Unknown delivery event shape', { keys: Object.keys(message) });
  }
}

// SES Events
async function processSesEvent(message: SesNotificationMessage): Promise<void> {
  const providerMessageId = message.mail.messageId;
  // Pull notificationType through a discriminant-safe helper so TS doesn't
  // narrow to `never` on the default branch of the switch.
  const notificationType = (message as { notificationType: string }).notificationType;

  logger.info('Processing SES event', { notificationType, providerMessageId });

  const notificationId = await resolveNotificationId('SES', providerMessageId, message.mail.headers);
  if (!notificationId) {
    logger.warn('Could not resolve notificationId for SES event', { providerMessageId });
    return;
  }

  switch (notificationType) {
    case 'Delivery':
      await handleSesDelivery(notificationId, providerMessageId, message as SesDeliveryMessage);
      break;
    case 'Bounce':
      await handleSesBounce(notificationId, providerMessageId, message as SesBounceMessage);
      break;
    case 'Complaint':
      await handleSesComplaint(notificationId, providerMessageId, message as SesComplaintMessage);
      break;
    default:
      logger.warn('Unhandled SES notification type', { type: notificationType });
  }
}

async function handleSesDelivery(
  notificationId: string,
  providerMessageId: string,
  message: SesDeliveryMessage
): Promise<void> {
  const deliveredAt = message.delivery.timestamp;

  await upsertDeliveryAttempt({
    notificationId,
    status: 'DELIVERED',
    provider: 'SES',
    providerMessageId,
    attemptedAt: message.mail.timestamp,
    updatedAt: deliveredAt,
  });

  await updateNotificationStatus(notificationId, 'DELIVERED', { deliveredAt });

  await publishDomainEvent<NotificationDeliveredEvent>('NotificationDelivered', {
    notificationId,
    userId: '',        // resolved downstream via notificationId lookup if needed
    channel: 'EMAIL',
    provider: 'SES',
    providerMessageId,
    deliveredAt,
  });
}

async function handleSesBounce(
  notificationId: string,
  providerMessageId: string,
  message: SesBounceMessage
): Promise<void> {
  const { bounce } = message;
  const isPermanent = bounce.bounceType === 'Permanent';

  await upsertDeliveryAttempt({
    notificationId,
    status: 'BOUNCED',
    provider: 'SES',
    providerMessageId,
    errorCode: bounce.bounceSubType,
    errorMessage: bounce.bouncedRecipients.map((r) => r.diagnosticCode).join('; '),
    attemptedAt: message.mail.timestamp,
    updatedAt: bounce.timestamp,
  });

  await updateNotificationStatus(notificationId, 'FAILED', {});

  // Only suppress for permanent bounces to protect sender reputation
  if (isPermanent) {
    for (const recipient of bounce.bouncedRecipients) {
      await addToSuppressionList(recipient.emailAddress, 'BOUNCE', bounce.feedbackId);
    }
  }

  await publishDomainEvent<NotificationBouncedEvent>('NotificationBounced', {
    notificationId,
    userId: '',
    channel: 'EMAIL',
    provider: 'SES',
    bounceType: bounce.bounceType,
    bounceSubType: bounce.bounceSubType,
    recipients: bounce.bouncedRecipients.map((r) => r.emailAddress),
    isPermanent,
  });
}

async function handleSesComplaint(
  notificationId: string,
  providerMessageId: string,
  message: SesComplaintMessage
): Promise<void> {
  const { complaint } = message;

  await upsertDeliveryAttempt({
    notificationId,
    status: 'COMPLAINED',
    provider: 'SES',
    providerMessageId,
    errorCode: complaint.complaintFeedbackType ?? 'COMPLAINT',
    errorMessage: `Complaint feedback: ${complaint.complaintFeedbackType ?? 'unknown'}`,
    attemptedAt: message.mail.timestamp,
    updatedAt: complaint.timestamp,
  });

  // Always suppress complained addresses
  for (const recipient of complaint.complainedRecipients) {
    await addToSuppressionList(recipient.emailAddress, 'COMPLAINT', complaint.feedbackId);
  }

  await publishDomainEvent<NotificationComplainedEvent>('NotificationComplained', {
    notificationId,
    userId: '',
    channel: 'EMAIL',
    feedbackType: complaint.complaintFeedbackType,
    recipients: complaint.complainedRecipients.map((r) => r.emailAddress),
  });
}

// Pinpoint Events
async function processPinpointEvent(message: PinpointDeliveryMessage): Promise<void> {
  const providerMessageId = message.attributes.message_id;
  const { eventType } = message;

  logger.info('Processing Pinpoint event', { eventType, providerMessageId });

  const notificationId = await resolveNotificationId('PINPOINT', providerMessageId);
  if (!notificationId) {
    logger.warn('Could not resolve notificationId for Pinpoint event', { providerMessageId });
    return;
  }

  const channel: NotificationChannel = eventType.startsWith('sms.')
    ? 'SMS'
    : eventType.startsWith('push.')
    ? 'PUSH'
    : 'EMAIL';

  const isSuccess =
    eventType === 'sms.SUCCESS' ||
    eventType === 'push.SUCCESS' ||
    eventType === '_email.delivered';

  const status: AttemptStatus = isSuccess ? 'DELIVERED' : 'FAILED';

  await upsertDeliveryAttempt({
    notificationId,
    status,
    provider: 'PINPOINT',
    providerMessageId,
    errorCode:    isSuccess ? undefined : message.attributes.record_status,
    errorMessage: isSuccess ? undefined : `Pinpoint status: ${message.attributes.record_status}`,
    attemptedAt: new Date().toISOString(),
    updatedAt:   new Date().toISOString(),
  });

  await updateNotificationStatus(notificationId, isSuccess ? 'DELIVERED' : 'FAILED', {
    ...(isSuccess ? { deliveredAt: new Date().toISOString() } : {}),
  });

  const domainEventType = isSuccess ? 'NotificationDelivered' : 'NotificationFailed';
  await publishDomainEvent<NotificationDeliveredEvent | NotificationFailedEvent>(
    domainEventType,
    {
      notificationId,
      userId: '',
      channel,
      provider: 'PINPOINT',
      ...(isSuccess
        ? { providerMessageId, deliveredAt: new Date().toISOString() }
        : { errorCode: message.attributes.record_status }),
    } as NotificationDeliveredEvent | NotificationFailedEvent
  );
}

// DynamoDB Operations
async function resolveNotificationId(
  provider: string,
  providerMessageId: string,
  headers?: Array<{ name: string; value: string }>
): Promise<string | null> {
  // 1. Check for our custom header injected at send time
  if (headers) {
    const header = headers.find((h) => h.name.toLowerCase() === 'x-vem-notification-id');
    if (header?.value) return header.value;
  }

  // 2. Fall back to provider → notification mapping stored at send time
  try {
    const result = await dynamoClient.send(
      new GetItemCommand({
        TableName: TABLE_NAME,
        Key: marshall({
          PK: `PROVIDER_MSG#${provider}#${providerMessageId}`,
          SK: 'NOTIFICATION_REF',
        }),
      })
    );

    if (result.Item) {
      const item = unmarshall(result.Item);
      return item.notificationId as string;
    }
  } catch (error) {
    logger.error('Failed to resolve notificationId', { provider, providerMessageId, error });
  }

  return null;
}

async function upsertDeliveryAttempt(
  params: Omit<DeliveryAttempt, 'attemptId'>
): Promise<void> {
  const attemptId = randomUUID();

  await dynamoClient.send(
    new PutItemCommand({
      TableName: TABLE_NAME,
      Item: marshall({
        PK: `NOTIFICATION#${params.notificationId}`,
        SK: `ATTEMPT#${params.updatedAt}#${attemptId}`,
        GSI1PK: `ATTEMPT#${attemptId}`,
        GSI1SK: 'METADATA',
        attemptId,
        entityType: 'DeliveryAttempt',
        ...params,
      }, { removeUndefinedValues: true }),
    })
  );
}

async function updateNotificationStatus(
  notificationId: string,
  status: NotificationStatus,
  extra: Record<string, string>
): Promise<void> {
  const now = new Date().toISOString();

  const expressionAttributeValues: Record<string, unknown> = {
    ':status':    status,
    ':updatedAt': now,
  };
  const setExpressions = ['#status = :status', 'updatedAt = :updatedAt'];

  for (const [key, value] of Object.entries(extra)) {
    expressionAttributeValues[`:${key}`] = value;
    setExpressions.push(`${key} = :${key}`);
  }

  await dynamoClient.send(
    new UpdateItemCommand({
      TableName: TABLE_NAME,
      Key: marshall({ PK: `NOTIFICATION#${notificationId}`, SK: 'METADATA' }),
      UpdateExpression: `SET ${setExpressions.join(', ')}`,
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: marshall(expressionAttributeValues),
      ConditionExpression: 'attribute_exists(PK)',
    })
  );
}

async function addToSuppressionList(
  address: string,
  reason: SuppressionReason,
  feedbackId: string
): Promise<void> {
  const now = new Date().toISOString();
  logger.info('Adding address to suppression list', { address, reason });

  await dynamoClient.send(
    new PutItemCommand({
      TableName: TABLE_NAME,
      Item: marshall({
        PK: `SUPPRESSION#${address.toLowerCase()}`,
        SK: 'EMAIL',
        address: address.toLowerCase(),
        channel: 'EMAIL',
        reason,
        feedbackId,
        suppressedAt: now,
        entityType: 'SuppressionEntry',
        ttl: Math.floor(Date.now() / 1000) + 3 * 365 * 24 * 60 * 60,
      }, { removeUndefinedValues: true }),
      ConditionExpression: 'attribute_not_exists(PK)',
    })
  ).catch((err) => {
    if (err.name === 'ConditionalCheckFailedException') {
      logger.info('Address already suppressed', { address });
    } else {
      throw err;
    }
  });
}

// EventBridge
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function publishDomainEvent<T extends object>(
  detailType: string,
  detail: T
): Promise<void> {
  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: DOMAIN_EVENT_BUS_NAME,
          Source: 'vem.notifications.delivery',
          DetailType: detailType,
          Detail: JSON.stringify({ ...detail, environment: ENVIRONMENT, timestamp: new Date().toISOString() }),
          Time: new Date(),
        },
      ],
    })
  );
}