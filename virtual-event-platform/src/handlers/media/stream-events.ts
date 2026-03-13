import {EventBridgeEvent} from 'aws-lambda';
import {IvsStreamStateDetail, IvsEventDetail, DomainEvent} from './stream-types';
import {resolveDomainEventType, resolveStreamState} from './stream-resolvers';
import {publishDomainEvent} from './stream-publisher';
import {updateStreamStatus} from './stream-repository';



const ENVIRONMENT = process.env.ENVIRONMENT!;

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