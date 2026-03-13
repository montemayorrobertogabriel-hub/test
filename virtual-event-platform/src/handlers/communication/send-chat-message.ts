import { APIGatewayProxyHandler } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';

const dynamoClient = new DynamoDBClient({});
const dynamo = DynamoDBDocumentClient.from(dynamoClient);
const eventBridge = new EventBridgeClient({});

const TABLE_NAME = process.env.TABLE_NAME!;
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME!;

interface SendMessageRequest {
    content: string;
    senderId: string;
    senderName: string;
    messageType?: 'text' | 'image' | 'file';
    metadata?: Record<string, any>;
}

interface ChatMessage {
    messageId: string;
    roomId: string;
    content: string;
    senderId: string;
    senderName: string;
    messageType: string;
    createdAt: string;
    metadata?: Record<string, any>;
}

export const handler: APIGatewayProxyHandler = async (event) => {
    try {
        const roomId = event.pathParameters?.roomId;
        const body: SendMessageRequest = JSON.parse(event.body || '{}');

        // Validation
        if (!roomId) {
            return {
                statusCode: 400,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ error: 'roomId is required' }),
            };
        }

        if (!body.content || !body.senderId || !body.senderName) {
            return {
                statusCode: 400,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({
                    error: 'content, senderId, and senderName are required',
                }),
            };
        }

        // Verify room exists
        const roomResult = await dynamo.send(
            new GetCommand({
                TableName: TABLE_NAME,
                Key: { PK: `ROOM#${roomId}`, SK: `ROOM#${roomId}` },
            })
        );

        if (!roomResult.Item) {
            return {
                statusCode: 404,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ error: 'Chat room not found' }),
            };
        }

        const now = new Date().toISOString();
        const messageId = `MSG#${Date.now()}#${Math.random().toString(36).substr(2, 9)}`;

        const message: ChatMessage = {
            messageId,
            roomId,
            content: body.content,
            senderId: body.senderId,
            senderName: body.senderName,
            messageType: body.messageType || 'text',
            createdAt: now,
            metadata: body.metadata,
        };

        // Store message in DynamoDB
        await dynamo.send(
            new PutCommand({
                TableName: TABLE_NAME,
                Item: {
                    PK: `ROOM#${roomId}`,
                    SK: `MESSAGE#${now}#${messageId}`,
                    ...message,
                    GSI1PK: `MESSAGE#${messageId}`,
                    GSI1SK: `MESSAGE#${messageId}`,
                },
            })
        );

        // Update room's last message timestamp
        await dynamo.send(
            new PutCommand({
                TableName: TABLE_NAME,
                Item: {
                    PK: `ROOM#${roomId}`,
                    SK: `ROOM#${roomId}`,
                    ...roomResult.Item,
                    lastMessageAt: now,
                    lastMessageContent: body.content.substring(0, 100),
                    lastMessageSender: body.senderName,
                },
            })
        );

        // Publish domain event
        await eventBridge.send(
            new PutEventsCommand({
                Entries: [
                    {
                        EventBusName: EVENT_BUS_NAME,
                        Source: 'vem.communication',
                        DetailType: 'ChatMessageSent',
                        Detail: JSON.stringify({
                            messageId,
                            roomId,
                            senderId: body.senderId,
                            senderName: body.senderName,
                            messageType: body.messageType || 'text',
                            createdAt: now,
                        }),
                    },
                ],
            })
        );

        return {
            statusCode: 201,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
            },
            body: JSON.stringify(message),
        };
    } catch (error: any) {
        console.error('Error sending chat message:', error);
        return {
            statusCode: 500,
            headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({ error: error.message }),
        };
    }
};