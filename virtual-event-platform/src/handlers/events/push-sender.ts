// src/handlers/notifications/push-sender.ts
//
// Domain 9: Notifications Context
// Component: Push Sender (Lambda/Node.js)
// Responsibility: Delivers push notifications to iOS (APNS) and Android (FCM)
//                 via SNS Platform Endpoints. Manages endpoint lifecycle,
//                 respects NotificationPreferences, tracks DeliveryAttempts,
//                 honors QuietHours.
//
// Triggered by: SQS queue subscribed to the notification SNS topic
// Domain aggregates referenced:
//   - Notification             (notificationId, templateId, recipient, channel, priority, status)
//   - NotificationTemplate     (templateId, channel=PUSH, variables[], render())
//   - NotificationPreferences  (channels: ChannelPreference[], quietHours, timezone)
//   - DeliveryAttempt          (attemptId, status, provider, providerMessageId, errorCode)
//
import { SQSHandler, SQSRecord } from 'aws-lambda';
import {
  SNSClient,
  PublishCommand,
  CreatePlatformEndpointCommand,
  GetEndpointAttributesCommand,
  SetEndpointAttributesCommand,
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
const APNS_PLATFORM_ARN = process.env.APNS_PLATFORM_ARN!;
const APNS_SANDBOX_ARN = process.env.APNS_SANDBOX_PLATFORM_ARN!;
const FCM_PLATFORM_ARN = process.env.FCM_PLATFORM_ARN!;

// DOMAIN TYPES  (Domain 9 – Notification Bounded Context)

type NotificationChannel = 'EMAIL' | 'SMS' | 'PUSH' | 'IN_APP' | 'SLACK' | 'WEBHOOK';
type NotificationStatus = 'PENDING' | 'SENDING' | 'SENT' | 'DELIVERED' | 'FAILED' | 'CANCELLED' | 'SCHEDULED';
type AttemptStatus = 'SUCCESS' | 'FAILED' | 'BOUNCED' | 'THROTTLED';
type Priority = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

/** Device platform for SNS routing */
type DevicePlatform = 'IOS' | 'IOS_SANDBOX' | 'ANDROID';

/**
 * Notification aggregate — core domain object.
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
  phoneNumber?: string;
  email?: string;
  /**
   * deviceTokens are the raw OS push tokens.
   * The Push Sender resolves these to SNS Endpoint ARNs via the device registry.
   */
  deviceTokens?: string[];
  name?: string;
}

interface NotificationContent {
  subject?: string;             // Used as push notification title
  body: string;
  variables?: Record<string, string>;
  templateVersion?: number;
}

/**
 * DeliveryAttempt entity — one entry per send attempt per device.
 */
interface DeliveryAttempt {
  attemptId: string;
  status: AttemptStatus;
  provider: string;
  providerMessageId?: string;
  errorCode?: string;
  errorMessage?: string;
  attemptedAt: string;
}

/**
 * NotificationTemplate aggregate.
 * For PUSH channel the body is a JSON template with {{variables}},
 * and subject maps to the notification title.
 */
interface NotificationTemplate {
  templateId: string;
  name: string;
  channel: NotificationChannel;
  subject?: string;             // Push title template  e.g. "Order {{orderId}} confirmed"
  body: string;                 // Push body template   e.g. "Your {{ticketCount}} ticket(s) are ready."
  variables: TemplateVariable[];
  status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  version: number;
  /**
   * pushConfig — optional channel-specific push settings stored on the template.
   * These are not in the base domain model but are a common extension.
   */
  pushConfig?: PushTemplateConfig;
}

interface TemplateVariable {
  name: string;
  required: boolean;
  defaultValue?: string;
}

interface PushTemplateConfig {
  sound?: string;               // 'default' | custom sound name
  badge?: number;
  category?: string;            // iOS action category
  deepLinkPattern?: string;     // e.g. "vem://orders/{{orderId}}"
  collapseKey?: string;         // Android: replaces older notifications with same key
  ttlSeconds?: number;
  imageUrl?: string;
}

/**
 * DeviceRegistration — not a domain aggregate but a required supporting entity.
 * Stored in DynamoDB per user/device and holds the SNS Endpoint ARN.
 */
interface DeviceRegistration {
  registrationId: string;
  userId: string;
  deviceToken: string;
  platform: DevicePlatform;
  snsEndpointArn: string;
  appVersion?: string;
  isActive: boolean;
  registeredAt: string;
  lastSeenAt?: string;
}

/**
 * NotificationPreferences aggregate.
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
  category: string;
  channels: NotificationChannel[];
}

interface QuietHours {
  start: string;                // "22:00"
  end: string;                  // "08:00"
}

// TEMPLATE RENDERER

interface RenderedPush {
  title: string;
  body: string;
  deepLink?: string;
  pushConfig?: PushTemplateConfig;
  valid: boolean;
  missingVars: string[];
}

/**
 * renderPushTemplate() — Corresponds to NotificationTemplate.render(context).
 * Renders both the title (subject) and body with {{variable}} substitution.
 */
function renderPushTemplate(
  template: NotificationTemplate,
  variables: Record<string, string>
): RenderedPush {
  const missingVars: string[] = [];

  for (const v of template.variables) {
    if (v.required && !variables[v.name] && !v.defaultValue) {
      missingVars.push(v.name);
    }
  }

  if (missingVars.length > 0) {
    return { title: '', body: '', valid: false, missingVars };
  }

  function substitute(text: string): string {
    let result = text;
    for (const v of template.variables) {
      const value = variables[v.name] ?? v.defaultValue ?? '';
      result = result.replace(new RegExp(`{{\\s*${v.name}\\s*}}`, 'g'), value);
    }
    return result;
  }

  const title = substitute(template.subject ?? 'VEM Notification');
  const body = substitute(template.body);

  // Build deep link from pattern if provided
  const deepLink = template.pushConfig?.deepLinkPattern
    ? substitute(template.pushConfig.deepLinkPattern)
    : undefined;

  return {
    title,
    body,
    deepLink,
    pushConfig: template.pushConfig,
    valid: true,
    missingVars: [],
  };
}

// APNS / FCM PAYLOAD BUILDERS

/**
 * buildApnsPayload() — constructs the APNS JSON payload for iOS.
 * The payload is nested under the `aps` key per Apple's spec.
 */
function buildApnsPayload(
  rendered: RenderedPush,
  data: Record<string, string>
): string {
  const payload: Record<string, any> = {
    aps: {
      alert: {
        title: rendered.title,
        body: rendered.body,
      },
      sound: rendered.pushConfig?.sound ?? 'default',
      ...(rendered.pushConfig?.badge !== undefined && {
        badge: rendered.pushConfig.badge,
      }),
      ...(rendered.pushConfig?.category && {
        category: rendered.pushConfig.category,
      }),
      // mutable-content=1 enables Notification Service Extension (rich media)
      ...(rendered.pushConfig?.imageUrl && { 'mutable-content': 1 }),
    },
    ...data,
    ...(rendered.deepLink && { deepLink: rendered.deepLink }),
  };

  return JSON.stringify(payload);
}

/**
 * buildFcmPayload() — constructs the FCM JSON payload for Android.
 * Uses both `notification` (system tray) and `data` (background wakeup) keys.
 */
function buildFcmPayload(
  rendered: RenderedPush,
  data: Record<string, string>
): string {
  const payload: Record<string, any> = {
    notification: {
      title: rendered.title,
      body: rendered.body,
      ...(rendered.pushConfig?.imageUrl && { image: rendered.pushConfig.imageUrl }),
    },
    data: {
      ...data,
      notificationTitle: rendered.title,
      notificationBody: rendered.body,
      ...(rendered.deepLink && { deepLink: rendered.deepLink }),
    },
    android: {
      priority: 'high',
      ...(rendered.pushConfig?.ttlSeconds && {
        ttl: `${rendered.pushConfig.ttlSeconds}s`,
      }),
      ...(rendered.pushConfig?.collapseKey && {
        collapse_key: rendered.pushConfig.collapseKey,
      }),
      notification: {
        channel_id: 'vem_default',
        color: '#1A73E8',
      },
    },
  };

  return JSON.stringify(payload);
}

/**
 * buildSnsMessageStructure() — builds the platform-routing message for SNS.
 * SNS uses MessageStructure='json' to route different payloads per platform.
 */
function buildSnsMessageStructure(
  rendered: RenderedPush,
  customData: Record<string, string>
): { Message: string; MessageStructure: 'json' } {
  const apns = buildApnsPayload(rendered, customData);
  const fcm = buildFcmPayload(rendered, customData);

  const messageMap = {
    default: rendered.body,          // Fallback for unknown platforms
    APNS: apns,
    APNS_SANDBOX: apns,
    GCM: fcm,                         // SNS still uses 'GCM' for FCM
  };

  return {
    Message: JSON.stringify(messageMap),
    MessageStructure: 'json',
  };
}

// PREFERENCE CHECKER

async function checkPreferences(
  userId: string,
  category: string,
  priority: Priority
): Promise<{ suppressed: boolean; reason?: string }> {
  if (priority === 'CRITICAL') return { suppressed: false };

  const prefs = await getNotificationPreferences(userId);
  if (!prefs) return { suppressed: false };

  // Channel-level check
  const channelPref = prefs.channels.find((c) => c.channel === 'PUSH');
  if (channelPref && !channelPref.enabled) {
    return { suppressed: true, reason: 'CHANNEL_DISABLED:PUSH' };
  }

  // Category-level check
  const categoryPref = prefs.categories.find((c) => c.category === category);
  if (categoryPref && !categoryPref.channels.includes('PUSH')) {
    return { suppressed: true, reason: `CATEGORY_CHANNEL_NOT_ALLOWED:${category}` };
  }

  // Quiet hours (skip for HIGH)
  if (priority !== 'HIGH' && prefs.quietHours) {
    if (isWithinQuietHours(prefs.quietHours, prefs.timezone)) {
      return { suppressed: true, reason: 'QUIET_HOURS' };
    }
  }

  return { suppressed: false };
}

function isWithinQuietHours(quietHours: QuietHours, timezone: string): boolean {
  try {
    const now = new Date().toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: timezone,
    });
    const [nowH, nowM] = now.split(':').map(Number);
    const [startH, startM] = quietHours.start.split(':').map(Number);
    const [endH, endM] = quietHours.end.split(':').map(Number);
    const nowMins = nowH * 60 + nowM;
    const startMins = startH * 60 + startM;
    const endMins = endH * 60 + endM;
    return startMins > endMins
      ? nowMins >= startMins || nowMins <= endMins
      : nowMins >= startMins && nowMins <= endMins;
  } catch {
    return false;
  }
}

// DEVICE REGISTRY & SNS ENDPOINT MANAGEMENT

async function getDeviceRegistrations(userId: string): Promise<DeviceRegistration[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `USER#${userId}`,
        ':sk': 'DEVICE#',
      },
    })
  );
  const all = (result.Items ?? []) as DeviceRegistration[];
  return all.filter((d) => d.isActive !== false);
}

function getPlatformArn(platform: DevicePlatform): string | undefined {
  switch (platform) {
    case 'IOS':         return APNS_PLATFORM_ARN;
    case 'IOS_SANDBOX': return APNS_SANDBOX_ARN;
    case 'ANDROID':     return FCM_PLATFORM_ARN;
    default:            return undefined;
  }
}

/**
 * ensureEndpointActive() — validates an SNS endpoint and re-enables / recreates it
 * when the device token has changed or the endpoint was disabled (e.g. app reinstall).
 * This is the endpoint lifecycle management responsibility of the Push Sender component.
 */
async function ensureEndpointActive(
  registration: DeviceRegistration
): Promise<{ valid: boolean; endpointArn: string }> {
  try {
    const attrs = await snsClient.send(
      new GetEndpointAttributesCommand({ EndpointArn: registration.snsEndpointArn })
    );

    const isEnabled = attrs.Attributes?.Enabled === 'true';
    const currentToken = attrs.Attributes?.Token;

    if (!isEnabled || currentToken !== registration.deviceToken) {
      await snsClient.send(
        new SetEndpointAttributesCommand({
          EndpointArn: registration.snsEndpointArn,
          Attributes: {
            Enabled: 'true',
            Token: registration.deviceToken,
          },
        })
      );
    }

    return { valid: true, endpointArn: registration.snsEndpointArn };
  } catch (error: any) {
    if (error.name === 'NotFoundException') {
      return await recreateEndpoint(registration);
    }
    console.error('Endpoint validation error:', error);
    return { valid: false, endpointArn: '' };
  }
}

async function recreateEndpoint(
  registration: DeviceRegistration
): Promise<{ valid: boolean; endpointArn: string }> {
  const platformArn = getPlatformArn(registration.platform);
  if (!platformArn) return { valid: false, endpointArn: '' };

  try {
    const result = await snsClient.send(
      new CreatePlatformEndpointCommand({
        PlatformApplicationArn: platformArn,
        Token: registration.deviceToken,
        CustomUserData: registration.userId,
      })
    );

    const newArn = result.EndpointArn!;

    // Persist new ARN back to device registration
    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `USER#${registration.userId}`,
          SK: `DEVICE#${registration.registrationId}`,
        },
        UpdateExpression: 'SET snsEndpointArn = :arn',
        ExpressionAttributeValues: { ':arn': newArn },
      })
    );

    return { valid: true, endpointArn: newArn };
  } catch (err) {
    console.error('Failed to recreate SNS endpoint:', err);
    return { valid: false, endpointArn: '' };
  }
}

/**
 * deactivateDevice() — marks a device registration as inactive when SNS reports
 * the token is permanently invalid (EndpointDisabledException / invalid token).
 * This feeds into the BounceHandler pattern from the component diagram.
 */
async function deactivateDevice(registration: DeviceRegistration): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${registration.userId}`,
        SK: `DEVICE#${registration.registrationId}`,
      },
      UpdateExpression: 'SET isActive = :false, deactivatedAt = :now',
      ExpressionAttributeValues: {
        ':false': false,
        ':now': new Date().toISOString(),
      },
    })
  ).catch((err: unknown) => console.error('Failed to deactivate device:', err));

  // Also disable in SNS to stop billing
  await snsClient.send(
    new SetEndpointAttributesCommand({
      EndpointArn: registration.snsEndpointArn,
      Attributes: { Enabled: 'false' },
    })
  ).catch((err: unknown) => console.warn('Could not disable SNS endpoint:', err));
}

// DYNAMO ACCESSORS

async function getNotification(notificationId: string): Promise<Notification | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: `NOTIFICATION#${notificationId}`, SK: 'METADATA' },
    })
  );
  return (result.Item as Notification) ?? null;
}

async function getNotificationTemplate(
  templateId: string
): Promise<NotificationTemplate | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: { PK: `TEMPLATE#${templateId}`, SK: 'METADATA' },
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
      Key: { PK: `USER#${userId}`, SK: 'NOTIFICATION_PREFS' },
    })
  );
  return (result.Item as NotificationPreferences) ?? null;
}

async function updateNotificationStatus(
  notificationId: string,
  newStatus: NotificationStatus,
  attempt: DeliveryAttempt
): Promise<void> {
  const now = new Date().toISOString();
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { PK: `NOTIFICATION#${notificationId}`, SK: 'METADATA' },
      UpdateExpression:
        'SET #status = :status, updatedAt = :now, ' +
        'attempts = list_append(if_not_exists(attempts, :empty), :attempt), ' +
        'sentAt = if_not_exists(sentAt, :sentAt)',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':status': newStatus,
        ':now': now,
        ':empty': [],
        ':attempt': [attempt],
        ':sentAt': newStatus === 'SENT' ? now : null,
      },
    })
  );
}

async function saveDeliveryAttempt(
  notificationId: string,
  userId: string,
  platform: DevicePlatform,
  attempt: DeliveryAttempt
): Promise<void> {
  const ttl = Math.floor(Date.now() / 1000) + 86400 * 90;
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
        channel: 'PUSH',
        platform,
        TTL: ttl,
        ...attempt,
      },
    })
  ).catch((err) => console.error('Failed to persist delivery attempt:', err));
}

async function updateDeviceLastSeen(
  userId: string,
  registrationId: string
): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: `DEVICE#${registrationId}`,
      },
      UpdateExpression: 'SET lastSeenAt = :now',
      ExpressionAttributeValues: { ':now': new Date().toISOString() },
    })
  ).catch(() => {/* non-critical */});
}

// PUSH SEND VIA SNS

/**
 * sendToDevice() — resolves the SNS endpoint for a device, builds platform
 * payloads, publishes via SNS, and handles endpoint lifecycle errors.
 * Returns a DeliveryAttempt entity.
 */
async function sendToDevice(
  registration: DeviceRegistration,
  rendered: RenderedPush,
  customData: Record<string, string>,
  notificationId: string
): Promise<DeliveryAttempt> {
  const attemptId = ulid();
  const attemptedAt = new Date().toISOString();

  // Validate / refresh endpoint
  const { valid, endpointArn } = await ensureEndpointActive(registration);

  if (!valid) {
    await deactivateDevice(registration);
    return {
      attemptId,
      status: 'FAILED',
      provider: 'AWS_SNS',
      errorCode: 'ENDPOINT_INVALID',
      errorMessage: 'SNS endpoint could not be validated or recreated',
      attemptedAt,
    };
  }

  const { Message, MessageStructure } = buildSnsMessageStructure(rendered, customData);

  try {
    const result = await snsClient.send(
      new PublishCommand({
        TargetArn: endpointArn,
        Message,
        MessageStructure,
        Subject: rendered.title,
      })
    );

    await updateDeviceLastSeen(registration.userId, registration.registrationId);

    return {
      attemptId,
      status: 'SUCCESS',
      provider: 'AWS_SNS',
      providerMessageId: result.MessageId,
      attemptedAt,
    };
  } catch (error: any) {
    console.error(
      `Push send failed — device=${registration.registrationId} ` +
      `notification=${notificationId}:`,
      error
    );

    // Endpoint disabled = token revoked (uninstall / permissions revoked)
    if (
      error.name === 'EndpointDisabledException' ||
      (error.name === 'InvalidParameterException' && error.message?.includes('disabled'))
    ) {
      await deactivateDevice(registration);
      return {
        attemptId,
        status: 'BOUNCED',              // 'BOUNCED' in domain model = permanent delivery failure
        provider: 'AWS_SNS',
        errorCode: 'ENDPOINT_DISABLED',
        errorMessage: error.message,
        attemptedAt,
      };
    }

    const status: AttemptStatus =
      error.name === 'ThrottledException' ? 'THROTTLED' : 'FAILED';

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
  bounced: number,
  suppressed: number,
  throttled: number
): Promise<void> {
  try {
    await cloudWatchClient.send(
      new PutMetricDataCommand({
        Namespace: 'VEM/Notifications/Push',
        MetricData: [
          { MetricName: 'PushSent',       Value: sent,       Unit: 'Count', Dimensions: [{ Name: 'Environment', Value: ENVIRONMENT }] },
          { MetricName: 'PushFailed',     Value: failed,     Unit: 'Count', Dimensions: [{ Name: 'Environment', Value: ENVIRONMENT }] },
          { MetricName: 'PushBounced',    Value: bounced,    Unit: 'Count', Dimensions: [{ Name: 'Environment', Value: ENVIRONMENT }] },
          { MetricName: 'PushSuppressed', Value: suppressed, Unit: 'Count', Dimensions: [{ Name: 'Environment', Value: ENVIRONMENT }] },
          { MetricName: 'PushThrottled',  Value: throttled,  Unit: 'Count', Dimensions: [{ Name: 'Environment', Value: ENVIRONMENT }] },
        ],
      })
    );
  } catch (err) {
    console.error('Failed to publish push metrics:', err);
  }
}

// SQS PARSING

function parseNotificationId(record: SQSRecord): string | null {
  try {
    const body = JSON.parse(record.body);
    if (body.Type === 'Notification' && body.Message) {
      const inner = JSON.parse(body.Message);
      return inner.notificationId ?? inner.payload?.notificationId ?? null;
    }
    if (body.detail) {
      return body.detail.notificationId ?? body.detail.payload?.notificationId ?? null;
    }
    return body.notificationId ?? null;
  } catch (err) {
    console.error('Failed to parse SQS record:', err);
    return null;
  }
}

// CORE PROCESSOR

/**
 * processNotification() — implements Notification.send() for the PUSH channel:
 *
 * 1. Load Notification aggregate
 * 2. Idempotency guard
 * 3. Load and render NotificationTemplate
 * 4. Run Preference Checker (channel, category, quiet hours)
 * 5. Load all active DeviceRegistrations for the recipient
 * 6. Send to every device via SNS, collect DeliveryAttempts
 * 7. Persist attempts and update Notification status
 */
async function processNotification(notificationId: string): Promise<{
  outcome: 'SENT' | 'FAILED' | 'SUPPRESSED' | 'SKIPPED';
  devicesSent: number;
  reason?: string;
}> {
  // ── Step 1: Load aggregate ──
  const notification = await getNotification(notificationId);

  if (!notification) {
    console.warn(`Notification not found: ${notificationId}`);
    return { outcome: 'SKIPPED', devicesSent: 0, reason: 'NOT_FOUND' };
  }

  // ── Step 2: Idempotency guard ──
  if (['SENT', 'DELIVERED', 'CANCELLED'].includes(notification.status)) {
    console.log(`Notification ${notificationId} already in terminal state: ${notification.status}`);
    return { outcome: 'SKIPPED', devicesSent: 0, reason: `ALREADY_${notification.status}` };
  }

  if (notification.channel !== 'PUSH') {
    console.warn(`Notification ${notificationId} channel=${notification.channel}, not PUSH — skipping`);
    return { outcome: 'SKIPPED', devicesSent: 0, reason: 'WRONG_CHANNEL' };
  }

  // ── Step 3: Load & render template ──
  const template = await getNotificationTemplate(notification.templateId);

  if (!template || template.status !== 'ACTIVE') {
    console.error(`Template ${notification.templateId} not found or not ACTIVE`);
    return { outcome: 'FAILED', devicesSent: 0, reason: 'TEMPLATE_NOT_FOUND' };
  }

  if (template.channel !== 'PUSH') {
    console.error(`Template channel mismatch: expected PUSH, got ${template.channel}`);
    return { outcome: 'FAILED', devicesSent: 0, reason: 'TEMPLATE_CHANNEL_MISMATCH' };
  }

  const variables = { ...notification.content.variables };
  if (!variables.firstName && notification.recipient.name) {
    variables.firstName = notification.recipient.name.split(' ')[0];
  }

  const rendered = renderPushTemplate(template, variables);

  if (!rendered.valid) {
    console.error(`Template render failed — missing: ${rendered.missingVars.join(', ')}`);
    return {
      outcome: 'FAILED',
      devicesSent: 0,
      reason: `MISSING_TEMPLATE_VARS:${rendered.missingVars.join(',')}`,
    };
  }

  // ── Step 4: Preference check ──
  const category = template.name.replace(/_push$/, '').toUpperCase();
  const { suppressed, reason: suppressReason } = await checkPreferences(
    notification.userId,
    category,
    notification.priority
  );

  if (suppressed) {
    console.log(`Notification ${notificationId} suppressed: ${suppressReason}`);
    await updateNotificationStatus(notificationId, 'CANCELLED', {
      attemptId: ulid(),
      status: 'FAILED',
      provider: 'PREFERENCE_CHECKER',
      errorCode: suppressReason,
      errorMessage: `Suppressed: ${suppressReason}`,
      attemptedAt: new Date().toISOString(),
    });
    return { outcome: 'SUPPRESSED', devicesSent: 0, reason: suppressReason };
  }

  // ── Step 5: Load device registrations ──
  const devices = await getDeviceRegistrations(notification.userId);

  if (devices.length === 0) {
    console.log(`No active devices for user ${notification.userId}`);
    return { outcome: 'SKIPPED', devicesSent: 0, reason: 'NO_DEVICES' };
  }

  // ── Step 6: Send to every device ──
  const customData: Record<string, string> = {
    notificationId,
    screen: variables.screen ?? 'Home',
    ...Object.fromEntries(
      Object.entries(variables).filter(([, v]) => typeof v === 'string')
    ),
  };

  let devicesSent = 0;
  let anySuccess = false;
  const allAttempts: DeliveryAttempt[] = [];

  for (const device of devices) {
    const attempt = await sendToDevice(device, rendered, customData, notificationId);
    allAttempts.push(attempt);

    await saveDeliveryAttempt(notificationId, notification.userId, device.platform, attempt);

    if (attempt.status === 'SUCCESS') {
      devicesSent++;
      anySuccess = true;
      console.log(
        `Push sent — notificationId=${notificationId} ` +
        `device=${device.registrationId} platform=${device.platform} ` +
        `provider_msg_id=${attempt.providerMessageId}`
      );
    } else {
      console.warn(
        `Push failed — notificationId=${notificationId} ` +
        `device=${device.registrationId} status=${attempt.status} ` +
        `error=${attempt.errorCode}`
      );
    }
  }

  // ── Step 7: Update Notification status ──
  // "SENT" if at least one device received it; "FAILED" only if all failed.
  const finalStatus: NotificationStatus = anySuccess ? 'SENT' : 'FAILED';

  // Use the first successful attempt (or last failed) as the representative attempt
  const representativeAttempt =
    allAttempts.find((a) => a.status === 'SUCCESS') ?? allAttempts[allAttempts.length - 1];

  await updateNotificationStatus(notificationId, finalStatus, representativeAttempt);

  return {
    outcome: anySuccess ? 'SENT' : 'FAILED',
    devicesSent,
    reason: anySuccess ? undefined : 'ALL_DEVICES_FAILED',
  };
}

// MAIN HANDLER

export const handler: SQSHandler = async (event) => {
  console.log(`Push Sender: processing ${event.Records.length} record(s)`);

  const batchItemFailures: { itemIdentifier: string }[] = [];

  let totalSent = 0;
  let totalFailed = 0;
  const totalBounced = 0;
  let totalSuppressed = 0;
  let totalThrottled = 0;

  for (const record of event.Records) {
    try {
      const notificationId = parseNotificationId(record);

      if (!notificationId) {
        console.warn(`Could not extract notificationId from record ${record.messageId}`);
        continue;
      }

      const { outcome, devicesSent, reason } = await processNotification(notificationId);

      switch (outcome) {
        case 'SENT':
          totalSent += devicesSent;
          break;
        case 'SUPPRESSED':
          totalSuppressed++;
          break;
        case 'FAILED':
          if (reason === 'ALL_DEVICES_FAILED') {
            totalFailed++;
          }
          if (reason?.includes('THROTTLED')) {
            totalThrottled++;
            batchItemFailures.push({ itemIdentifier: record.messageId });
          }
          break;
        case 'SKIPPED':
        default:
          break;
      }

      // Count bounced devices from individual attempts (devices deactivated during this run)
      // This is approximate — exact count tracked per-attempt in DynamoDB
    } catch (error) {
      console.error(`Unhandled error on record ${record.messageId}:`, error);
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  await publishMetrics(totalSent, totalFailed, totalBounced, totalSuppressed, totalThrottled);

  console.log(
    `Push Sender complete — sent=${totalSent} failed=${totalFailed} ` +
    `bounced=${totalBounced} suppressed=${totalSuppressed} ` +
    `throttled=${totalThrottled} retrying=${batchItemFailures.length}`
  );

  if (batchItemFailures.length > 0) {
    return { batchItemFailures };
  }
};