// src/handlers/scheduling/livestream-coordinator.ts
// Implements the Livestream Coordinator component from the C4 architecture.
//
// Responsibility: coordinate between the Scheduling domain and Amazon IVS
// (Interactive Video Service) so that each session that needs a livestream
// gets an IVS channel created/started/stopped at the right time.
//
// This file deliberately does NOT own the IVS SDK client — it receives one
// via dependency injection so the logic stays unit-testable without real AWS calls.

import {
  IvsClient,
  CreateChannelCommand,
  DeleteChannelCommand,
  GetStreamCommand,
  StopStreamCommand,
  ChannelType,
  ChannelLatencyMode,
} from '@aws-sdk/client-ivs';
import { DynamoDBDocumentClient, UpdateCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { publishDomainEvent } from './event-publisher';
import { SessionStatus } from './sessions';

const TABLE_NAME        = process.env.MAIN_TABLE_NAME!;
const IVS_CHANNEL_ARN_PREFIX = process.env.IVS_CHANNEL_ARN_PREFIX ?? '';

// ─── Types ────────────────────────────────────────────────────────────────────

// Everything the coordinator needs to know about a session's stream
export interface StreamInfo {
  sessionId: string;
  channelArn: string;
  ingestEndpoint: string;
  streamKeyArn: string;
  streamKeyValue: string;
  playbackUrl: string;
  status: StreamStatus;
  createdAt: string;
  startedAt?: string;
  stoppedAt?: string;
}

export type StreamStatus = 'PROVISIONED' | 'LIVE' | 'OFFLINE' | 'ERROR';

// ─── Create a channel for a session ──────────────────────────────────────────

// Provisions a new IVS channel for the given session.
// Stores the channel ARN, ingest endpoint, stream key, and playback URL
// back on the session record in DynamoDB so the frontend can use them.
export async function provisionStreamChannel(
  ivsClient: IvsClient,
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string,
  eventId: string
): Promise<StreamInfo> {
  const now = new Date().toISOString();

  // Create the IVS channel — LOW_LATENCY keeps the broadcast delay under 3 s
  const createResult = await ivsClient.send(
    new CreateChannelCommand({
      name: `vem-session-${sessionId}`,
      type: ChannelType.StandardChannelType,
      latencyMode: ChannelLatencyMode.LowLatency,
      // Tags make cost attribution easy in the AWS console
      tags: {
        SessionId: sessionId,
        EventId: eventId,
        ManagedBy: 'VEM-SchedulingDomain',
      },
    })
  );

  const channel   = createResult.channel!;
  const streamKey = createResult.streamKey!;

  const streamInfo: StreamInfo = {
    sessionId,
    channelArn:      channel.arn!,
    ingestEndpoint:  channel.ingestEndpoint!,
    streamKeyArn:    streamKey.arn!,
    streamKeyValue:  streamKey.value!,
    playbackUrl:     channel.playbackUrl!,
    status:          'PROVISIONED',
    createdAt:       now,
  };

  // Persist stream details on the session record so other components can read them
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${eventId}`,
        SK: `SESSION#${sessionId}`,
      },
      UpdateExpression:
        'SET streamInfo = :streamInfo, #status = :status, updatedAt = :updatedAt',
      ExpressionAttributeNames: { '#status': 'status' },
      ExpressionAttributeValues: {
        ':streamInfo': streamInfo,
        ':status':     SessionStatus.SCHEDULED,
        ':updatedAt':  now,
      },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'StreamChannelProvisioned', {
    sessionId,
    eventId,
    channelArn:  streamInfo.channelArn,
    playbackUrl: streamInfo.playbackUrl,
    createdAt:   now,
  });

  return streamInfo;
}

// ─── Go live ──────────────────────────────────────────────────────────────────

// Marks the session as LIVE in DynamoDB and publishes a SessionWentLive event.
// IVS itself starts the stream when the broadcaster's encoder connects —
// this function records that transition so the rest of the system knows.
export async function markSessionLive(
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string,
  eventId: string
): Promise<void> {
  const now = new Date().toISOString();

  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${eventId}`,
        SK: `SESSION#${sessionId}`,
      },
      UpdateExpression:
        'SET #status = :live, streamInfo.#streamStatus = :streamStatus, streamInfo.startedAt = :startedAt, updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#status':       'status',
        '#streamStatus': 'status',
      },
      ExpressionAttributeValues: {
        ':live':         SessionStatus.LIVE,
        ':streamStatus': 'LIVE' as StreamStatus,
        ':startedAt':    now,
        ':updatedAt':    now,
      },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'SessionWentLive', {
    sessionId,
    eventId,
    startedAt: now,
  });
}

// ─── Stop stream ──────────────────────────────────────────────────────────────

// Stops the active IVS stream for the session and marks it as ENDED.
// Safe to call even if the stream has already stopped — IVS will return a
// ChannelNotBroadcasting error which we catch and treat as a no-op.
export async function stopStream(
  ivsClient: IvsClient,
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string,
  eventId: string
): Promise<void> {
  const now = new Date().toISOString();

  // Look up the channel ARN from the session record
  const sessionResult = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${eventId}`,
        SK: `SESSION#${sessionId}`,
      },
    })
  );

  const channelArn: string | undefined = sessionResult.Item?.streamInfo?.channelArn;

  if (channelArn) {
    try {
      await ivsClient.send(new StopStreamCommand({ channelArn }));
    } catch (err: any) {
      // ChannelNotBroadcasting means the stream is already stopped — that's fine
      if (err?.name !== 'ChannelNotBroadcasting') throw err;
    }
  }

  // Mark the session ended regardless of IVS state
  await docClient.send(
    new UpdateCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${eventId}`,
        SK: `SESSION#${sessionId}`,
      },
      UpdateExpression:
        'SET #status = :ended, streamInfo.#streamStatus = :offline, streamInfo.stoppedAt = :stoppedAt, updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#status':       'status',
        '#streamStatus': 'status',
      },
      ExpressionAttributeValues: {
        ':ended':     SessionStatus.ENDED,
        ':offline':   'OFFLINE' as StreamStatus,
        ':stoppedAt': now,
        ':updatedAt': now,
      },
    })
  );

  await publishDomainEvent(eventBridgeClient, 'SessionEnded', {
    sessionId,
    eventId,
    stoppedAt: now,
  });
}

// ─── Delete channel ───────────────────────────────────────────────────────────

// Tears down the IVS channel entirely after a session is over.
// Should be called during post-event cleanup, not immediately after stopStream,
// because viewers may still be watching a replay.
export async function deleteStreamChannel(
  ivsClient: IvsClient,
  docClient: DynamoDBDocumentClient,
  eventBridgeClient: EventBridgeClient,
  sessionId: string,
  eventId: string
): Promise<void> {
  const now = new Date().toISOString();

  const sessionResult = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${eventId}`,
        SK: `SESSION#${sessionId}`,
      },
    })
  );

  const channelArn: string | undefined = sessionResult.Item?.streamInfo?.channelArn;
  if (!channelArn) return; // Nothing to delete

  await ivsClient.send(new DeleteChannelCommand({ arn: channelArn }));

  await publishDomainEvent(eventBridgeClient, 'StreamChannelDeleted', {
    sessionId,
    eventId,
    channelArn,
    deletedAt: now,
  });
}

// ─── Get current stream health ────────────────────────────────────────────────

// Queries IVS for the live stream state of a session's channel.
// Returns null if the channel is not currently broadcasting.
export async function getStreamHealth(
  ivsClient: IvsClient,
  docClient: DynamoDBDocumentClient,
  sessionId: string,
  eventId: string
): Promise<{ health: string; viewerCount: number; startTime: string } | null> {
  const sessionResult = await docClient.send(
    new GetCommand({
      TableName: TABLE_NAME,
      Key: {
        PK: `EVENT#${eventId}`,
        SK: `SESSION#${sessionId}`,
      },
    })
  );

  const channelArn: string | undefined = sessionResult.Item?.streamInfo?.channelArn;
  if (!channelArn) return null;

  try {
    const streamResult = await ivsClient.send(
      new GetStreamCommand({ channelArn })
    );
    const stream = streamResult.stream;
    if (!stream) return null;

    return {
      health:      stream.health ?? 'UNKNOWN',
      viewerCount: stream.viewerCount ?? 0,
      startTime:   stream.startTime?.toISOString() ?? '',
    };
  } catch (err: any) {
    // ChannelNotBroadcasting — stream is offline
    if (err?.name === 'ChannelNotBroadcasting') return null;
    throw err;
  }
}