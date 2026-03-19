import { Logger } from '@aws-lambda-powertools/logger';
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import type {
  PersonalizeContentInput,
  PersonalizeContentOutput,
  NotificationContent,
  NotificationPreferences,
} from '../../shared/utils/types';

export type { PersonalizeContentInput, PersonalizeContentOutput };

const logger = new Logger({ serviceName: 'content-personalizer' });
const dynamoClient = new DynamoDBClient({});

const TABLE_NAME = process.env.MAIN_TABLE_NAME!;

// Handler
export const handler = async (
  event: PersonalizeContentInput
): Promise<PersonalizeContentOutput> => {
  logger.info('Personalizing notification content', {
    userId: event.userId,
    templateId: event.templateId,
    channel: event.channel,
  });

  // Fetch user preferences from DynamoDB
  const userPreferences = await getUserPreferences(event.userId);

  // Build variable context from all available sources
  const variableContext = buildVariableContext(
    userPreferences,
    event.variables,
    event.eventContext
  );

  // Interpolate variables into content
  const { content: interpolatedContent, substitutions } = interpolateVariables(
    event.rawContent,
    variableContext
  );

  // Apply channel-specific adaptations
  const { content: adaptedContent, adaptations } = applyChannelAdaptations(
    interpolatedContent,
    event.channel
  );

  const personalizationApplied = [...substitutions, ...adaptations];
  const locale = userPreferences?.locale ?? 'en-US';

  logger.info('Content personalization complete', {
    userId: event.userId,
    channel: event.channel,
    personalizationApplied,
    locale,
  });

  return {
    userId: event.userId,
    channel: event.channel,
    personalizedContent: adaptedContent,
    personalizationApplied,
    locale,
  };
};

// Helpers
async function getUserPreferences(userId: string): Promise<NotificationPreferences | null> {
  try {
    const result = await dynamoClient.send(
      new GetItemCommand({
        TableName: TABLE_NAME,
        Key: marshall({ PK: `USER#${userId}`, SK: 'PREFERENCES' }),
      })
    );

    if (!result.Item) {
      logger.warn('No preferences found for user, using defaults', { userId });
      return null;
    }

    return unmarshall(result.Item) as NotificationPreferences;
  } catch (error) {
    logger.error('Failed to fetch user preferences', { userId, error });
    return null;
  }
}

function buildVariableContext(
  preferences: NotificationPreferences | null,
  extraVariables?: Record<string, string>,
  eventContext?: Record<string, unknown>
): Record<string, string> {
  const context: Record<string, string> = {};

  if (preferences) {
    if (preferences.firstName)   context['user.firstName']   = preferences.firstName;
    if (preferences.lastName)    context['user.lastName']    = preferences.lastName;
    if (preferences.displayName) context['user.displayName'] = preferences.displayName;
    if (preferences.timezone)    context['user.timezone']    = preferences.timezone;
    if (preferences.locale)      context['user.locale']      = preferences.locale;
  }

  if (eventContext) {
    for (const [key, value] of Object.entries(eventContext)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        context[`event.${key}`] = String(value);
      }
    }
  }

  // Explicit variables override everything
  if (extraVariables) Object.assign(context, extraVariables);

  return context;
}

function interpolateVariables(
  content: NotificationContent,
  variables: Record<string, string>
): { content: NotificationContent; substitutions: string[] } {
  const substitutions: string[] = [];

  const substitute = (text: string | undefined): string | undefined => {
    if (!text) return text;
    return text.replace(/\{\{([^}]+)\}\}/g, (match, key) => {
      const trimmedKey = key.trim();
      if (variables[trimmedKey] !== undefined) {
        substitutions.push(`var:${trimmedKey}`);
        return variables[trimmedKey];
      }
      logger.warn('Unresolved template variable', { key: trimmedKey });
      return match;
    });
  };

  return {
    content: {
      subject:  substitute(content.subject),
      body:     substitute(content.body)!,
      ctaText:  substitute(content.ctaText),
      ctaUrl:   substitute(content.ctaUrl),
      imageUrl: content.imageUrl, // URLs are not interpolated for security
    },
    substitutions: [...new Set(substitutions)],
  };
}

function applyChannelAdaptations(
  content: NotificationContent,
  channel: PersonalizeContentInput['channel']
): { content: NotificationContent; adaptations: string[] } {
  const adaptations: string[] = [];
  const adapted = { ...content };

  switch (channel) {
    case 'SMS': {
      const maxLength = 160;
      const plainBody = stripHtml(adapted.body);
      adapted.body     = plainBody.length > maxLength ? plainBody.substring(0, 157) + '...' : plainBody;
      adapted.subject  = undefined;
      adapted.ctaText  = undefined;
      adapted.imageUrl = undefined;
      adaptations.push('sms:stripped-html');
      if (plainBody.length > maxLength) adaptations.push('sms:truncated');
      break;
    }
    case 'PUSH': {
      adapted.body = stripHtml(adapted.body);
      if (adapted.body.length > 178) {
        adapted.body = adapted.body.substring(0, 175) + '...';
        adaptations.push('push:truncated-body');
      }
      if (adapted.subject && adapted.subject.length > 65) {
        adapted.subject = adapted.subject.substring(0, 62) + '...';
        adaptations.push('push:truncated-subject');
      }
      adaptations.push('push:stripped-html');
      break;
    }
    case 'SLACK':
    case 'WEBHOOK': {
      adapted.body = stripHtml(adapted.body);
      adaptations.push(`${channel.toLowerCase()}:stripped-html`);
      break;
    }
    case 'IN_APP':
    case 'EMAIL':
    default:
      adaptations.push(`${channel.toLowerCase()}:no-change`);
      break;
  }

  return { content: adapted, adaptations };
}

function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}