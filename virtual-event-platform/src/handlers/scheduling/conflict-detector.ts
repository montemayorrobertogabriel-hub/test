// src/handlers/scheduling/conflict-detector.ts
// This file handles all scheduling conflict detection logic.
// It checks whether a speaker or track is already booked during a given time slot.
// These functions are called automatically when a session is created or updated.

import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;

// A time slot defines when a session starts and ends
interface TimeSlot {
  startTime: string;
  endTime: string;
  timezone: string;
}

// Represents a scheduling conflict (e.g. speaker or track double-booked)
export interface Conflict {
  type: 'SPEAKER' | 'TRACK';
  conflictingSessionId: string;
  conflictingSessionTitle: string;
  message: string;
}

// Session statuses we need to know about for conflict checking
// Cancelled sessions don't count as conflicts
enum SessionStatus {
  CANCELLED = 'CANCELLED',
}

// Returns true if two time slots overlap with each other.
// Adjacent slots (one ends exactly when the other starts) do NOT count as overlapping.
export function timeSlotsOverlap(slot1: TimeSlot, slot2: TimeSlot): boolean {
  const start1 = new Date(slot1.startTime).getTime();
  const end1 = new Date(slot1.endTime).getTime();
  const start2 = new Date(slot2.startTime).getTime();
  const end2 = new Date(slot2.endTime).getTime();
  return start1 < end2 && start2 < end1;
}

// Checks if a speaker is already booked during the given time slot.
// Returns the conflicting session if found, or null if the speaker is free.
// Pass excludeSessionId when editing an existing session so it doesn't conflict with itself.
export async function checkSpeakerConflict(
  docClient: DynamoDBDocumentClient,
  speakerId: string,
  timeSlot: TimeSlot,
  excludeSessionId?: string
): Promise<Conflict | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `SPEAKER#${speakerId}`,
        ':sk': 'SESSION#',
      },
    })
  );

  for (const item of result.Items || []) {
    // Skip the session we're currently editing
    if (excludeSessionId && item.sessionId === excludeSessionId) continue;
    // Cancelled sessions don't count as conflicts
    if (item.status === SessionStatus.CANCELLED) continue;

    if (timeSlotsOverlap(timeSlot, item.timeSlot)) {
      return {
        type: 'SPEAKER',
        conflictingSessionId: item.sessionId,
        conflictingSessionTitle: item.title,
        message: `Speaker is already assigned to "${item.title}" during this time slot`,
      };
    }
  }
  return null;
}

// Checks if a track already has a session scheduled during the given time slot.
// A track can only have one session running at a time.
// Pass excludeSessionId when editing an existing session so it doesn't conflict with itself.
export async function checkTrackConflict(
  docClient: DynamoDBDocumentClient,
  trackId: string,
  timeSlot: TimeSlot,
  excludeSessionId?: string
): Promise<Conflict | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI2',
      KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `TRACK#${trackId}`,
        ':sk': 'SESSION#',
      },
    })
  );

  for (const item of result.Items || []) {
    if (excludeSessionId && item.sessionId === excludeSessionId) continue;
    if (item.status === SessionStatus.CANCELLED) continue;

    if (timeSlotsOverlap(timeSlot, item.timeSlot)) {
      return {
        type: 'TRACK',
        conflictingSessionId: item.sessionId,
        conflictingSessionTitle: item.title,
        message: `Track already has session "${item.title}" scheduled during this time slot`,
      };
    }
  }
  return null;
}

// Runs all conflict checks for a session — checks every speaker and the track.
// Returns a list of all conflicts found. An empty list means no conflicts and it's safe to save.
export async function validateSessionSlot(
  docClient: DynamoDBDocumentClient,
  speakerIds: string[],
  trackId: string | undefined,
  timeSlot: TimeSlot,
  excludeSessionId?: string
): Promise<Conflict[]> {
  const conflicts: Conflict[] = [];

  for (const speakerId of speakerIds || []) {
    const conflict = await checkSpeakerConflict(docClient, speakerId, timeSlot, excludeSessionId);
    if (conflict) conflicts.push(conflict);
  }

  if (trackId) {
    const conflict = await checkTrackConflict(docClient, trackId, timeSlot, excludeSessionId);
    if (conflict) conflicts.push(conflict);
  }

  return conflicts;
}