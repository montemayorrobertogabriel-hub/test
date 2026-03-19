// src/handlers/notifications/sms-sender.ts
//
// Domain 9: Notifications Context
// Component: SMS Sender (Lambda/Node.js)
// Responsibility: Sends SMS via SNS/Pinpoint, respects NotificationPreferences,
//                 tracks DeliveryAttempts, honors QuietHours, applies ChannelPreferences.
//
// Triggered by: SQS queue subscribed to the notification SNS topic
// Domain aggregates referenced:
//   - Notification          (notificationId, templateId, recipient, channel, priority, status)
//   - NotificationTemplate  (templateId, channel=SMS, variables[], render())
//   - NotificationPreferences (channels: ChannelPreference[], quietHours, timezone)
//   - DeliveryAttempt       (attemptId, status, provider, providerMessageId, errorCode)
//
import { SQSHandler, SQSRecord } from 'aws-lambda';
import {
  SNSClient,
  PublishCommand,
} from '@aws-sdk/client-sns';
import {
  DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from '@aws-sdk/client-cloudwatch';
import { ulid } from 'ulid';

// AWS CLIENTS
const snsClient = new SNSClient({});
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});
const cloudWatchClient = new CloudWatchClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const ENVIRONMENT = process.env.ENVIRONMENT!;
const SMS_ORIGINATION_NUMBER = process.env.SMS_ORIGINATION_NUMBER;

// DOMAIN TYPES  (Domain 9 – Notification Bounded Context)

/** NotificationChannel enum — matches domain model */
type NotificationChannel = 'EMAIL' | 'SMS' | 'PUSH' | 'IN_APP' | 'SLACK' | 'WEBHOOK';

/** NotificationStatus — lifecycle of a Notification aggregate */
type NotificationStatus =
  | 'PENDING'
  | 'SENDING'
  | 'SENT'
  | 'DELIVERED'
  | 'FAILED'
  | 'CANCELLED'
  | 'SCHEDULED';

/** AttemptStatus — per DeliveryAttempt entity */
type AttemptStatus = 'SUCCESS' | 'FAILED' | 'BOUNCED' | 'THROTTLED';

/** Priority — routing & quiet-hour bypass */
type Priority = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

/** TriggerType — how ScheduledNotification was kicked off */
type TriggerType = 'EVENT_BASED' | 'SCHEDULE' | 'TIME_BEFORE_EVENT' | 'TIME_AFTER_ACTION';

/**
 * Notification aggregate — core domain object
 * Corresponds to the «Aggregate» Notification in the domain model diagram.
 */
interface Notification {
  notificationId: string;
  userId: string;
  templateId: string;
  channel: NotificationChannel;
  recipient: Recipient;
  content: NotificationContent;
  priority: Priority;
  scheduledFor?: string;
  status: NotificationStatus;
  attempts: DeliveryAttempt[];
  sentAt?: string;
  deliveredAt?: string;
  readAt?: string;
  createdAt: string;
  updatedAt: string;
}

interface Recipient {
  userId: string;
  phoneNumber?: string;         // E.164 — required for SMS
  email?: string;
  deviceTokens?: string[];
  name?: string;
}

interface NotificationContent {
  subject?: string;
  body: string;
  variables?: Record<string, string>;
  templateVersion?: number;
}

/**
 * DeliveryAttempt entity — tracks each send attempt with provider details.
 * Stored inline on the Notification and also as a separate item for the BounceHandler.
 */
interface DeliveryAttempt {
  attemptId: string;
  status: AttemptStatus;
  provider: string;             // 'AWS_SNS' | 'PINPOINT'
  providerMessageId?: string;
  errorCode?: string;
  errorMessage?: string;
  attemptedAt: string;
}

/**
 * NotificationTemplate aggregate — SMS body with variable substitution.
 * Stored in DynamoDB and fetched to render the final message body.
 */
interface NotificationTemplate {
  templateId: string;
  name: string;
  channel: NotificationChannel;
  subject?: string;
  body: string;                 // Handlebars-style: "Hello {{firstName}}, your order {{orderId}} is confirmed."
  variables: TemplateVariable[];
  status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  version: number;
}

interface TemplateVariable {
  name: string;
  required: boolean;
  defaultValue?: string;
}

/**
 * NotificationPreferences aggregate — per-user channel and category preferences.
 * Used by Preference Checker component and referenced here for quiet-hour enforcement.
 */
interface NotificationPreferences {
  userId: string;
  channels: ChannelPreference[];
  categories: CategoryPreference[];
  quietHours?: QuietHours;
  timezone: string;
}

interface ChannelPreference {
  channel: NotificationChannel;
  enabled: boolean;
}

interface CategoryPreference {
  category: string;             // e.g. 'ORDER_CONFIRMATION', 'MEETING_REQUEST'
  channels: NotificationChannel[];
}

interface QuietHours {
  start: string;                // "22:00" (HH:mm, user's local timezone)
  end: string;                  // "08:00"
}

// TEMPLATE RENDERER

/**
 * render() — corresponds to NotificationTemplate.render(context): RenderedNotification
 * Performs simple {{variable}} substitution, respects defaults, validates required vars.
 */
function renderTemplate(
  template: NotificationTemplate,
  variables: Record<string, string>
): { body: string; valid: boolean; missingVars: string[] } {
  const missingVars: string[] = [];

  // Validate required variables
  for (const v of template.variables) {
    if (v.required && !variables[v.name] && !v.defaultValue) {
      missingVars.push(v.name);
    }
  }

  if (missingVars.length > 0) {
    return { body: '', valid: false, missingVars };
  }

  // Substitute {{variable}} tokens
  let body = template.body;
  for (const v of template.variables) {
    const value = variables[v.name] ?? v.defaultValue ?? '';
    body = body.replace(new RegExp(`{{\\s*${v.name}\\s*}}`, 'g'), value);
  }

  // Enforce 160-char SMS limit (split into segments is handled by SNS, but warn)
  const segments = Math.ceil(body.length / 160);
  if (segments > 3) {
    console.warn(`SMS body is ${body.length} chars (${segments} segments) — consider shortening.`);
  }

  return { body, valid: true, missingVars: [] };
}

// PREFERENCE CHECKER


/**
 * Mirrors the "Preference Checker" component in the C4 diagram.
 * Returns the reason a notification should be suppressed, or null if it should proceed.
 */
async function checkPreferences(
  userId: string,
  channel: NotificationChannel,
  category: string,
  priority: Priority
): Promise<{ suppressed: boolean; reason?: string }> {
  // CRITICAL priority bypasses all preferences
  if (priority === 'CRITICAL') {
    return { suppressed: false };
  }

  const prefs = await getNotificationPreferences(userId);

  if (!prefs) {
    // No preferences stored — allow by default
    return { suppressed: false };
  }

  // 1. Channel-level opt-in check
  const channelPref = prefs.channels.find((c) => c.channel === channel);
  if (channelPref && !channelPref.enabled) {
    return { suppressed: true, reason: `CHANNEL_DISABLED:${channel}` };
  }

  // 2. Category-level check — must include SMS as allowed channel
  const categoryPref = prefs.categories.find((c) => c.category === category);
  if (categoryPref && !categoryPref.channels.includes(channel)) {
    return { suppressed: true, reason: `CATEGORY_CHANNEL_NOT_ALLOWED:${category}` };
  }

  // 3. Quiet Hours check (skip for HIGH priority)
  if (priority !== 'HIGH' && prefs.quietHours) {
    const inQuietHours = isWithinQuietHours(prefs.quietHours, prefs.timezone);
    if (inQuietHours) {
      return { suppressed: true, reason: 'QUIET_HOURS' };
    }
  }

  return { suppressed: false };
}

function isWithinQuietHours(quietHours: QuietHours, timezone: string): boolean {
  try {
    // Get current time in user's timezone
    const now = new Date().toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: timezone,
    });

    const [nowH, nowM] = now.split(':').map(Number);
    const [startH, startM] = quietHours.start.split(':').map(Number);
    const [endH, endM] = quietHours.end.split(':').map(Number);

    const nowMinutes = nowH * 60 + nowM;
    const startMinutes = startH * 60 + startM;
    const endMinutes = endH * 60 + endM;

    // Handle overnight quiet hours (e.g. 22:00 – 08:00)
    if (startMinutes > endMinutes) {
      return nowMinutes >= startMinutes || nowMinutes <= endMinutes;
    }

    return nowMinutes >= startMinutes && nowMinutes <= endMinutes;
  } catch {
    return false; // On error, do not suppress
  }
}

// DYNAMO ACCESSORS

async function getNotification(notificationId: string): Promise<Notification | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `NOTIFICATION#${notificationId}`,
        SK: 'METADATA',
      },
    })
  );
  return (result.Item as Notification) ?? null;
}

async function getNotificationTemplate(templateId: string): Promise<NotificationTemplate | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `TEMPLATE#${templateId}`,
        SK: 'METADATA',
      },
    })
  );
  return (result.Item as NotificationTemplate) ?? null;
}

async function getNotificationPreferences(
  userId: string
): Promise<NotificationPreferences | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: 'NOTIFICATION_PREFS',
      },
    })
  );
  return (result.Item as NotificationPreferences) ?? null;
}

/**
 * Persist Notification status transition.
 * Corresponds to Notification.send() / retry() / cancel() domain methods.
 */
async function updateNotificationStatus(
  notificationId: string,
  newStatus: NotificationStatus,
  attempt: DeliveryAttempt
): Promise<void> {
  const now = new Date().toISOString();

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `NOTIFICATION#${notificationId}`,
        SK: 'METADATA',
      },
      UpdateExpression:
        'SET #status = :status, updatedAt = :now, ' +
        'attempts = list_append(if_not_exists(attempts, :empty), :attempt), ' +
        'sentAt = if_not_exists(sentAt, :sentAt)',
      ExpressionAttributeNames: {
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':status': newStatus,
        ':now': now,
        ':empty': [],
        ':attempt': [attempt],
        ':sentAt':
          newStatus === 'SENT' || newStatus === 'DELIVERED' ? now : null,
      },
    })
  );
}

/**
 * Persist a standalone DeliveryAttempt item.
 * Used by BounceHandler and reporting queries.
 */
async function saveDeliveryAttempt(
  notificationId: string,
  userId: string,
  attempt: DeliveryAttempt
): Promise<void> {
  const ttlDays = 90;
  const ttl = Math.floor(Date.now() / 1000) + 86400 * ttlDays;

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `NOTIFICATION#${notificationId}`,
        SK: `ATTEMPT#${attempt.attemptedAt}#${attempt.attemptId}`,
        GSI1PK: `DELIVERY#${attempt.status}`,
        GSI1SK: attempt.attemptedAt,
        GSI2PK: `USER#${userId}`,
        GSI2SK: `ATTEMPT#${attempt.attemptedAt}`,
        entityType: 'DELIVERY_ATTEMPT',
        notificationId,
        userId,
        channel: 'SMS',
        TTL: ttl,
        ...attempt,
      },
    })
  );
}

// SMS SEND VIA AWS SNS

/**
 * Sends SMS via AWS SNS direct phone number publish.
 * Returns a DeliveryAttempt entity with the outcome.
 */
async function sendViaSns(
  phoneNumber: string,
  body: string,
  notificationId: string,
  priority: Priority
): Promise<DeliveryAttempt> {
  const attemptId = ulid();
  const attemptedAt = new Date().toISOString();

  // SNS SMS type: Transactional ensures delivery over promotional
  const smsType = priority === 'LOW' ? 'Promotional' : 'Transactional';

  try {
    const params: any = {
      PhoneNumber: phoneNumber,
      Message: body,
      MessageAttributes: {
        'AWS.SNS.SMS.SMSType': {
          DataType: 'String',
          StringValue: smsType,
        },
        'AWS.SNS.SMS.SenderID': {
          DataType: 'String',
          StringValue: 'VEM',
        },
      },
    };

    if (SMS_ORIGINATION_NUMBER) {
      params.OriginationNumber = SMS_ORIGINATION_NUMBER;
    }

    const result = await snsClient.send(new PublishCommand(params));

    return {
      attemptId,
      status: 'SUCCESS',
      provider: 'AWS_SNS',
      providerMessageId: result.MessageId,
      attemptedAt,
    };
  } catch (error: any) {
    console.error(`SNS send failed for notification ${notificationId}:`, error);

    // Map SNS error codes to domain AttemptStatus
    const status: AttemptStatus =
      error.name === 'KMSThrottlingException' ||
      error.name === 'ThrottledException'
        ? 'THROTTLED'
        : 'FAILED';

    return {
      attemptId,
      status,
      provider: 'AWS_SNS',
      errorCode: error.Code || error.name || 'UNKNOWN',
      errorMessage: error.message,
      attemptedAt,
    };
  }
}

// METRICS

async function publishMetrics(
  sent: number,
  failed: number,
  suppressed: number,
  throttled: number
): Promise<void> {
  try {
    await cloudWatchClient.send(
      new PutMetricDataCommand({
        Namespace: 'VEM/Notifications/SMS',
        MetricData: [
          {
            MetricName: 'SmsSent',
            Value: sent,
            Unit: 'Count',
            Dimensions: [{ Name: 'Environment', Value: ENVIRONMENT }],
          },
          {
            MetricName: 'SmsFailed',
            Value: failed,
            Unit: 'Count',
            Dimensions: [{ Name: 'Environment', Value: ENVIRONMENT }],
          },
          {
            MetricName: 'SmsSuppressed',
            Value: suppressed,
            Unit: 'Count',
            Dimensions: [{ Name: 'Environment', Value: ENVIRONMENT }],
          },
          {
            MetricName: 'SmsThrottled',
            Value: throttled,
            Unit: 'Count',
            Dimensions: [{ Name: 'Environment', Value: ENVIRONMENT }],
          },
        ],
      })
    );
  } catch (err) {
    console.error('Failed to publish SMS metrics:', err);
  }
}

// SQS MESSAGE PARSING

/**
 * Parse notification from SQS record.
 * Supports two shapes:
 *  1. SNS → SQS envelope (body.Type === 'Notification')
 *  2. Direct EventBridge → SQS (body.detail)
 */
function parseNotificationId(record: SQSRecord): string | null {
  try {
    const body = JSON.parse(record.body);

    // SNS envelope
    if (body.Type === 'Notification' && body.Message) {
      const inner = JSON.parse(body.Message);
      return inner.notificationId ?? inner.payload?.notificationId ?? null;
    }

    // EventBridge envelope
    if (body.detail) {
      return body.detail.notificationId ?? body.detail.payload?.notificationId ?? null;
    }

    // Raw notification id
    return body.notificationId ?? null;
  } catch (err) {
    console.error('Failed to parse SQS record:', err);
    return null;
  }
}

// CORE PROCESSOR

/**
 * processNotification — implements the Notification.send() domain behaviour:
 *
 * 1. Load Notification aggregate from DynamoDB
 * 2. Guard: skip if already SENT/DELIVERED/CANCELLED
 * 3. Load NotificationTemplate, render body with variables
 * 4. Run PreferenceChecker (channel enabled, category allowed, quiet hours)
 * 5. Call SNS to deliver SMS
 * 6. Persist DeliveryAttempt and update Notification status
 */
async function processNotification(notificationId: string): Promise<{
  outcome: 'SENT' | 'FAILED' | 'SUPPRESSED' | 'SKIPPED';
  reason?: string;
}> {
  // ── Step 1: Load Notification aggregate ──
  const notification = await getNotification(notificationId);

  if (!notification) {
    console.warn(`Notification not found: ${notificationId}`);
    return { outcome: 'SKIPPED', reason: 'NOT_FOUND' };
  }

  // ── Step 2: Idempotency guard ──
  if (
    notification.status === 'SENT' ||
    notification.status === 'DELIVERED' ||
    notification.status === 'CANCELLED'
  ) {
    console.log(`Notification ${notificationId} already in terminal state: ${notification.status}`);
    return { outcome: 'SKIPPED', reason: `ALREADY_${notification.status}` };
  }

  if (notification.channel !== 'SMS') {
    console.warn(`Notification ${notificationId} is channel=${notification.channel}, not SMS — skipping`);
    return { outcome: 'SKIPPED', reason: 'WRONG_CHANNEL' };
  }

  const { recipient, priority } = notification;

  if (!recipient.phoneNumber) {
    console.warn(`Notification ${notificationId} has no phoneNumber on recipient`);
    return { outcome: 'FAILED', reason: 'NO_PHONE_NUMBER' };
  }

  // ── Step 3: Load and render template ──
  const template = await getNotificationTemplate(notification.templateId);

  if (!template || template.status !== 'ACTIVE') {
    console.error(`Template ${notification.templateId} not found or not ACTIVE`);
    return { outcome: 'FAILED', reason: 'TEMPLATE_NOT_FOUND' };
  }

  if (template.channel !== 'SMS') {
    console.error(`Template ${notification.templateId} is for channel ${template.channel}, not SMS`);
    return { outcome: 'FAILED', reason: 'TEMPLATE_CHANNEL_MISMATCH' };
  }

  const variables = notification.content.variables ?? {};
  // Inject recipient name if template uses it and caller didn't set it
  if (!variables.firstName && recipient.name) {
    variables.firstName = recipient.name.split(' ')[0];
  }

  const { body, valid, missingVars } = renderTemplate(template, variables);

  if (!valid) {
    console.error(`Template render failed — missing required variables: ${missingVars.join(', ')}`);
    return { outcome: 'FAILED', reason: `MISSING_TEMPLATE_VARS:${missingVars.join(',')}` };
  }

  // ── Step 4: Preference check ──
  // Derive category from template name (e.g. "order_confirmation_sms" → "ORDER_CONFIRMATION")
  const category = template.name.replace(/_sms$/, '').toUpperCase();
  const { suppressed, reason: suppressReason } = await checkPreferences(
    notification.userId,
    'SMS',
    category,
    priority
  );

  if (suppressed) {
    console.log(`Notification ${notificationId} suppressed: ${suppressReason}`);
    await updateNotificationStatus(notificationId, 'CANCELLED', {
      attemptId: ulid(),
      status: 'FAILED',
      provider: 'PREFERENCE_CHECKER',
      errorCode: suppressReason,
      errorMessage: `Suppressed by preference: ${suppressReason}`,
      attemptedAt: new Date().toISOString(),
    });
    return { outcome: 'SUPPRESSED', reason: suppressReason };
  }

  // ── Step 5: Send via SNS ──
  const attempt = await sendViaSns(
    recipient.phoneNumber,
    body,
    notificationId,
    priority
  );

  // ── Step 6: Persist outcome ──
  const newStatus: NotificationStatus =
    attempt.status === 'SUCCESS' ? 'SENT' : 'FAILED';

  await updateNotificationStatus(notificationId, newStatus, attempt);
  await saveDeliveryAttempt(notificationId, notification.userId, attempt);

  if (attempt.status === 'SUCCESS') {
    console.log(
      `SMS sent — notificationId=${notificationId} ` +
      `provider_msg_id=${attempt.providerMessageId} ` +
      `to=${recipient.phoneNumber}`
    );
    return { outcome: 'SENT' };
  }

  console.error(
    `SMS failed — notificationId=${notificationId} ` +
    `error=${attempt.errorCode}: ${attempt.errorMessage}`
  );
  return { outcome: 'FAILED', reason: `${attempt.errorCode}: ${attempt.errorMessage}` };
}

// MAIN HANDLER

export const handler: SQSHandler = async (event) => {
  console.log(`SMS Sender: processing ${event.Records.length} record(s)`);

  const batchItemFailures: { itemIdentifier: string }[] = [];

  let sent = 0;
  let failed = 0;
  let suppressed = 0;
  let throttled = 0;

  for (const record of event.Records) {
    try {
      const notificationId = parseNotificationId(record);

      if (!notificationId) {
        console.warn(`Could not extract notificationId from record ${record.messageId}`);
        // Don't retry unparseable messages — they'll go to DLQ after max receive count
        continue;
      }

      const { outcome, reason } = await processNotification(notificationId);

      switch (outcome) {
        case 'SENT':
          sent++;
          break;
        case 'SUPPRESSED':
          suppressed++;
          break;
        case 'FAILED':
          failed++;
          if (reason?.includes('THROTTLED')) {
            throttled++;
            // Return as batch failure so SQS retries with backoff
            batchItemFailures.push({ itemIdentifier: record.messageId });
          }
          break;
        case 'SKIPPED':
        default:
          break;
      }
    } catch (error) {
      console.error(`Unhandled error on record ${record.messageId}:`, error);
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  await publishMetrics(sent, failed, suppressed, throttled);

  console.log(
    `SMS Sender complete — sent=${sent} failed=${failed} ` +
    `suppressed=${suppressed} throttled=${throttled} ` +
    `retrying=${batchItemFailures.length}`
  );

  if (batchItemFailures.length > 0) {
    return { batchItemFailures };
  }
};