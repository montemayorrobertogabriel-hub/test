import {EventBridgeEvent} from 'aws-lambda';
import {EventBridgeClient,PutEventsCommand,PutEventsRequestEntry,} from '@aws-sdk/client-eventbridge';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';


const ENVIRONMENT = process.env.ENVIRONMENT!;
const DOMAIN_EVENT_BUS = process.env.DOMAIN_EVENT_BUS!;
const MAIN_TABLE_NAME = process.env.MAIN_TABLE_NAME!;

const eventBridgeClient = new EventBridgeClient({});
const dynamoClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

interface IvsStreamStateDetail{
    channel_name: string;
    stream_id: string;
    state: 'Start' | 'End' | string;
}

interface IvsRecordingStateDetail{
    channel_name: string;
    stream_id: string;
    recording_status: 'Start' | 'End' | 'Failure' | string;
    recording_s3_key_prefix?: string;
}

type IvsEventDetail = IvsStreamStateDetail | IvsRecordingStateDetail;

interface DomainEvent{
    eventType: string;
    source: string;
    channelName: string;
    streamId: string;
    state: string;
    environment: string;
    timestamp: string;
}

export function resolveDomainEventType(detailType: string, detail: IvsEventDetail): string {
    if (detailType === 'IVS Stream State Change'){// capitalizaton error kanina
        const d = detail as IvsStreamStateDetail;
        return d.state === 'Start' ? 'StreamStarted' : 'StreamEnded';
    }
    if (detailType === 'IVS Recording State Change'){
        const d = detail as IvsRecordingStateDetail;
        if (d.recording_status === 'Start') return 'RecordingStarted';
        if (d.recording_status === 'End') return 'RecordingCompleted';
        if (d.recording_status === 'Failure') return 'RecordingFailed';
    }
    return 'IvsUnknownEvent';
}

export function resolveStreamState(detailType: string, detail: IvsEventDetail): string {
    if (detailType === 'IVS Stream State Change'){
        return (detail as IvsStreamStateDetail).state ?? 'UNKNOWN';
    }
    return (detail as IvsRecordingStateDetail).recording_status ?? 'UNKNOWN';
}

async function publishDomainEvent(domainEvent: DomainEvent): Promise<void> {
    const entry: PutEventsRequestEntry = {
        EventBusName: DOMAIN_EVENT_BUS,
        Source: 'vem.media',
        DetailType: domainEvent.eventType,
        Detail: JSON.stringify(domainEvent),
        Time: new Date(),
    };

    const response = await eventBridgeClient.send(
        new PutEventsCommand({Entries: [entry]})
    );

    if (response.FailedEntryCount && response.FailedEntryCount > 0){
        throw new Error(
            `EventBridge PutEvents partial failure: ${JSON.stringify(response.Entries)}`
        );
    }
}

async function updateStreamStatus(channelName: string, streamId: string, state: string, timestamp: string): Promise<void> {
    await dynamoClient.send(
        new UpdateCommand({
            TableName: MAIN_TABLE_NAME,
            Key:{
                PK: `CHANNEL#${channelName}`,
                SK: `STREAM#${streamId}`,
            },
            UpdateExpression: 'SET #state = :state, updatedAt = :updatedAt',
            ExpressionAttributeValues:{
                ':state': state,
                ':updatedAt': timestamp,
            },
            ConditionExpression: 'attribute_exists(PK)',
        })
    ); 
}

export const handler = async (event: EventBridgeEvent<string, IvsEventDetail>): Promise<void> => {
    console.log('[StreamEventProcessor] Received event:', JSON.stringify(event));

    const {'detail-type': detailType, detail} = event;

    const channelName =  (detail as IvsStreamStateDetail).channel_name ?? 'unknown';
    const streamId =  (detail as IvsStreamStateDetail).stream_id ?? 'unknown';
    const state = resolveStreamState(detailType, detail);
    const timestamp = new Date().toISOString();

    const domainEvent: DomainEvent = {
        eventType: resolveDomainEventType(detailType, detail),
        source: 'vem.media',
        channelName,
        streamId,
        state,
        environment: ENVIRONMENT,
        timestamp,
    };

    console.log('[StreamEventProcessor] Publishing domain event:', domainEvent);

    try{
        await publishDomainEvent(domainEvent);
        console.log('[StreamEventProcessor Domain event published.', domainEvent);

        await updateStreamStatus(channelName, streamId, state, timestamp);
        console.log('[StreamEventProcessor] DynamodB updated.');
    } catch(err){
        console.log('[StreamEventProcessor] Error:', err);
    throw err;
    }
}