import { Logger } from '@aws-lambda-powertools/logger';
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import type {
  QuietHoursFilterInput,
  QuietHoursFilterOutput,
  NotificationPreferences,
  NotificationPriority,
  NotificationChannel,
  QuietHours,
} from '../../shared/utils/types';

export type { QuietHoursFilterInput, QuietHoursFilterOutput };

const logger = new Logger({ serviceName: 'quiet-hours-filter' });
const dynamoClient = new DynamoDBClient({});
const sqsClient = new SQSClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const NOTIFICATION_QUEUE_URL = process.env.NOTIFICATION_QUEUE_URL!;

// Constants 

/**
 * CRITICAL and HIGH priority notifications always bypass quiet hours.
 * MEDIUM and LOW are subject to quiet-hours deferral.
 */
const QUIET_HOURS_EXEMPT_PRIORITIES: NotificationPriority[] = ['CRITICAL', 'HIGH'];

/**
 * Channels that are never subject to quiet hours.
 * IN_APP is passive (user reads at will); WEBHOOK is machine-to-machine.
 */
const QUIET_HOURS_EXEMPT_CHANNELS: NotificationChannel[] = ['IN_APP', 'WEBHOOK'];

// Handler
export const handler = async (
  event: QuietHoursFilterInput
): Promise<QuietHoursFilterOutput> => {
  logger.info('Evaluating quiet hours for notification', {
    notificationId: event.notificationId,
    userId: event.userId,
    channel: event.channel,
    priority: event.priority,
  });

  if (QUIET_HOURS_EXEMPT_PRIORITIES.includes(event.priority)) {
    return buildResult(event, 'PROCEED', `Priority ${event.priority} bypasses quiet hours`);
  }

  if (QUIET_HOURS_EXEMPT_CHANNELS.includes(event.channel)) {
    return buildResult(event, 'PROCEED', `Channel ${event.channel} is exempt from quiet hours`);
  }

  // Pre-scheduled notifications respect their original schedule
  if (event.scheduledFor) {
    return buildResult(event, 'PROCEED', 'Notification is pre-scheduled — skipping quiet hours check');
  }

  const prefs = await getUserPreferences(event.userId);

  if (!prefs?.quietHours) {
    return buildResult(event, 'PROCEED', 'No quiet hours configured for user');
  }

  const timezone = prefs.timezone ?? 'UTC';
  const { isQuiet, quietEndsAt } = isWithinQuietHours(prefs.quietHours, timezone);

  if (!isQuiet) {
    return buildResult(event, 'PROCEED', 'Current time is outside user quiet hours window');
  }

  const deliverAt = quietEndsAt.toISOString();
  await reQueueDelayedNotification(event, deliverAt);

  logger.info('Notification delayed due to quiet hours', {
    notificationId: event.notificationId,
    userId: event.userId,
    timezone,
    quietHours: prefs.quietHours,
    deliverAt,
  });

  return buildResult(event, 'DELAY', 'Notification deferred until quiet hours end', deliverAt);
};

// Helpers
async function getUserPreferences(userId: string): Promise<NotificationPreferences | null> {
  try {
    const result = await dynamoClient.send(
      new GetItemCommand({
        TableName: TABLE_NAME,
        Key: marshall({ PK: `USER#${userId}`, SK: 'PREFERENCES' }),
      })
    );

    if (!result.Item) {
      logger.warn('No preferences record found for user', { userId });
      return null;
    }

    return unmarshall(result.Item) as NotificationPreferences;
  } catch (error) {
    logger.error('Failed to fetch user preferences', { userId, error });
    return null;
  }
}

/**
 * Check whether the current moment falls within the user's quiet hours window,
 * accounting for their timezone. Handles overnight windows (e.g. 22:00–07:00).
 */
function isWithinQuietHours(
  quietHours: QuietHours,
  timezone: string
): { isQuiet: boolean; quietEndsAt: Date } {
  const now = new Date();

  const localTimeStr = now.toLocaleTimeString('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const [currentHour, currentMinute] = localTimeStr.split(':').map(Number);
  const currentMinutes = currentHour * 60 + currentMinute;

  const [startHour, startMinute] = quietHours.start.split(':').map(Number);
  const [endHour, endMinute]     = quietHours.end.split(':').map(Number);
  const startMinutes = startHour * 60 + startMinute;
  const endMinutes   = endHour * 60 + endMinute;

  let isQuiet: boolean;
  if (startMinutes <= endMinutes) {
    // Same-day window e.g. 09:00–17:00
    isQuiet = currentMinutes >= startMinutes && currentMinutes < endMinutes;
  } else {
    // Overnight window e.g. 22:00–07:00
    isQuiet = currentMinutes >= startMinutes || currentMinutes < endMinutes;
  }

  const quietEndsAt = calculateQuietHoursEnd(now, quietHours.end, timezone);
  return { isQuiet, quietEndsAt };
}

function calculateQuietHoursEnd(from: Date, endTime: string, timezone: string): Date {
  const [endHour, endMinute] = endTime.split(':').map(Number);
  const localDateStr = from.toLocaleDateString('en-CA', { timeZone: timezone }); // YYYY-MM-DD
  const candidateStr = `${localDateStr}T${String(endHour).padStart(2, '0')}:${String(endMinute).padStart(2, '0')}:00`;
  const candidate = new Date(candidateStr);
  if (candidate <= from) candidate.setDate(candidate.getDate() + 1);
  return candidate;
}

async function reQueueDelayedNotification(
  event: QuietHoursFilterInput,
  deliverAt: string
): Promise<void> {
  const delaySeconds = Math.floor((new Date(deliverAt).getTime() - Date.now()) / 1000);
  // SQS max delay is 900s; for longer waits we persist deliverAt in the payload
  // so the NotificationScheduler Lambda can handle the final dispatch.
  const sqsDelaySeconds = Math.min(delaySeconds, 900);

  await sqsClient.send(
    new SendMessageCommand({
      QueueUrl: NOTIFICATION_QUEUE_URL,
      MessageBody: JSON.stringify({
        ...event.originalPayload,
        notificationId: event.notificationId,
        userId: event.userId,
        scheduledFor: deliverAt,
        _quietHoursDelay: true,
      }),
      DelaySeconds: sqsDelaySeconds,
      MessageAttributes: {
        notificationId: { DataType: 'String', StringValue: event.notificationId },
        deliverAt:      { DataType: 'String', StringValue: deliverAt },
      },
    })
  );
}

function buildResult(
  event: QuietHoursFilterInput,
  action: QuietHoursFilterOutput['action'],
  reason: string,
  deliverAt?: string
): QuietHoursFilterOutput {
  return {
    notificationId: event.notificationId,
    userId: event.userId,
    action,
    reason,
    ...(deliverAt ? { deliverAt } : {}),
  };
}