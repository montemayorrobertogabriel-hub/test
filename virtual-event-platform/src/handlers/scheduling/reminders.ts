// src/handlers/scheduling/reminders.ts
// This handler is triggered by an EventBridge schedule (not by HTTP requests).
// It finds all upcoming sessions where registered attendees have not yet received a reminder,
// sends a reminder notification via EventBridge, and marks the registration as reminded.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { publishDomainEvent } from './event-publisher';
import { SessionStatus } from './sessions';

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;

// How many minutes before a session starts to send the reminder
const REMINDER_WINDOW_MINUTES = 60;

// Set up AWS clients — these are created once when the Lambda is cold-started
const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});
const eventBridgeClient = new EventBridgeClient({});

// Finds all sessions starting within the reminder window that have not yet sent reminders.
async function getUpcomingSessions(): Promise<any[]> {
  const now = new Date();
  const windowEnd = new Date(now.getTime() + REMINDER_WINDOW_MINUTES * 60 * 1000);

  // Query sessions with SCHEDULED status using GSI3
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI3',
      KeyConditionExpression: 'GSI3PK = :status',
      ExpressionAttributeValues: {
        ':status': `STATUS#${SessionStatus.SCHEDULED}`,
      },
    })
  );

  const sessions = result.Items || [];

  // Keep only sessions starting within the reminder window
  return sessions.filter((session) => {
    const startTime = new Date(session.timeSlot?.startTime);
    return startTime >= now && startTime <= windowEnd;
  });
}

// Gets all registered attendees for a session who have not yet received a reminder.
async function getPendingRegistrations(sessionId: string): Promise<any[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      FilterExpression: '#status = :registered AND reminderSent = :notSent',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':pk': `SESSION#${sessionId}`,
        ':sk': 'REGISTRATION#',
        ':registered': 'REGISTERED',
        ':notSent': false,
      },
    })
  );

  return result.Items || [];
}

// Marks a registration as having received a reminder so it is not sent again.
async function markReminderSent(sessionId: string, userId: string): Promise<void> {
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `SESSION#${sessionId}`,
        SK: `REGISTRATION#${userId}`,
      },
      UpdateExpression: 'SET reminderSent = :sent, reminderSentAt = :sentAt',
      ExpressionAttributeValues: {
        ':sent': true,
        ':sentAt': new Date().toISOString(),
      },
    })
  );
}

// Main Lambda handler — triggered by EventBridge Scheduler on a recurring schedule.
// Finds upcoming sessions, finds attendees who need reminders, sends them, and marks as sent.
export const handler = async (): Promise<void> => {
  console.log('Reminder scheduler started');

  let sessionsProcessed = 0;
  let remindersSent = 0;

  try {
    const upcomingSessions = await getUpcomingSessions();
    console.log(`Found ${upcomingSessions.length} upcoming session(s) in reminder window`);

    for (const session of upcomingSessions) {
      const { sessionId, eventId, title, timeSlot } = session;

      const pendingRegistrations = await getPendingRegistrations(sessionId);
      console.log(`Session ${sessionId} has ${pendingRegistrations.length} pending reminder(s)`);

      for (const registration of pendingRegistrations) {
        const { userId } = registration;

        // Publish a ReminderSent event — the Notification Service listens for this
        // and handles the actual delivery (email, push notification, etc.)
        await publishDomainEvent(eventBridgeClient, 'SessionReminderSent', {
          sessionId,
          eventId,
          userId,
          sessionTitle: title,
          sessionStartTime: timeSlot?.startTime,
          reminderSentAt: new Date().toISOString(),
        });

        // Mark this registration so the reminder is not sent again
        await markReminderSent(sessionId, userId);
        remindersSent++;
      }

      sessionsProcessed++;
    }

    console.log(`Reminder scheduler complete — ${sessionsProcessed} session(s) processed, ${remindersSent} reminder(s) sent`);

  } catch (error) {
    console.error('Reminder scheduler error:', error);
    throw error;
  }
};