import { APIGatewayProxyHandler } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({});
const dynamo = DynamoDBDocumentClient.from(client);
const TABLE_NAME = process.env.TABLE_NAME!;

export const handler: APIGatewayProxyHandler = async (event) => {
    try {
        const eventId = event.pathParameters?.eventId;

        if (!eventId) {
            return {
                statusCode: 400,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ error: 'eventId is required' }),
            };
        }

        // Query tickets by eventId using GSI
        const result = await dynamo.send(
            new QueryCommand({
                TableName: TABLE_NAME,
                IndexName: 'EventIdIndex',
                KeyConditionExpression: 'eventId = :eventId',
                ExpressionAttributeValues: {
                    ':eventId': eventId,
                },
            })
        );

        return {
            statusCode: 200,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
            },
            body: JSON.stringify({
                tickets: result.Items || [],
                count: result.Count || 0,
            }),
        };
    } catch (error: any) {
        console.error('Error listing tickets:', error);
        return {
            statusCode: 500,
            headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({ error: error.message }),
        };
    }
};