// src/handlers/scheduling/speakers.ts
// This file handles all speaker-related operations for the scheduling domain.
// A speaker is a person who presents at one or more sessions in an event.

import { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { ulid } from 'ulid';
import { z } from 'zod';
import { publishDomainEvent } from './event-publisher';

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;

// A social link for a speaker's profile (e.g. LinkedIn, GitHub)
export interface SocialLink {
  platform: string;
  url: string;
}

// A speaker is a person presenting at one or more sessions
export interface Speaker {
  speakerId: string;
  eventId: string;
  userId?: string;
  name: string;
  bio?: string;
  title?: string;
  company?: string;
  photoUrl?: string;
  socialLinks: SocialLink[];
  sessions: string[];
  expertise: string[];
  createdAt: string;
  updatedAt: string;
}

// Validation schemas — make sure request bodies have the right shape before saving
export const CreateSpeakerSchema = z.object({
  name: z.string().min(1).max(200),
  bio: z.string().max(2000).optional(),
  title: z.string().max(200).optional(),
  company: z.string().max(200).optional(),
  photoUrl: z.string().url().optional(),
  expertise: z.array(z.string()).max(10).optional(),
  socialLinks: z.array(z.object({
    platform: z.enum(['LINKEDIN', 'TWITTER', 'GITHUB', 'WEBSITE']),
    url: z.string().url(),
  })).optional(),
});

export const UpdateSpeakerSchema = CreateSpeakerSchema.partial();

export const LinkUserSchema = z.object({
  userId: z.string().min(1),
});

// Creates a new speaker profile for an event
export async function createSpeaker(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  eventId: string,
  input: z.infer<typeof CreateSpeakerSchema>
): Promise<Speaker> {
  const now = new Date().toISOString();
  const speakerId = ulid();

  const speaker: Speaker = {
    speakerId,
    eventId,
    name: input.name,
    bio: input.bio,
    title: input.title,
    company: input.company,
    photoUrl: input.photoUrl,
    socialLinks: input.socialLinks || [],
    sessions: [],
    expertise: input.expertise || [],
    createdAt: now,
    updatedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `EVENT#${eventId}`,
        SK: `SPEAKER#${speakerId}`,
        GSI1PK: `SPEAKER#${speakerId}`,
        GSI1SK: 'METADATA',
        entityType: 'SPEAKER',
        ...speaker,
      },
      ConditionExpression: 'attribute_not_exists(PK)',
    })
  );

  await publishDomainEvent(eventBridgeClient, 'SpeakerCreated', {
    speakerId,
    eventId,
    name: input.name,
    createdAt: now,
  });

  return speaker;
}

// Returns all speakers for a given event
export async function listSpeakers(
  docClient: DynamoDBDocumentClient,
  eventId: string
): Promise<Speaker[]> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `EVENT#${eventId}`,
        ':sk': 'SPEAKER#',
      },
    })
  );
  return (result.Items || []) as Speaker[];
}

// Gets a single speaker by their ID using GSI1
export async function getSpeaker(
  docClient: DynamoDBDocumentClient,
  speakerId: string
): Promise<Speaker | null> {
  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK = :sk',
      ExpressionAttributeValues: {
        ':pk': `SPEAKER#${speakerId}`,
        ':sk': 'METADATA',
      },
    })
  );
  return (result.Items?.[0] as Speaker) || null;
}

// Updates a speaker's profile — only the fields that were provided get updated
export async function updateSpeaker(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  speakerId: string,
  input: z.infer<typeof UpdateSpeakerSchema>
): Promise<Speaker> {
  const now = new Date().toISOString();
  const speaker = await getSpeaker(docClient, speakerId);
  if (!speaker) throw new Error('Speaker not found');

  const updateExpressions: string[] = ['updatedAt = :updatedAt'];
  const expressionValues: any = { ':updatedAt': now };

  if (input.name !== undefined) { updateExpressions.push('name = :name'); expressionValues[':name'] = input.name; }
  if (input.bio !== undefined) { updateExpressions.push('bio = :bio'); expressionValues[':bio'] = input.bio; }
  if (input.title !== undefined) { updateExpressions.push('title = :title'); expressionValues[':title'] = input.title; }
  if (input.company !== undefined) { updateExpressions.push('company = :company'); expressionValues[':company'] = input.company; }
  if (input.photoUrl !== undefined) { updateExpressions.push('photoUrl = :photoUrl'); expressionValues[':photoUrl'] = input.photoUrl; }
  if (input.expertise !== undefined) { updateExpressions.push('expertise = :expertise'); expressionValues[':expertise'] = input.expertise; }
  if (input.socialLinks !== undefined) { updateExpressions.push('socialLinks = :socialLinks'); expressionValues[':socialLinks'] = input.socialLinks; }

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${speaker.eventId}`,
        SK: `SPEAKER#${speakerId}`,
      },
      UpdateExpression: `SET ${updateExpressions.join(', ')}`,
      ExpressionAttributeValues: expressionValues,
    })
  );

  await publishDomainEvent(eventBridgeClient, 'SpeakerUpdated', { speakerId, eventId: speaker.eventId, updatedAt: now });
  return { ...speaker, ...input, updatedAt: now };
}

// Links a platform user account to a speaker profile.
// This lets the speaker log in and manage their own profile on the platform.
export async function linkUserToSpeaker(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  speakerId: string,
  input: z.infer<typeof LinkUserSchema>
): Promise<Speaker> {
  const now = new Date().toISOString();
  const speaker = await getSpeaker(docClient, speakerId);
  if (!speaker) throw new Error('Speaker not found');

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${speaker.eventId}`,
        SK: `SPEAKER#${speakerId}`,
      },
      // GSI2 is updated here so we can later look up a speaker by their user account
      UpdateExpression: 'SET userId = :userId, GSI2PK = :gsi2pk, GSI2SK = :gsi2sk, updatedAt = :updatedAt',
      ExpressionAttributeValues: {
        ':userId': input.userId,
        ':gsi2pk': `USER#${input.userId}`,
        ':gsi2sk': `SPEAKER#${speakerId}`,
        ':updatedAt': now,
      },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'SpeakerLinked', {
    speakerId,
    userId: input.userId,
    eventId: speaker.eventId,
    linkedAt: now,
  });

  return { ...speaker, userId: input.userId, updatedAt: now };
}