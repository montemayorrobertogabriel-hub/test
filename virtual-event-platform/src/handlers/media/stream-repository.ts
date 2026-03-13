import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';

const dynamoClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const MAIN_TABLE_NAME = process.env.MAIN_TABLE_NAME!;

export async function updateStreamStatus(channelName: string, streamId: string, state: string, timestamp: string): Promise<void> {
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


