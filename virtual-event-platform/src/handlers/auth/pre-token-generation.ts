import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';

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

  const result = await docClient.send(
    new GetCommand({
      TableName: tableName,
      Key: {
        PK: `USER#${userId}`,
        SK: 'PROFILE',
      },
    })
  );

  const profile = result.Item || {};
  const claimsToAddOrOverride: Record<string, string> = {};

  if (profile.company) claimsToAddOrOverride['custom:company'] = profile.company;
  if (profile.jobTitle) claimsToAddOrOverride['custom:jobTitle'] = profile.jobTitle;
  if (profile.timezone) claimsToAddOrOverride['custom:timezone'] = profile.timezone;
  if (profile.displayName) claimsToAddOrOverride['displayName'] = profile.displayName;

  if (Object.keys(claimsToAddOrOverride).length > 0) {
    event.response = event.response || {};
    event.response.claimsOverrideDetails = {
      claimsToAddOrOverride,
    };
  }

  return event;
};
