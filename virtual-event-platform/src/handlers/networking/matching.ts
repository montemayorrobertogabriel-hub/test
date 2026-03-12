import { APIGatewayProxyHandlerV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
    DynamoDBDocumentClient,
    QueryCommand,
    PutCommand,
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
import { ulid } from 'ulid';

const dynamoClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(dynamoClient);
const bedrockClient = new BedrockRuntimeClient({});
const eventBridgeClient = new EventBridgeClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;
const EVENT_BUS_NAME = process.env.DOMAIN_EVENT_BUS_NAME!;

interface MatchSuggestion {
    matchId: string;
    userId: string;
    matchedUserId: string;
    eventId: string;
    score: MatchScore;
    reasons: string[];
    status: 'SUGGESTED' | 'VIEWED' | 'DISMISSED' | 'CONNECTED';
    suggestedAt: string;
}

interface MatchScore {
    overall: number;
    interestMatch: number;
    goalAlignment: number;
    industryMatch: number;
}

interface NetworkingProfile {
    userId: string;
    eventId: string;
    displayName: string;
    headline: string;
    company: string;
    interests: string[];
    goals: { type: string; description: string }[];
    openToNetworking: boolean;
}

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

async function publishDomainEvent(eventType: string, source: string, detail: any) {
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

function calculateBasicScore(
    profile1: NetworkingProfile,
    profile2: NetworkingProfile
): MatchScore {
    // Interest matching
    const commonInterests = profile1.interests.filter(i =>
        profile2.interests.some(i2 => i2.toLowerCase() === i.toLowerCase())
    );
    const interestMatch =
        profile1.interests.length > 0
            ? (commonInterests.length / Math.max(profile1.interests.length, profile2.interests.length)) * 100
            : 0;

    // Goal alignment (complementary goals score higher)
    const goalTypes1 = profile1.goals.map(g => g.type);
    const goalTypes2 = profile2.goals.map(g => g.type);

    let goalScore = 0;

    // Buyers match with Sellers
    if (goalTypes1.includes('FIND_SUPPLIERS') && goalTypes2.includes('FIND_BUYERS')) {
        goalScore += 40;
    }
    if (goalTypes1.includes('FIND_BUYERS') && goalTypes2.includes('FIND_SUPPLIERS')) {
        goalScore += 40;
    }
    // Partnership seekers match with each other
    if (goalTypes1.includes('PARTNERSHIPS') && goalTypes2.includes('PARTNERSHIPS')) {
        goalScore += 30;
    }
    // Learning matches with anyone
    if (goalTypes1.includes('LEARN') || goalTypes2.includes('LEARN')) {
        goalScore += 10;
    }

    const goalAlignment = Math.min(goalScore, 100);

    // Simple industry match based on company/headline keywords
    const industryKeywords1 = `${profile1.company} ${profile1.headline}`.toLowerCase();
    const industryKeywords2 = `${profile2.company} ${profile2.headline}`.toLowerCase();
    const industryTerms = ['oil', 'gas', 'energy', 'lubricant', 'chemical', 'petroleum', 'manufacturing'];

    let industryScore = 0;
    industryTerms.forEach(term => {
        if (industryKeywords1.includes(term) && industryKeywords2.includes(term)) {
            industryScore += 15;
        }
    });
    const industryMatch = Math.min(industryScore, 100);

    // Calculate overall score
    const overall = Math.round(
        interestMatch * 0.3 +
        goalAlignment * 0.5 +
        industryMatch * 0.2
    );

    return {
        overall,
        interestMatch: Math.round(interestMatch),
        goalAlignment: Math.round(goalAlignment),
        industryMatch: Math.round(industryMatch),
    };
}

async function generateMatchReasons(
    profile1: NetworkingProfile,
    profile2: NetworkingProfile,
    score: MatchScore
): Promise<string[]> {
    const prompt = `You are an AI assistant helping with B2B networking at a virtual trade exhibition.
Analyze these two professional profiles and explain why they should connect. Be specific and professional.

Profile 1:
- Name: ${profile1.displayName}
- Title: ${profile1.headline}
- Company: ${profile1.company}
- Interests: ${profile1.interests.join(', ')}
- Goals: ${profile1.goals.map(g => `${g.type}: ${g.description}`).join('; ')}

Profile 2:
- Name: ${profile2.displayName}
- Title: ${profile2.headline}
- Company: ${profile2.company}
- Interests: ${profile2.interests.join(', ')}
- Goals: ${profile2.goals.map(g => `${g.type}: ${g.description}`).join('; ')}

Match Scores:
- Overall: ${score.overall}%
- Interest Match: ${score.interestMatch}%
- Goal Alignment: ${score.goalAlignment}%
- Industry Match: ${score.industryMatch}%

Generate 3-4 concise reasons (max 50 words each) explaining why these professionals should connect. Focus on:
1. Complementary business goals
2. Shared interests or expertise
3. Potential collaboration opportunities

Respond with a JSON array of strings only, no other text.`;

    try {
        const response = await bedrockClient.send(
            new InvokeModelCommand({
                modelId: 'anthropic.claude-3-sonnet-20240229-v1:0',
                contentType: 'application/json',
                accept: 'application/json',
                body: JSON.stringify({
                    anthropic_version: 'bedrock-2023-05-31',
                    max_tokens: 500,
                    messages: [
                        {
                            role: 'user',
                            content: prompt,
                        },
                    ],
                }),
            })
        );

        const responseBody = JSON.parse(new TextDecoder().decode(response.body));
        const content = responseBody.content[0].text;

        // Parse JSON array from response
        const reasonsMatch = content.match(/\[[\s\S]*\]/);
        if (reasonsMatch) {
            return JSON.parse(reasonsMatch[0]);
        }

        // Fallback generic reasons
        return [
            'Shared industry interests and expertise',
            'Complementary business goals',
            'Potential for meaningful collaboration',
        ];
    } catch (error) {
        console.error('Error generating match reasons:', error);
        return [
            'Shared industry interests',
            'Complementary business objectives',
            'Networking opportunity',
        ];
    }
}

async function getExistingMatches(userId: string, eventId: string): Promise<Set<string>> {
    const result = await docClient.send(
        new QueryCommand({
            TableName: TABLE_NAME,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
            ExpressionAttributeValues: {
                ':pk': `USER#${userId}`,
                ':sk': `MATCH#${eventId}#`,
            },
        })
    );

    const matchedUserIds = new Set<string>();
    (result.Items || []).forEach((item: any) => {
        matchedUserIds.add(item.matchedUserId);
    });
    return matchedUserIds;
}

async function getExistingConnections(userId: string, eventId: string): Promise<Set<string>> {
    const result = await docClient.send(
        new QueryCommand({
            TableName: TABLE_NAME,
            IndexName: 'GSI2',
            KeyConditionExpression: 'GSI2PK = :pk AND begins_with(GSI2SK, :sk)',
            ExpressionAttributeValues: {
                ':pk': `USER#${userId}`,
                ':sk': 'CONNECTION#ACCEPTED#',
            },
        })
    );

    const connectedUserIds = new Set<string>();
    (result.Items || []).forEach((item: any) => {
        connectedUserIds.add(item.requesterId === userId ? item.targetId : item.requesterId);
    });
    return connectedUserIds;
}

async function generateMatches(
    userId: string,
    eventId: string,
    limit: number = 10
): Promise<MatchSuggestion[]> {
    const now = new Date().toISOString();

    // Get user's networking profile
    const userProfileResult = await docClient.send(
        new GetCommand({
            TableName: TABLE_NAME,
            Key: {
                PK: `USER#${userId}`,
                SK: `NETWORKPROFILE#${eventId}`,
            },
        })
    );

    if (!userProfileResult.Item) {
        throw new Error('Networking profile not found. Please create a profile first.');
    }

    const userProfile = userProfileResult.Item as NetworkingProfile;

    // Get all networking profiles for the event
    const allProfilesResult = await docClient.send(
        new QueryCommand({
            TableName: TABLE_NAME,
            IndexName: 'GSI1',
            KeyConditionExpression: 'GSI1PK = :pk AND begins_with(GSI1SK, :sk)',
            ExpressionAttributeValues: {
                ':pk': `EVENT#${eventId}`,
                ':sk': 'NETWORKPROFILE#',
            },
        })
    );

    const allProfiles = (allProfilesResult.Items || []) as NetworkingProfile[];

    // Get existing matches and connections to exclude
    const existingMatches = await getExistingMatches(userId, eventId);
    const existingConnections = await getExistingConnections(userId, eventId);

    // Filter candidates
    const candidates = allProfiles.filter(
        profile =>
            profile.userId !== userId &&
            profile.openToNetworking &&
            !existingMatches.has(profile.userId) &&
            !existingConnections.has(profile.userId)
    );

    // Calculate scores for all candidates
    const scoredCandidates = candidates.map(candidate => ({
        profile: candidate,
        score: calculateBasicScore(userProfile, candidate),
    }));

    // Sort by overall score descending
    scoredCandidates.sort((a, b) => b.score.overall - a.score.overall);

    // Take top matches
    const topCandidates = scoredCandidates.slice(0, Math.min(limit, scoredCandidates.length));

    // Generate detailed match suggestions
    const matches: MatchSuggestion[] = [];

    for (const candidate of topCandidates) {
        if (candidate.score.overall < 20) continue; // Skip very low scores

        const matchId = ulid();
        const reasons = await generateMatchReasons(userProfile, candidate.profile, candidate.score);

        const match: MatchSuggestion = {
            matchId,
            userId,
            matchedUserId: candidate.profile.userId,
            eventId,
            score: candidate.score,
            reasons,
            status: 'SUGGESTED',
            suggestedAt: now,
        };

        // Store match suggestion
        await docClient.send(
            new PutCommand({
                TableName: TABLE_NAME,
                Item: {
                    PK: `USER#${userId}`,
                    SK: `MATCH#${eventId}#${matchId}`,
                    GSI1PK: `EVENT#${eventId}`,
                    GSI1SK: `MATCH#${candidate.score.overall}#${matchId}`,
                    entityType: 'MATCHSUGGESTION',
                    ...match,
                    matchedUserProfile: {
                        displayName: candidate.profile.displayName,
                        headline: candidate.profile.headline,
                        company: candidate.profile.company,
                        interests: candidate.profile.interests.slice(0, 5),
                    },
                    TTL: Math.floor(Date.now() / 1000) + 86400 * 30, // 30 days
                },
            })
        );

        matches.push(match);
    }

    // Publish event
    if (matches.length > 0) {
        await publishDomainEvent('MatchSuggestionsGenerated', 'vem.networking', {
            userId,
            eventId,
            matchCount: matches.length,
            topScore: matches[0]?.score.overall,
            generatedAt: now,
        });
    }

    return matches;
}

async function getMatches(userId: string, eventId: string): Promise<any[]> {
    const result = await docClient.send(
        new QueryCommand({
            TableName: TABLE_NAME,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)',
            ExpressionAttributeValues: {
                ':pk': `USER#${userId}`,
                ':sk': `MATCH#${eventId}#`,
            },
            ScanIndexForward: false,
        })
    );

    return (result.Items || []).filter(
        (item: any) => item.status === 'SUGGESTED' || item.status === 'VIEWED'
    );
}

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
    try {
        const userId = getUserIdFromEvent(event);
        const method = event.requestContext.http.method;
        const path = event.rawPath;

        // Get match suggestions
        if (path.match(/\/api\/v1\/networking\/matches$/) && method === 'GET') {
            const eventId = event.queryStringParameters?.eventId;

            if (!eventId) {
                return createResponse(400, { error: 'eventId query parameter required' });
            }

            const refresh = event.queryStringParameters?.refresh === 'true';
            const limit = parseInt(event.queryStringParameters?.limit || '10');

            if (refresh) {
                const matches = await generateMatches(userId, eventId, limit);
                return createResponse(200, { items: matches, refreshed: true });
            }

            // Get existing matches first
            let matches = await getMatches(userId, eventId);

            // If no existing matches, generate new ones
            if (matches.length === 0) {
                matches = await generateMatches(userId, eventId, limit);
            }

            return createResponse(200, { items: matches, refreshed: false });
        }

        // Dismiss a match
        if (
            path.match(/\/api\/v1\/networking\/matches\/[\w-]+\/dismiss$/) &&
            method === 'POST'
        ) {
            const matchId = path.split('/')[5];
            const eventId = event.queryStringParameters?.eventId;

            if (!eventId) {
                return createResponse(400, { error: 'eventId query parameter required' });
            }

            await docClient.send(
                new UpdateCommand({
                    TableName: TABLE_NAME,
                    Key: {
                        PK: `USER#${userId}`,
                        SK: `MATCH#${eventId}#${matchId}`,
                    },
                    UpdateExpression: 'SET #status = :status',
                    ExpressionAttributeNames: { '#status': 'status' },
                    ExpressionAttributeValues: { ':status': 'DISMISSED' },
                })
            );

            return createResponse(200, { success: true });
        }

        return createResponse(404, { error: 'Not found' });
    } catch (error: any) {
        console.error('Error:', error);

        if (error.message.includes('not found')) {
            return createResponse(404, { error: error.message });
        }

        return createResponse(500, { error: 'Internal server error' });
    }
};