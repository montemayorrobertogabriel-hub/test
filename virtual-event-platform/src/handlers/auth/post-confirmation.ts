import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export const handler = async (event: any) => {
  const tableName = process.env.MAIN_TABLE_NAME;
  if (!tableName) {
    throw new Error('MAIN_TABLE_NAME is required');
  }

  const userId = event.userName || event.request?.userAttributes?.sub;
  if (!userId) {
    throw new Error('User id is required');
  }

  const attrs = event.request?.userAttributes || {};
  const firstName = attrs.given_name || '';
  const lastName = attrs.family_name || '';
  const displayName = `${firstName} ${lastName}`.trim();
  const now = new Date().toISOString();

  const item = {
    PK: `USER#${userId}`,
    SK: 'PROFILE',
    entityType: 'USER',
    userId,
    email: attrs.email || '',
    firstName,
    lastName,
    displayName,
    company: attrs['custom:company'],
    jobTitle: attrs['custom:jobTitle'],
    avatarUrl: attrs.picture,
    timezone: attrs['custom:timezone'],
    createdAt: now,
    updatedAt: now,
  };

  try {
    await docClient.send(
      new PutCommand({
        TableName: tableName,
        Item: item,
        ConditionExpression: 'attribute_not_exists(PK)',
      })
    );
  } catch (error: any) {
    if (error?.name === 'ConditionalCheckFailedException') {
      return event;
    }
    throw error;
  }

  return event;
};
