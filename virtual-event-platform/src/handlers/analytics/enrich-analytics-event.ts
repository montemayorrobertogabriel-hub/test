// src/handlers/analytics/enrich-analytics-event.ts
import { DynamoDBStreamHandler } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { KinesisClient, PutRecordCommand } from '@aws-sdk/client-kinesis';
import { unmarshall } from '@aws-sdk/util-dynamodb';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);
const kinesisClient = new KinesisClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const KINESIS_STREAM_NAME = process.env.KINESIS_STREAM_NAME!;

interface EnrichedAnalyticsEvent {
    eventId: string;
    eventType: string;
    source: string;
    timestamp: string;
    userId?: string;
    eventContextId?: string;
    sessionId?: string;
    boothId?: string;
    detail: any;
    metadata: {
        userProfile?: {
            name?: string;
            email?: string;
            company?: string;
            jobTitle?: string;
        };
        eventContext?: {
            eventName?: string;
            eventType?: string;
            organizerId?: string;
        };
        boothContext?: {
            boothName?: string;
            exhibitorName?: string;
            category?: string;
        };
        sessionContext?: {
            sessionName?: string;
            speakerName?: string;
            sessionType?: string;
        };
        deviceInfo?: {
            userAgent?: string;
            ip?: string;
            country?: string;
            city?: string;
        };
        enrichedAt: string;
        enrichmentVersion: string;
    };
}

export const handler: DynamoDBStreamHandler = async (event) => {
    console.log('Processing DynamoDB stream records:', JSON.stringify(event, null, 2));

    const enrichedEvents: EnrichedAnalyticsEvent[] = [];

    for (const record of event.Records) {
        try {
            // Only process INSERT and MODIFY events
            if (record.eventName !== 'INSERT' && record.eventName !== 'MODIFY') {
                continue;
            }

            // Get the new image
            const newImage = record.dynamodb?.NewImage;
            if (!newImage) {
                continue;
            }

            // Unmarshall DynamoDB record
            const item = unmarshall(newImage as any);

            // Only process analytics events
            if (item.entityType !== 'ANALYTICS_EVENT') {
                continue;
            }

            // Extract base event data
            const baseEvent = {
                eventId: item.eventId || item.PK,
                eventType: item.eventType,
                source: item.source || 'vem.analytics',
                timestamp: item.timestamp || item.createdAt || new Date().toISOString(),
                userId: item.userId,
                eventContextId: item.eventContextId,
                sessionId: item.sessionId,
                boothId: item.boothId,
                detail: item.detail || {},
            };

            // Enrich with additional metadata
            const enrichedEvent = await enrichEvent(baseEvent);

            enrichedEvents.push(enrichedEvent);

            // Send to Kinesis
            await kinesisClient.send(
                new PutRecordCommand({
                    StreamName: KINESIS_STREAM_NAME,
                    Data: Buffer.from(JSON.stringify(enrichedEvent)),
                    PartitionKey: enrichedEvent.userId || enrichedEvent.eventId,
                })
            );

            console.log('Enriched and sent event to Kinesis:', enrichedEvent.eventId);
        } catch (error: any) {
            console.error('Error processing record:', error);
            // Continue processing other records
        }
    }

    console.log(`Successfully processed ${enrichedEvents.length} events`);
};

async function enrichEvent(baseEvent: any): Promise<EnrichedAnalyticsEvent> {
    const enrichedEvent: EnrichedAnalyticsEvent = {
        ...baseEvent,
        metadata: {
            enrichedAt: new Date().toISOString(),
            enrichmentVersion: '1.0',
        },
    };

    // Enrich with user profile data
    if (baseEvent.userId) {
        enrichedEvent.metadata.userProfile = await getUserProfile(baseEvent.userId);
    }

    // Enrich with event context
    if (baseEvent.eventContextId) {
        enrichedEvent.metadata.eventContext = await getEventContext(baseEvent.eventContextId);
    }

    // Enrich with booth context
    if (baseEvent.boothId) {
        enrichedEvent.metadata.boothContext = await getBoothContext(baseEvent.boothId);
    }

    // Enrich with session context
    if (baseEvent.sessionId) {
        enrichedEvent.metadata.sessionContext = await getSessionContext(baseEvent.sessionId);
    }

    // Add device/geo info if available
    if (baseEvent.detail?.userAgent) {
        enrichedEvent.metadata.deviceInfo = {
            userAgent: baseEvent.detail.userAgent,
            ip: baseEvent.detail.ip,
            country: baseEvent.detail.country,
            city: baseEvent.detail.city,
        };
    }

    return enrichedEvent;
}

async function getUserProfile(userId: string): Promise<any> {
    try {
        const result = await docClient.send(
            new GetCommand({
                TableName: TABLE_NAME,
                Key: {
                    PK: `USER#${userId}`,
                    SK: 'PROFILE',
                },
            })
        );

        if (!result.Item) {
            return undefined;
        }

        return {
            name: result.Item.name,
            email: result.Item.email,
            company: result.Item.company,
            jobTitle: result.Item.jobTitle,
        };
    } catch (error) {
        console.error('Error fetching user profile:', error);
        return undefined;
    }
}

async function getEventContext(eventId: string): Promise<any> {
    try {
        const result = await docClient.send(
            new GetCommand({
                TableName: TABLE_NAME,
                Key: {
                    PK: `EVENT#${eventId}`,
                    SK: 'METADATA',
                },
            })
        );

        if (!result.Item) {
            return undefined;
        }

        return {
            eventName: result.Item.name,
            eventType: result.Item.type,
            organizerId: result.Item.organizerId,
        };
    } catch (error) {
        console.error('Error fetching event context:', error);
        return undefined;
    }
}

async function getBoothContext(boothId: string): Promise<any> {
    try {
        const result = await docClient.send(
            new GetCommand({
                TableName: TABLE_NAME,
                Key: {
                    PK: `BOOTH#${boothId}`,
                    SK: 'METADATA',
                },
            })
        );

        if (!result.Item) {
            return undefined;
        }

        return {
            boothName: result.Item.name,
            exhibitorName: result.Item.exhibitorName,
            category: result.Item.category,
        };
    } catch (error) {
        console.error('Error fetching booth context:', error);
        return undefined;
    }
}

async function getSessionContext(sessionId: string): Promise<any> {
    try {
        const result = await docClient.send(
            new GetCommand({
                TableName: TABLE_NAME,
                Key: {
                    PK: `SESSION#${sessionId}`,
                    SK: 'METADATA',
                },
            })
        );

        if (!result.Item) {
            return undefined;
        }

        return {
            sessionName: result.Item.name,
            speakerName: result.Item.speakerName,
            sessionType: result.Item.type,
        };
    } catch (error) {
        console.error('Error fetching session context:', error);
        return undefined;
    }
}