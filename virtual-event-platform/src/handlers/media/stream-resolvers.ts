import {IvsStreamStateDetail, IvsRecordingStateDetail, IvsEventDetail} from './stream-types';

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