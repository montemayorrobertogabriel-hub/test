import { APIGatewayProxyHandler } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';

const dynamoClient = new DynamoDBClient({});
const dynamo = DynamoDBDocumentClient.from(dynamoClient);
const eventBridge = new EventBridgeClient({});

const TABLE_NAME = process.env.TABLE_NAME!;
const EVENT_BUS_NAME = process.env.EVENT_BUS_NAME!;

interface CheckInRequest {
    attendeeId: string;
    checkInLocation?: string;
}

export const handler: APIGatewayProxyHandler = async (event) => {
    try {
        const ticketId = event.pathParameters?.ticketId;
        const body: CheckInRequest = JSON.parse(event.body || '{}');

        if (!ticketId) {
            return {
                statusCode: 400,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ error: 'ticketId is required' }),
            };
        }

        // Get current ticket
        const ticketResult = await dynamo.send(
            new GetCommand({
                TableName: TABLE_NAME,
                Key: { PK: `TICKET#${ticketId}`, SK: `TICKET#${ticketId}` },
            })
        );

        if (!ticketResult.Item) {
            return {
                statusCode: 404,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ error: 'Ticket not found' }),
            };
        }

        // Check if already checked in
        if (ticketResult.Item.checkedInAt) {
            return {
                statusCode: 400,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({
                    error: 'Ticket already checked in',
                    checkedInAt: ticketResult.Item.checkedInAt,
                }),
            };
        }

        const now = new Date().toISOString();

        // Update ticket with check-in info
        const updateResult = await dynamo.send(
            new UpdateCommand({
                TableName: TABLE_NAME,
                Key: { PK: `TICKET#${ticketId}`, SK: `TICKET#${ticketId}` },
                UpdateExpression:
                    'SET checkedInAt = :checkedInAt, checkedInBy = :checkedInBy, checkInLocation = :location, #status = :status',
                ExpressionAttributeNames: {
                    '#status': 'status',
                },
                ExpressionAttributeValues: {
                    ':checkedInAt': now,
                    ':checkedInBy': body.attendeeId,
                    ':location': body.checkInLocation || 'main-entrance',
                    ':status': 'CHECKED_IN',
                },
                ConditionExpression: 'attribute_not_exists(checkedInAt)',
                ReturnValues: 'ALL_NEW',
            })
        );

        // Publish domain event
        await eventBridge.send(
            new PutEventsCommand({
                Entries: [
                    {
                        EventBusName: EVENT_BUS_NAME,
                        Source: 'vem.ticketing',
                        DetailType: 'TicketCheckedIn',
                        Detail: JSON.stringify({
                            ticketId,
                            attendeeId: body.attendeeId,
                            eventId: ticketResult.Item.eventId,
                            checkedInAt: now,
                            location: body.checkInLocation || 'main-entrance',
                        }),
                    },
                ],
            })
        );

        return {
            statusCode: 200,
            headers: {
                'Content-Type': 'application/json',
                'Access-Control-Allow-Origin': '*',
            },
            body: JSON.stringify({
                message: 'Ticket checked in successfully',
                ticket: updateResult.Attributes,
            }),
        };
    } catch (error: any) {
        console.error('Error checking in ticket:', error);

        if (error.name === 'ConditionalCheckFailedException') {
            return {
                statusCode: 400,
                headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                body: JSON.stringify({ error: 'Ticket already checked in' }),
            };
        }

        return {
            statusCode: 500,
            headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
            body: JSON.stringify({ error: error.message }),
        };
    }
};