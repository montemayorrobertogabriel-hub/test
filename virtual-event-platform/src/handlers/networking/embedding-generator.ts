import {
    APIGatewayProxyEventV2,
    APIGatewayProxyStructuredResultV2,
} from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
    DynamoDBDocumentClient,
    GetCommand,
    UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import {
    BedrockRuntimeClient,
    InvokeModelCommand,
} from '@aws-sdk/client-bedrock-runtime';
import {
    EventBridgeClient,
    PutEventsCommand,
} from '@aws-sdk/client-eventbridge';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);
const bedrockClient = new BedrockRuntimeClient({});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;
const EMBEDDING_MODEL_ID =
    process.env.BEDROCK_EMBEDDING_MODEL_ID || 'amazon.titan-embed-text-v2:0';

type EmbeddingStatus = 'PENDING' | 'READY' | 'FAILED';

interface NetworkingGoal {
    type: string;
    description?: string;
    priority?: number;
}

interface Availability {
    slots?: Array<{ start?: string; end?: string }>;
    timezone?: string;
    autoAccept?: boolean;
    maxDailyMeetings?: number;
}

interface MatchPreferences {
    industries?: string[];
    roles?: string[];
    companySizes?: string[];
}

interface NetworkingProfile {
    profileId?: string;
    userId: string;
    eventId: string;
    displayName: string;
    headline?: string;
    company?: string;
    interests?: string[];
    goals?: NetworkingGoal[];
    availability?: Availability;
    preferences?: MatchPreferences;
    openToNetworking?: boolean;
    embedding?: number[];
    embeddingUpdatedAt?: string;
    embeddingStatus?: EmbeddingStatus;
    embeddingModelId?: string;
    embeddingError?: string;
}

function getUserIdFromEvent(event: any): string {
    const claims = event.requestContext?.authorizer?.jwt?.claims;
    return claims?.sub || claims?.['cognito:username'];
}

function createResponse(
    statusCode: number,
    body: unknown
): APIGatewayProxyStructuredResultV2 {
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
        },
        body: JSON.stringify(body),
    };
}

async function publishDomainEvent(eventType: string, source: string, detail: unknown) {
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

async function getNetworkingProfile(
    userId: string,
    eventId: string
): Promise<NetworkingProfile | null> {
    const result = await docClient.send(
        new GetCommand({
            TableName: TABLE_NAME,
            Key: {
                PK: `USER#${userId}`,
                SK: `NETWORKPROFILE#${eventId}`,
            },
        })
    );

    return (result.Item as NetworkingProfile) || null;
}

function buildEmbeddingInput(profile: NetworkingProfile): string {
    const goalText =
        profile.goals && profile.goals.length > 0
            ? profile.goals
                .map((goal) => {
                    const parts = [goal.type];
                    if (goal.description) parts.push(goal.description);
                    if (typeof goal.priority === 'number') {
                        parts.push(`priority:${goal.priority}`);
                    }
                    return parts.join(' | ');
                })
                .join('; ')
            : 'None provided';

    const interestsText =
        profile.interests && profile.interests.length > 0
            ? profile.interests.join(', ')
            : 'None provided';

    const availability = profile.availability || {};
    const preferences = profile.preferences || {};

    return [
        'Professional networking profile for business matchmaking.',
        `Display Name: ${profile.displayName || ''}`,
        `Headline: ${profile.headline || ''}`,
        `Company: ${profile.company || ''}`,
        `Open To Networking: ${profile.openToNetworking === false ? 'No' : 'Yes'}`,
        `Interests: ${interestsText}`,
        `Goals: ${goalText}`,
        `Availability Timezone: ${availability.timezone || 'Not specified'}`,
        `Availability Auto Accept: ${typeof availability.autoAccept === 'boolean'
            ? availability.autoAccept
                ? 'Yes'
                : 'No'
            : 'Not specified'
        }`,
        `Availability Max Daily Meetings: ${typeof availability.maxDailyMeetings === 'number'
            ? availability.maxDailyMeetings
            : 'Not specified'
        }`,
        `Preferred Industries: ${(preferences.industries || []).join(', ') || 'Not specified'}`,
        `Preferred Roles: ${(preferences.roles || []).join(', ') || 'Not specified'}`,
        `Preferred Company Sizes: ${(preferences.companySizes || []).join(', ') || 'Not specified'
        }`,
    ].join('\n');
}

async function generateEmbeddingVector(profileText: string): Promise<number[]> {
    const response = await bedrockClient.send(
        new InvokeModelCommand({
            modelId: EMBEDDING_MODEL_ID,
            contentType: 'application/json',
            accept: 'application/json',
            body: JSON.stringify({
                inputText: profileText,
            }),
        })
    );

    const rawBody = new TextDecoder().decode(response.body);
    const parsedBody = JSON.parse(rawBody);

    const embedding =
        parsedBody.embedding ||
        parsedBody.vector ||
        parsedBody.embeddings?.[0];

    if (!Array.isArray(embedding) || embedding.length === 0) {
        throw new Error('Embedding model returned an invalid embedding vector');
    }

    return embedding;
}

async function markEmbeddingReady(
    userId: string,
    eventId: string,
    embedding: number[],
    updatedAt: string
): Promise<NetworkingProfile> {
    const result = await docClient.send(
        new UpdateCommand({
            TableName: TABLE_NAME,
            Key: {
                PK: `USER#${userId}`,
                SK: `NETWORKPROFILE#${eventId}`,
            },
            UpdateExpression:
                'SET embedding = :embedding, embeddingUpdatedAt = :updatedAt, embeddingStatus = :status, embeddingModelId = :modelId REMOVE embeddingError',
            ExpressionAttributeValues: {
                ':embedding': embedding,
                ':updatedAt': updatedAt,
                ':status': 'READY',
                ':modelId': EMBEDDING_MODEL_ID,
            },
            ReturnValues: 'ALL_NEW',
        })
    );

    return result.Attributes as NetworkingProfile;
}

async function markEmbeddingFailed(
    userId: string,
    eventId: string,
    updatedAt: string,
    errorMessage: string
): Promise<void> {
    await docClient.send(
        new UpdateCommand({
            TableName: TABLE_NAME,
            Key: {
                PK: `USER#${userId}`,
                SK: `NETWORKPROFILE#${eventId}`,
            },
            UpdateExpression:
                'SET embeddingUpdatedAt = :updatedAt, embeddingStatus = :status, embeddingError = :error, embeddingModelId = :modelId REMOVE embedding',
            ExpressionAttributeValues: {
                ':updatedAt': updatedAt,
                ':status': 'FAILED',
                ':error': errorMessage,
                ':modelId': EMBEDDING_MODEL_ID,
            },
        })
    );
}

function toEmbeddingMetadata(profile: NetworkingProfile) {
    const dimensions = Array.isArray(profile.embedding) ? profile.embedding.length : 0;

    return {
        userId: profile.userId,
        eventId: profile.eventId,
        profileId: profile.profileId || null,
        embeddingStatus:
            profile.embeddingStatus || (dimensions > 0 ? 'READY' : 'NOT_GENERATED'),
        embeddingUpdatedAt: profile.embeddingUpdatedAt || null,
        embeddingModelId: profile.embeddingModelId || null,
        embeddingDimensions: dimensions,
        hasEmbedding: dimensions > 0,
    };
}

export const handler = async (
    event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyStructuredResultV2> => {
    try {
        const userId = getUserIdFromEvent(event);

        if (!userId) {
            return createResponse(401, { error: 'Unauthorized' });
        }

        const method = event.requestContext.http.method;
        const path = event.rawPath;
        const eventId = event.queryStringParameters?.eventId;

        if (path.match(/\/api\/v1\/networking\/profile\/embedding$/) && method === 'GET') {
            if (!eventId) {
                return createResponse(400, { error: 'eventId query parameter required' });
            }

            const profile = await getNetworkingProfile(userId, eventId);

            if (!profile) {
                return createResponse(404, {
                    error: 'Networking profile not found. Please create a profile first.',
                });
            }

            return createResponse(200, toEmbeddingMetadata(profile));
        }

        if (path.match(/\/api\/v1\/networking\/profile\/embedding$/) && method === 'POST') {
            if (!eventId) {
                return createResponse(400, { error: 'eventId query parameter required' });
            }

            const profile = await getNetworkingProfile(userId, eventId);

            if (!profile) {
                return createResponse(404, {
                    error: 'Networking profile not found. Please create a profile first.',
                });
            }

            const profileText = buildEmbeddingInput(profile);
            const updatedAt = new Date().toISOString();

            try {
                const embedding = await generateEmbeddingVector(profileText);
                const updatedProfile = await markEmbeddingReady(
                    userId,
                    eventId,
                    embedding,
                    updatedAt
                );

                await publishDomainEvent(
                    'NetworkingProfileEmbeddingUpdated',
                    'vem.networking',
                    {
                        userId,
                        eventId,
                        embeddingModelId: EMBEDDING_MODEL_ID,
                        embeddingDimensions: embedding.length,
                        updatedAt,
                    }
                );

                return createResponse(200, toEmbeddingMetadata(updatedProfile));
            } catch (embeddingError: any) {
                await markEmbeddingFailed(
                    userId,
                    eventId,
                    updatedAt,
                    embeddingError?.message || 'Embedding generation failed'
                );

                return createResponse(500, {
                    error: 'Failed to generate embedding',
                });
            }
        }

        return createResponse(404, { error: 'Not found' });
    } catch (error: any) {
        console.error('Error:', error);

        if (error.message?.includes('not found')) {
            return createResponse(404, { error: error.message });
        }

        return createResponse(500, { error: 'Internal server error' });
    }
};