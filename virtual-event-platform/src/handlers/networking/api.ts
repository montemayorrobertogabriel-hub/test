import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  QueryCommand,
  PutCommand,
  UpdateCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  EventBridgeClient,
  PutEventsCommand,
} from '@aws-sdk/client-eventbridge';
import { ulid } from 'ulid';
import { z } from 'zod';

const dynamoClient = new DynamoDBClient({});

const docClient = DynamoDBDocumentClient.from(dynamoClient, {
  marshallOptions: { removeUndefinedValues: true },
});

const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

// Validation Schemas

const UpdateNetworkingProfileSchema = z.object({
  headline: z.string().max(200).optional(),

  interests: z.array(z.string()).max(20).optional(),

  goals: z
    .array(
      z.object({
        type: z.enum([
          'FIND_SUPPLIERS',
          'FIND_BUYERS',
          'PARTNERSHIPS',
          'LEARN',
          'NETWORK',
        ]),
        description: z.string().max(500),
      })
    )
    .max(5)
    .optional(),

  availability: z
    .array(
      z.object({
        day: z.string(),
        slots: z.array(z.string()),
      })
    )
    .optional(),

  openToNetworking: z.boolean().optional(),

  preferredMeetingTypes: z
    .array(z.enum(['VIDEO_CALL', 'AUDIO_CALL', 'CHAT']))
    .optional(),
});

const ConnectionRequestSchema = z.object({
  targetUserId: z.string().min(1),
  eventId: z.string().min(1),
  message: z.string().max(500).optional(),
});

const ConnectionResponseSchema = z.object({
  action: z.enum(['ACCEPT', 'REJECT']),
});

const MeetingRequestSchema = z.object({
  eventId: z.string().min(1),
  participantIds: z.array(z.string()).min(1).max(10),
  meetingType: z.enum(['VIDEO_CALL', 'AUDIO_CALL', 'CHAT']).default('VIDEO_CALL'),
  scheduledStart: z.string().datetime(),
  scheduledEnd: z.string().datetime(),
  agenda: z.string().max(1000).optional(),
});

const MeetingResponseSchema = z.object({
  action: z.enum(['ACCEPT', 'DECLINE']),
});

// Types

interface NetworkingProfile {
  profileId: string;
  userId: string;
  eventId: string;
  displayName: string;
  headline: string;
  company: string;
  avatarUrl: string;
  interests: string[];
  goals: Goal[];
  availability: AvailabilitySlot[];
  preferredMeetingTypes: string[];
  openToNetworking: boolean;
  embeddingVector?: number[];
  embeddingUpdatedAt?: string;
  createdAt: string;
  updatedAt: string;
}

interface Goal {
  type?: string;
  description?: string;
}

interface AvailabilitySlot {
  day?: string;
  slots?: string[];
}

interface Connection {
  connectionId: string;
  requesterId: string;
  targetId: string;
  eventId: string;
  status: 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'BLOCKED';
  message?: string;
  requestedAt: string;
  respondedAt?: string;
}

interface Meeting {
  meetingId: string;
  eventId: string;
  organizerId: string;
  participants: Participant[];
  meetingType: string;
  scheduledStart: string;
  scheduledEnd: string;
  agenda?: string;
  meetingUrl?: string;
  status: 'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'COMPLETED';
  createdAt: string;
  updatedAt: string;
}

interface Participant {
  userId: string;
  status: 'PENDING' | 'ACCEPTED' | 'DECLINED';
  invitedAt: string;
  respondedAt?: string;
}

// Helper Functions

function getUserIdFromEvent(event: any): string {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  return claims?.sub || claims?.['cognito:username'];
}

function createResponse(statusCode: number, body: any) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    },
    body: JSON.stringify(body),
  };
}

async function publishDomainEvent(
  eventType: string,
  source: string,
  detail: any
) {
  await eventBridgeClient.send(
    new PutEventsCommand({
      Entries: [
        {
          EventBusName: EVENT_BUS_NAME,
          Source: source,
          DetailType: eventType,
          Detail: JSON.stringify(detail),
          Time: new Date(),
        },
      ],
    })
  );
}

// Profile Operations
async function getNetworkingProfile(userId: string, eventId: string):
  Promise<NetworkingProfile | null> {
  const result = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: `NETWORKPROFILE#${eventId}`,
      },
    })
  );
  return result.Item as NetworkingProfile | null;
}

async function createOrUpdateNetworkingProfile(
  userId: string,
  eventId: string,
  input: z.infer<typeof UpdateNetworkingProfileSchema>
): Promise<NetworkingProfile> {
  const now = new Date().toISOString();

  // Get user's base profile
  const userProfile = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: 'PROFILE',
      },
    })
  );

  if (!userProfile.Item) {
    throw new Error('User profile not found');
  }

  // Check if networking profile exists
  const existingProfile = await getNetworkingProfile(userId, eventId);

  if (existingProfile) {
    // Update existing profile
    const updateExpression: string[] = ['updatedAt = :updatedAt'];
    const expressionAttributeValues: any = { ':updatedAt': now };

    if (input.headline !== undefined) {
      updateExpression.push('headline = :headline');
      expressionAttributeValues[':headline'] = input.headline;
    }

    if (input.interests !== undefined) {
      updateExpression.push('interests = :interests');
      expressionAttributeValues[':interests'] = input.interests;
    }

    if (input.goals !== undefined) {
      updateExpression.push('goals = :goals');
      expressionAttributeValues[':goals'] = input.goals;
    }

    if (input.availability !== undefined) {
      updateExpression.push('availability = :availability');
      expressionAttributeValues[':availability'] = input.availability;
    }

    if (input.openToNetworking !== undefined) {
      updateExpression.push('openToNetworking = :openToNetworking');
      expressionAttributeValues[':openToNetworking'] = input.openToNetworking;
    }

    if (input.preferredMeetingTypes !== undefined) {
      updateExpression.push('preferredMeetingTypes = :preferredMeetingTypes');
      expressionAttributeValues[':preferredMeetingTypes'] =
        input.preferredMeetingTypes;
    }

    // Mark embedding as stale if interests or goals changed
    if (input.interests || input.goals) {
      updateExpression.push('embeddingStale = :embeddingStale');
      expressionAttributeValues[':embeddingStale'] = true;
    }

    await docClient.send(
      new UpdateCommand({
        TableName: TABLE_NAME,
        Key: {
          PK: `USER#${userId}`,
          SK: `NETWORKPROFILE#${eventId}`,
        },
        UpdateExpression: `SET ${updateExpression.join(', ')}`,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      })
    );

    const updatedProfile = await getNetworkingProfile(userId, eventId);

    // Publish event for embedding regeneration
    if (input.interests || input.goals) {
      await publishDomainEvent('NetworkingProfileUpdated', 'vem.networking', {
        userId,
        eventId,
        requiresEmbeddingUpdate: true,
        updatedAt: now,
      });
    }

    return updatedProfile!;
  } else {
    // Create new profile
    const profileId = ulid();

    const profile: NetworkingProfile = {
      profileId,
      userId,
      eventId,
      displayName: `${userProfile.Item.firstName} ${userProfile.Item.lastName}`,
      headline: input.headline || userProfile.Item.jobTitle || '',
      company: userProfile.Item.company || '',
      avatarUrl: userProfile.Item.avatarUrl || '',
      interests: input.interests || [],
      goals: input.goals || [],
      availability: input.availability || [],
      preferredMeetingTypes: input.preferredMeetingTypes || ['VIDEO_CALL'],
      openToNetworking: input.openToNetworking ?? true,
      createdAt: now,
      updatedAt: now,
    };

    await docClient.send(
      new PutCommand({
        TableName: TABLE_NAME,
        Item: {
          PK: `USER#${userId}`,
          SK: `NETWORKPROFILE#${eventId}`,
          GSI1PK: `EVENT#${eventId}`,
          GSI1SK: `NETWORKPROFILE#${userId}`,
          GSI2PK: `NETWORKPROFILE#ACTIVE`,
          GSI2SK: `EVENT#${eventId}#${userId}`,
          entityType: 'NETWORKPROFILE',
          ...profile,
        },
      })
    );

    // Publish event for embedding generation
    await publishDomainEvent('NetworkingProfileCreated', 'vem.networking', {
      profileId,
      userId,
      eventId,
      interests: profile.interests,
      goals: profile.goals,
      createdAt: now,
    });

    return profile;
  }
}

// Connection Operations
async function requestConnection(
  requesterId: string,
  input: z.infer<typeof ConnectionRequestSchema>
): Promise<Connection> {
  const now = new Date().toISOString();
  const connectionId = ulid();

  // Check if connection already exists
  const existingConnection = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK = :sk',
      ExpressionAttributeValues: {
        ':pk': `CONNECTION#${requesterId}#${input.targetUserId}`,
        ':sk': `EVENT#${input.eventId}`,
      },
    })
  );

  if (existingConnection.Items && existingConnection.Items.length > 0) {
    throw new Error('Connection request already exists');
  }

  // Check reverse connection
  const reverseConnection = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI1',
      KeyConditionExpression: 'GSI1PK = :pk AND GSI1SK = :sk',
      ExpressionAttributeValues: {
        ':pk': `CONNECTION#${input.targetUserId}#${requesterId}`,
        ':sk': `EVENT#${input.eventId}`,
      },
    })
  );

  if (reverseConnection.Items && reverseConnection.Items.length > 0) {
    // Auto-accept if the other person already sent a request
    const existingConn = reverseConnection.Items[0];

    if (existingConn.status === 'PENDING') {
      await updateConnectionStatus(
        existingConn.connectionId,
        input.targetUserId,
        'ACCEPT'
      );
      return existingConn as Connection;
    }
  }

  const connection: Connection = {
    connectionId,
    requesterId,
    targetId: input.targetUserId,
    eventId: input.eventId,
    status: 'PENDING',
    message: input.message,
    requestedAt: now,
  };

  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `CONNECTION#${connectionId}`,
        SK: 'METADATA',
        GSI1PK: `CONNECTION#${requesterId}#${input.targetUserId}`,
        GSI1SK: `EVENT#${input.eventId}`,
        GSI2PK: `USER#${input.targetUserId}`,
        GSI2SK: `CONNECTION#PENDING#${now}`,
        GSI3PK: `USER#${requesterId}`,
        GSI3SK: `CONNECTION#SENT#${now}`,
        entityType: 'CONNECTION',
        ...connection,
      },
    })
  );

  // Publish event
  await publishDomainEvent('ConnectionRequested', 'vem.networking', {
    connectionId,
    requesterId,
    targetId: input.targetUserId,
    eventId: input.eventId,
    requestedAt: now,
  });

  return connection;
}

async function updateConnectionStatus(
  connectionId: string,
  userId: string,
  action: 'ACCEPT' | 'REJECT'
): Promise<Connection> {
  const now = new Date().toISOString();
  const newStatus = action === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED';

  // Get connection and verify user is the target
  const connectionResult = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `CONNECTION#${connectionId}`,
        SK: 'METADATA',
      },
    })
  );

  if (!connectionResult.Item) {
    throw new Error('Connection not found');
  }

  const connection = connectionResult.Item as Connection;

  if (connection.targetId !== userId) {
    throw new Error('Unauthorized to respond to this connection');
  }

  if (connection.status !== 'PENDING') {
    throw new Error('Connection already responded to');
  }

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `CONNECTION#${connectionId}`,
        SK: 'METADATA',
      },
      UpdateExpression:
        'SET #status = :status, respondedAt = :respondedAt, GSI2SK = :gsi2sk',
      ExpressionAttributeNames: {
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':status': newStatus,
        ':respondedAt': now,
        ':gsi2sk': `CONNECTION#${newStatus}#${now}`,
      },
    })
  );

  // Publish event
  await publishDomainEvent(
    action === 'ACCEPT' ? 'ConnectionAccepted' : 'ConnectionRejected',
    'vem.networking',
    {
      connectionId,
      requesterId: connection.requesterId,
      targetId: connection.targetId,
      eventId: connection.eventId,
      respondedAt: now,
    }
  );

  return { ...connection, status: newStatus, respondedAt: now };
}

async function listConnections(
  userId: string,
  status?: string,
  type: 'received' | 'sent' = 'received'
): Promise<Connection[]> {
  const gsiPK = type === 'received' ? `USER#${userId}` : `USER#${userId}`;

  const skPrefix =
    type === 'received'
      ? `CONNECTION#${status || ''}`
      : `CONNECTION#SENT#`;

  const indexName = type === 'received' ? 'GSI2' : 'GSI3';

  const result = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: indexName,
      KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': gsiPK,
        ':sk': skPrefix,
      },
      ScanIndexForward: false,
    })
  );

  return (result.Items || []) as Connection[];
}

// Meeting Operations
async function requestMeeting(
  organizerId: string,
  input: z.infer<typeof MeetingRequestSchema>
): Promise<Meeting> {
  const now = new Date().toISOString();
  const meetingId = ulid();

  // Validate all participants exist and have networking profiles
  const participantChecks = await Promise.all(
    input.participantIds.map(async (participantId) => {
      const profile = await getNetworkingProfile(
        participantId,
        input.eventId
      );
      return {
        participantId,
        exists: !!profile,
        openToNetworking: profile?.openToNetworking,
      };
    })
  );

  const invalidParticipants = participantChecks.filter(
    (p) => !p.exists || !p.openToNetworking
  );

  if (invalidParticipants.length > 0) {
    throw new Error(
      `Some participants are not available for networking:
${invalidParticipants.map((p) => p.participantId).join(', ')}`
    );
  }

  const participants: Participant[] = input.participantIds.map(
    (participantId) => ({
      userId: participantId,
      status: 'PENDING' as const,
      invitedAt: now,
    })
  );

  const meeting: Meeting = {
    meetingId,
    eventId: input.eventId,
    organizerId,
    participants,
    meetingType: input.meetingType,
    scheduledStart: input.scheduledStart,
    scheduledEnd: input.scheduledEnd,
    agenda: input.agenda,
    status: 'PENDING',
    createdAt: now,
    updatedAt: now,
  };

  // Store meeting
  await docClient.send(
    new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        PK: `MEETING#${meetingId}`,
        SK: 'METADATA',
        GSI1PK: `EVENT#${input.eventId}`,
        GSI1SK: `MEETING#${input.scheduledStart}`,
        GSI2PK: `USER#${organizerId}`,
        GSI2SK: `MEETING#${input.scheduledStart}`,
        entityType: 'MEETING',
        ...meeting,
      },
    })
  );

  // Create participant entries for querying
  const participantWrites = input.participantIds.map((participantId) => ({
    Put: {
      TableName: TABLE_NAME,
      Item: {
        PK: `USER#${participantId}`,
        SK: `MEETINGINVITE#${meetingId}`,
        GSI1PK: `MEETING#${meetingId}`,
        GSI1SK: `PARTICIPANT#${participantId}`,
        entityType: 'MEETINGINVITE',
        meetingId,
        participantId,
        organizerId,
        eventId: input.eventId,
        status: 'PENDING',
        scheduledStart: input.scheduledStart,
        invitedAt: now,
      },
    },
  }));

  if (participantWrites.length > 0) {
    // Batch in groups of 25 (DynamoDB limit)
    for (let i = 0; i < participantWrites.length; i += 25) {
      const batch = participantWrites.slice(i, i + 25);

      await docClient.send(
        new TransactWriteCommand({
          TransactItems: batch,
        })
      );
    }
  }

  // Publish event
  await publishDomainEvent('MeetingRequested', 'vem.networking', {
    meetingId,
    organizerId,
    participantIds: input.participantIds,
    eventId: input.eventId,
    scheduledStart: input.scheduledStart,
    scheduledEnd: input.scheduledEnd,
    meetingType: input.meetingType,
    createdAt: now,
  });

  return meeting;
}

async function respondToMeeting(
  meetingId: string,
  userId: string,
  action: 'ACCEPT' | 'DECLINE'
): Promise<Meeting> {
  const now = new Date().toISOString();

  // Get meeting
  const meetingResult = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `MEETING#${meetingId}`,
        SK: 'METADATA',
      },
    })
  );

  if (!meetingResult.Item) {
    throw new Error('Meeting not found');
  }

  const meeting = meetingResult.Item as Meeting;

  // Find participant
  const participantIndex = meeting.participants.findIndex(
    (p) => p.userId === userId
  );

  if (participantIndex === -1) {
    throw new Error('User is not a participant of this meeting');
  }

  if (meeting.participants[participantIndex].status !== 'PENDING') {
    throw new Error('Already responded to this meeting');
  }

  // Update participant status
  meeting.participants[participantIndex].status =
    action === 'ACCEPT' ? 'ACCEPTED' : 'DECLINED';

  meeting.participants[participantIndex].respondedAt = now;

  // Check if all participants have responded
  const allResponded = meeting.participants.every(
    (p) => p.status !== 'PENDING'
  );

  const allAccepted = meeting.participants.every(
    (p) => p.status === 'ACCEPTED'
  );

  let newMeetingStatus = meeting.status;
  let meetingUrl: string | undefined;

  if (allResponded) {
    if (allAccepted) {
      newMeetingStatus = 'CONFIRMED';

      // Generate meeting URL (in real implementation, create Chime meeting)
      meetingUrl = `https://meet.yourplatform.com/${meetingId}`;
    } else {
      // At least one declined
      newMeetingStatus = 'CANCELLED';
    }
  }

  // Update meeting
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `MEETING#${meetingId}`,
        SK: 'METADATA',
      },
      UpdateExpression:
        'SET participants = :participants, #status = :status, meetingUrl = :meetingUrl, updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':participants': meeting.participants,
        ':status': newMeetingStatus,
        ':meetingUrl': meetingUrl,
        ':updatedAt': now,
      },
    })
  );

  // Update participant invite record
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `USER#${userId}`,
        SK: `MEETINGINVITE#${meetingId}`,
      },
      UpdateExpression:
        'SET #status = :status, respondedAt = :respondedAt',
      ExpressionAttributeNames: {
        '#status': 'status',
      },
      ExpressionAttributeValues: {
        ':status': action === 'ACCEPT' ? 'ACCEPTED' : 'DECLINED',
        ':respondedAt': now,
      },
    })
  );

  // Publish event
  await publishDomainEvent(
    action === 'ACCEPT' ? 'MeetingAccepted' : 'MeetingDeclined',
    'vem.networking',
    {
      meetingId,
      participantId: userId,
      organizerId: meeting.organizerId,
      eventId: meeting.eventId,
      meetingStatus: newMeetingStatus,
      respondedAt: now,
    }
  );

  return {
    ...meeting,
    status: newMeetingStatus,
    meetingUrl,
    updatedAt: now,
  };
}

async function listMeetings(
  userId: string,
  eventId?: string,
  status?: string
): Promise<Meeting[]> {
  // Get meetings where user is organizer
  const organizerMeetings = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: 'GSI2',
      KeyConditionExpression:
        'GSI2PK = :pk AND begins_with(GSI2SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `USER#${userId}`,
        ':sk': 'MEETING#',
      },
    })
  );

  // Get meeting invites for user
  const invites = await docClient.send(
    new QueryCommand({
      TableName: TABLE_NAME,
      KeyConditionExpression:
        'PK = :pk AND begins_with(SK, :sk)',
      ExpressionAttributeValues: {
        ':pk': `USER#${userId}`,
        ':sk': 'MEETINGINVITE#',
      },
    })
  );

  // Fetch full meeting details for invites
  const invitedMeetingIds = (invites.Items || []).map(
    (item: any) => item.meetingId
  );

  const invitedMeetings = await Promise.all(
    invitedMeetingIds.map(async (meetingId: string) => {
      const result = await docClient.send(
        new GetCommand({
          TableName: TABLE_NAME,
          Key: {
            PK: `MEETING#${meetingId}`,
            SK: 'METADATA',
          },
        })
      );

      return result.Item;
    })
  );

  // Combine and filter
  let allMeetings = [
    ...(organizerMeetings.Items || []),
    ...invitedMeetings.filter(Boolean),
  ] as Meeting[];

  // Remove duplicates
  const meetingMap = new Map<string, Meeting>();

  allMeetings.forEach((meeting) => {
    if (meeting && !meetingMap.has(meeting.meetingId)) {
      meetingMap.set(meeting.meetingId, meeting);
    }
  });

  allMeetings = Array.from(meetingMap.values());

  // Apply filters
  if (eventId) {
    allMeetings = allMeetings.filter((m) => m.eventId === eventId);
  }

  if (status) {
    allMeetings = allMeetings.filter((m) => m.status === status);
  }

  // Sort by scheduled start
  allMeetings.sort(
    (a, b) =>
      new Date(a.scheduledStart).getTime() -
      new Date(b.scheduledStart).getTime()
  );

  return allMeetings;
}

// Main Handler
export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  try {
    const userId = getUserIdFromEvent(event);
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    // Profile routes
    if (path.match(/\/api\/v1\/networking\/profile$/) && method === 'GET') {
      const eventId = event.queryStringParameters?.eventId;

      if (!eventId) {
        return createResponse(400, {
          error: 'eventId query parameter required',
        });
      }

      const profile = await getNetworkingProfile(userId, eventId);

      if (!profile) {
        return createResponse(404, {
          error: 'Networking profile not found',
        });
      }

      return createResponse(200, profile);
    }

    if (
      path.match(/\/api\/v1\/networking\/profile$/) &&
      (method === 'PUT' || method === 'PATCH')
    ) {
      const eventId = event.queryStringParameters?.eventId;

      if (!eventId) {
        return createResponse(400, {
          error: 'eventId query parameter required',
        });
      }

      const body = JSON.parse(event.body || '{}');
      const validated = UpdateNetworkingProfileSchema.parse(body);

      const profile = await createOrUpdateNetworkingProfile(
        userId,
        eventId,
        validated
      );

      return createResponse(200, profile);
    }

    // Connection routes
    if (path.match(/\/api\/v1\/networking\/connections$/) && method === 'GET') {
      const status = event.queryStringParameters?.status;

      const type =
        (event.queryStringParameters?.type as 'received' | 'sent') ||
        'received';

      const connections = await listConnections(userId, status, type);

      return createResponse(200, { items: connections });
    }

    if (path.match(/\/api\/v1\/networking\/connections$/) && method === 'POST') {
      const body = JSON.parse(event.body || '{}');
      const validated = ConnectionRequestSchema.parse(body);

      const connection = await requestConnection(userId, validated);

      return createResponse(201, connection);
    }

    if (
      path.match(/\/api\/v1\/networking\/connections\/[\w-]+$/) &&
      method === 'PATCH'
    ) {
      const connectionId = path.split('/').pop()!;
      const body = JSON.parse(event.body || '{}');
      const validated = ConnectionResponseSchema.parse(body);

      const connection = await updateConnectionStatus(
        connectionId,
        userId,
        validated.action
      );

      return createResponse(200, connection);
    }

    // Meeting routes
    if (path.match(/\/api\/v1\/networking\/meetings$/) && method === 'GET') {
      const eventId = event.queryStringParameters?.eventId;
      const status = event.queryStringParameters?.status;

      const meetings = await listMeetings(userId, eventId, status);

      return createResponse(200, { items: meetings });
    }

    if (path.match(/\/api\/v1\/networking\/meetings$/) && method === 'POST') {
      const body = JSON.parse(event.body || '{}');
      const validated = MeetingRequestSchema.parse(body);

      const meeting = await requestMeeting(userId, validated);

      return createResponse(201, meeting);
    }

    if (
      path.match(/\/api\/v1\/networking\/meetings\/[\w-]+\/respond$/) &&
      method === 'POST'
    ) {
      const meetingId = path.split('/')[5];
      const body = JSON.parse(event.body || '{}');
      const validated = MeetingResponseSchema.parse(body);

      const meeting = await respondToMeeting(
        meetingId,
        userId,
        validated.action
      );

      return createResponse(200, meeting);
    }

    return createResponse(404, { error: 'Not found' });

  } catch (error: any) {
    console.error('Error:', error);

    if (error instanceof z.ZodError) {
      return createResponse(400, {
        error: 'Validation error',
        details: error.issues,
      });
    }

    if (
      error.message.includes('not found') ||
      error.message.includes('Not found')
    ) {
      return createResponse(404, { error: error.message });
    }

    if (
      error.message.includes('Unauthorized') ||
      error.message.includes('not a participant')
    ) {
      return createResponse(403, { error: error.message });
    }

    return createResponse(500, { error: 'Internal server error' });
  }
};