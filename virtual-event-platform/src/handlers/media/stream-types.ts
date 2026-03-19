export interface IvsStreamStateDetail{
    channel_name: string;
    stream_id: string;
    state: 'Start' | 'End' | string;
}

export interface IvsRecordingStateDetail{
    channel_name: string;
    stream_id: string;
    recording_status: 'Start' | 'End' | 'Failure' | string;
    recording_s3_key_prefix?: string;
}

export type IvsEventDetail = IvsStreamStateDetail | IvsRecordingStateDetail;

export interface DomainEvent{
    eventType: string;
    source: string;
    channelName: string;
    streamId: string;
    state: string;
    environment: string;
    timestamp: string;
}
