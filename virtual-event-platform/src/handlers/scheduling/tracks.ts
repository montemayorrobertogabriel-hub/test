// src/handlers/scheduling/tracks.ts
// This file handles all track-related operations for the scheduling domain.
// A track is a named category that groups related sessions together (e.g. "Main Stage", "Workshop Room").

import { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { ulid } from 'ulid';
import { z } from 'zod';
import { publishDomainEvent } from './event-publisher';

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;

// A track is a named category that groups related sessions together
export interface Track {
  trackId: string;
  eventId: string;
  name: string;
  description?: string;
  color: string;
  icon?: string;
  sessions: string[];
  createdAt: string;
  updatedAt: string;
}

// Validation schema — makes sure the request body has the right shape before saving
export const CreateTrackSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(500).optional(),
  color: z.string().regex(/^#[0-9A-Fa-f]{6}$/),
  icon: z.string().optional(),
});

export const UpdateTrackSchema = CreateTrackSchema.partial();

// Creates a new track for an event
export async function createTrack(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  eventId: string,
  input: z.infer<typeof CreateTrackSchema>
): Promise<Track> {
  const now = new Date().toISOString();
  const trackId = ulid();

  const track: Track = {
    trackId,
    eventId,
    name: input.name,
    description: input.description,
    color: input.color,
    icon: input.icon,
    sessions: [],
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `EVENT#${eventId}`,
        SK: `TRACK#${trackId}`,
        GSI1PK: `TRACK#${trackId}`,
        GSI1SK: 'METADATA',
        entityType: 'TRACK',
        ...track,
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    })
  );

  await publishDomainEvent(eventBridgeClient, 'TrackCreated', {
    trackId,
    eventId,
    name: input.name,
    createdAt: now,
  });

  return track;
}

// Returns all tracks for a given event
export async function listTracks(
  docClient: DynamoDBDocumentClient,
  eventId: string
): Promise<Track[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `EVENT#${eventId}`,
        ':sk': 'TRACK#',
      },
    })
  );
  return (result.Items || []) as Track[];
}

// Gets a single track by its ID using GSI1
export async function getTrack(
  docClient: DynamoDBDocumentClient,
  trackId: string
): Promise<Track | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK = :sk',
      ExpressionAttributeValues: {
        ':pk': `TRACK#${trackId}`,
        ':sk': 'METADATA',
      },
    })
  );
  return (result.Items?.[0] as Track) || null;
}

// Updates a track's details — only the fields that were provided get updated
export async function updateTrack(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  trackId: string,
  input: z.infer<typeof UpdateTrackSchema>
): Promise<Track> {
  const now = new Date().toISOString();
  const track = await getTrack(docClient, trackId);
  if (!track) throw new Error('Track not found');

  const updateExpressions: string[] = ['updatedAt = :updatedAt'];
  const expressionValues: any = { ':updatedAt': now };

  if (input.name !== undefined) { updateExpressions.push('name = :name'); expressionValues[':name'] = input.name; }
  if (input.description !== undefined) { updateExpressions.push('description = :description'); expressionValues[':description'] = input.description; }
  if (input.color !== undefined) { updateExpressions.push('color = :color'); expressionValues[':color'] = input.color; }
  if (input.icon !== undefined) { updateExpressions.push('icon = :icon'); expressionValues[':icon'] = input.icon; }

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${track.eventId}`,
        SK: `TRACK#${trackId}`,
      },
      UpdateExpression: `SET ${updateExpressions.join(', ')}`,
      ExpressionAttributeValues: expressionValues,
    })
  );

  await publishDomainEvent(eventBridgeClient, 'TrackUpdated', { trackId, eventId: track.eventId, updatedAt: now });
  return { ...track, ...input, updatedAt: now };
}

// Deletes a track — but only if it has no sessions assigned to it
export async function deleteTrack(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  trackId: string
): Promise<void> {
  const track = await getTrack(docClient, trackId);
  if (!track) throw new Error('Track not found');

  // Protect against accidentally deleting a track that still has sessions
  if (track.sessions.length > 0) {
    throw new Error('Cannot delete track with assigned sessions');
  }

  await docClient.send(
    new DeleteCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${track.eventId}`,
        SK: `TRACK#${trackId}`,
      },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'TrackDeleted', { trackId, eventId: track.eventId });
}