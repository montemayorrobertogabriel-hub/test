// src/shared/utils/types.ts

export type TimeSeries = Array<{ timestamp: string; value: number }>;

export interface Money {
  amount: number;
  currency: string;
}

export interface FunnelMetrics {
  impressions: number;
  visits: number;
  engagements: number;
  leads: number;
  conversions: number;
}

// ReportType
export const REPORT_TYPES = [
  'ATTENDANCE',
  'REVENUE',
  'ENGAGEMENT',
  'LEADS',
  'EXHIBITOR_ROI',
  'SESSION_FEEDBACK',
  'NETWORKING',
  'CUSTOM',
] as const;

export type ReportType = typeof REPORT_TYPES[number];

export type ReportStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';

// WidgetType
export const WIDGET_TYPES = [
  'LINE_CHART',
  'BAR_CHART',
  'PIE_CHART',
  'SINGLE_VALUE',
  'TABLE',
  'FUNNEL',
  'HEATMAP',
] as const;

export type WidgetType = typeof WIDGET_TYPES[number];

// ExportType
export const EXPORT_TYPES = [
  'ATTENDEES',
  'BOOTH_PERFORMANCE',
  'SESSION_ENGAGEMENT',
  'LEADS',
  'NETWORKING',
] as const;

export type ExportType = typeof EXPORT_TYPES[number];

// RegistrationMetrics
export interface RegistrationMetrics {
  totalRegistrations: number;
  ticketsSold: Record<string, number>;
  registrationsByDay: TimeSeries;
  conversionRate: number;
  attendanceByDay: TimeSeries;
  attendanceByHour: TimeSeries;
  checkInRate: number;
  abandonmentRate: number;
}

// AttendanceMetrics
export interface AttendanceMetrics {
  peakConcurrent: number;
  totalUniqueAttendees: number;
  avgSessionDuration: number;
  totalPollVotes: number;
  avgBoothVisitDuration: number;
  networkingMeetings: number;
  contentDownloads: number;
  checkInRate: number;
}

// EngagementMetrics
export interface EngagementMetrics {
  totalChatMessages: number;
  totalQuestionsAsked: number;
  totalPollVotes: number;
  avgBoothVisitDuration: number;
  networkingMeetings: number;
  contentDownloads: number;
}

// RevenueMetrics
export interface RevenueMetrics {
  grossRevenue: Money;
  netRevenue: Money;
  refunds: Money;
  revenueByTicketType: Record<string, Money>;
  revenueByDay: TimeSeries;
}

// VisitMetrics
export interface VisitMetrics {
  totalVisits: number;
  uniqueVisitors: number;
  avgDuration: number;
  visitsByHour: TimeSeries;
  bounceRate: number;
}

// LeadMetrics
export interface LeadMetrics {
  totalLeads: number;
  qualifiedLeads: number;
  avgLeadScore: number;
  leadsBySource: Record<string, number>;
  conversionFunnel: FunnelMetrics;
}

// BoothEngagementMetrics
export interface BoothEngagementMetrics {
  totalChatMessages: number;
  totalQuestionsAsked: number;
  totalPollVotes: number;
  avgBoothVisitDuration: number;
  networkingMeetings: number;
  contentDownloads: number;
}

// BenchmarkComparison
export interface BenchmarkComparison {
  metric: string;
  eventValue: number;
  industryAverage: number;
  percentile: number;
  trend: 'ABOVE' | 'BELOW' | 'AT';
}

// SessionEngagement
export interface SessionEngagement {
  attendeesJoined: number;
  messagesSent: number;
  questionsSubmitted: number;
  pollVotes: number;
  engagementScore: number;
}

// FeedbackSummary
export interface FeedbackSummary {
  averageRating: number;
  totalResponses: number;
  npsScore: number;
  comments: string[];
  ratingDistribution: Record<string, number>;
}

// SessionAnalytics aggregate
export interface SessionAnalytics {
  sessionId: string;
  eventId: string;
  attendance: number;
  engagement: SessionEngagement;
  feedback: FeedbackSummary;
}

// EventAnalytics aggregate
export interface EventAnalytics {
  eventId: string;
  period: { start: string; end: string };
  registration: RegistrationMetrics;
  attendance: AttendanceMetrics;
  engagement: EngagementMetrics;
  revenue: RevenueMetrics;
  lastUpdated: string;
}

// BoothAnalytics aggregate
export interface BoothAnalytics {
  boothId: string;
  eventId: string;
  exhibitorId: string;
  visits: VisitMetrics;
  engagement: BoothEngagementMetrics;
  leads: LeadMetrics;
  comparison: BenchmarkComparison[];
}

// Report aggregate
export interface Report {
  reportId: string;
  eventId: string;
  requestedBy: string;
  reportType: ReportType;
  parameters: Record<string, unknown>;
  status: ReportStatus;
  outputUrl?: string;
  requestedAt: string;
  completedAt?: string;
}

// Dashboard / Widget
export interface Position { x: number; y: number; }
export interface Size { width: number; height: number; }

export interface DataSourceConfig {
  type: 'DYNAMO' | 'ATHENA' | 'REAL_TIME';
  query?: string;
  metricKey?: string;
  refreshInterval?: number;
}

export interface VisualizationConfig {
  colors?: string[];
  showLegend?: boolean;
  showLabels?: boolean;
  thresholds?: Array<{ value: number; color: string }>;
}

export interface Widget {
  widgetId: string;
  type: WidgetType;
  title: string;
  dataSource: DataSourceConfig;
  visualization: VisualizationConfig;
  position: Position;
  size: Size;
}

export interface DashboardLayout {
  columns: number;
  rows: number;
  widgets: Array<{ widgetId: string; position: Position; size: Size }>;
}

export interface Dashboard {
  dashboardId: string;
  eventId: string;
  ownerId: string;
  name: string;
  widgets: Widget[];
  layout: DashboardLayout;
  refreshInterval: number;
  createdAt: string;
  updatedAt: string;
}

// Shared response helpers
export const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type,Authorization',
};

export function success(data: unknown, statusCode = 200) {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify({ success: true, data }),
  };
}

export function error(message: string, statusCode = 400, details?: unknown) {
  return {
    statusCode,
    headers: CORS_HEADERS,
    body: JSON.stringify({
      success: false,
      error: message,
      ...(details ? { details } : {}),
    }),
  };
}

export function getUserId(
  event: { requestContext?: { authorizer?: { jwt?: { claims?: Record<string, string> } } } }
): string | undefined {
  const claims = event.requestContext?.authorizer?.jwt?.claims;
  return claims?.sub ?? claims?.['cognito:username'];
}


/**
 * Get environment-specific CORS origins
 * @param {string} environment - The environment (dev, test, main, prod)
 * @returns {string[]} Array of allowed origins for the environment
 */
function getEnvironmentSpecificOrigins(environment: string): string[] {
  switch (environment) {
    case "dev":
      return [
        "http://localhost:3000",
        "https://dev.d7lfjl08q2msh.amplifyapp.com",
        "https://dev.dhl46beo5g96k.amplifyapp.com",
        "https://dev.d2735wom8i0r3a.amplifyapp.com"
      ];
    case "test":
      return [
        "http://localhost:3000",
        "https://test.d7lfjl08q2msh.amplifyapp.com",
        "https://test.d2735wom8i0r3a.amplifyapp.com"
      ];
    case "main":
      return [
        "https://test.d1udhu6rlsjknv.amplifyapp.com",
        "https://sosyalgenius.com",
      ];
    case "prod":
      return ["https://sosyalgenius.com"];
    default:
      return [
        "http://localhost:3000",
        "https://test.d2735wom8i0r3a.amplifyapp.com",
        "https://test.d7lfjl08q2msh.amplifyapp.com",
        "https://dev.d2735wom8i0r3a.amplifyapp.com",
        "https://sosyalgenius.com",
      ];
  }
}

/**
 * Get allowed origins for current environment
 * @returns {string[]} Array of allowed origins
 */
function getAllowedOrigins() {
  const environment = process.env.NODE_ENV || process.env.ENVIRONMENT || "dev";
  return getEnvironmentSpecificOrigins(environment);
}

/**
 * Generate CORS headers for response 
 * @param {string} origin - Request origin
 * @returns {Object} CORS headers object
 */
function getCorsHeaders(origin: string): Record<string, string> {
  const allowedOrigins = getAllowedOrigins();
  return {
    "Access-Control-Allow-Origin": allowedOrigins.includes(origin)
      ? origin
      : allowedOrigins[0],
    "Access-Control-Allow-Headers":
      "Content-Type,X-Amz-Date,Authorization,X-Api-Key,X-Amz-Security-Token",
    "Access-Control-Allow-Methods": "OPTIONS,POST,GET,PATCH,DELETE,PUT",
    "Access-Control-Allow-Credentials": "true",
  };
}

module.exports = {
  getEnvironmentSpecificOrigins,
  getAllowedOrigins,
  getCorsHeaders,
};


// Notification Domain — Shared Types
 
// Enumerations
 
export type NotificationChannel = 'EMAIL' | 'SMS' | 'PUSH' | 'IN_APP' | 'SLACK' | 'WEBHOOK';
 
export type NotificationPriority = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
 
export type NotificationStatus =
  | 'PENDING'
  | 'QUEUED'
  | 'SENDING'
  | 'SENT'
  | 'DELIVERED'
  | 'FAILED'
  | 'CANCELLED';
 
export type AttemptStatus =
  | 'PENDING'
  | 'SENT'
  | 'DELIVERED'
  | 'BOUNCED'
  | 'COMPLAINED'
  | 'FAILED'
  | 'SUPPRESSED';
 
export type TemplateStatus = 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
 
export type ScheduleStatus = 'PENDING' | 'ACTIVE' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';
 
export type TriggerType =
  | 'EVENT_BASED'
  | 'SCHEDULE'
  | 'TIME_BEFORE_EVENT'
  | 'TIME_AFTER_ACTION';
 
export type SuppressionReason = 'BOUNCE' | 'COMPLAINT' | 'UNSUBSCRIBE' | 'MANUAL';
 
// Value Objects
export interface Recipient {
  userId: string;
  email?: string;
  phone?: string;
  deviceTokens?: string[];
  locale?: string;
  timezone?: string;
}
 
export interface NotificationContent {
  subject?: string;
  body: string;
  ctaText?: string;
  ctaUrl?: string;
  imageUrl?: string;
}
 
export interface RenderedNotification {
  channel: NotificationChannel;
  subject?: string;
  body: string;
  ctaText?: string;
  ctaUrl?: string;
  imageUrl?: string;
  locale: string;
}
 
export interface ValidationResult {
  valid: boolean;
  errors: string[];
}
 
export interface QuietHours {
  /** 24-hour "HH:mm" e.g. "22:00" */
  start: string;
  /** 24-hour "HH:mm" e.g. "07:00" */
  end: string;
}
 
export interface TriggerConfig {
  type: TriggerType;
  /** ISO datetime or cron expression, depending on type */
  value: string;
  /** Offset in minutes for TIME_BEFORE_EVENT / TIME_AFTER_ACTION */
  offsetMinutes?: number;
}
 
// Preference Entitie
 
export interface ChannelPreference {
  channel: NotificationChannel;
  enabled: boolean;
}
 
export interface CategoryPreference {
  category: string;
  channels: NotificationChannel[];
}
 
// Aggregates
 
/**
 * Notification — core aggregate root.
 * Mirrors the domain model diagram.
 */
export interface Notification {
  notificationId: string;
  userId: string;
  templateId?: string;
  channel: NotificationChannel;
  recipient: Recipient;
  content: NotificationContent;
  priority: NotificationPriority;
  scheduledFor?: string;           // ISO datetime
  status: NotificationStatus;
  attempts: DeliveryAttempt[];
  sentAt?: string;
  deliveredAt?: string;
  readAt?: string;
  createdAt: string;
  updatedAt: string;
}
 
/**
 * NotificationTemplate — reusable template with variable substitution.
 */
export interface NotificationTemplate {
  templateId: string;
  name: string;
  channel: NotificationChannel;
  subject?: string;
  body: string;
  variables: Variable[];
  version: number;
  status: TemplateStatus;
  createdAt: string;
  updatedAt: string;
}
 
/**
 * NotificationPreferences — per-user preferences aggregate.
 */
export interface NotificationPreferences {
  userId: string;
  channels: ChannelPreference[];
  categories: CategoryPreference[];
  quietHours?: QuietHours;
  timezone: string;
  locale?: string;
  firstName?: string;
  lastName?: string;
  displayName?: string;
  createdAt: string;
  updatedAt: string;
}
 
/**
 * ScheduledNotification — manages future or recurring dispatch.
 */
export interface ScheduledNotification {
  scheduleId: string;
  triggerType: TriggerType;
  triggerConfig: TriggerConfig;
  templateId: string;
  recipientQuery: RecipientQuery;
  status: ScheduleStatus;
  createdAt: string;
  updatedAt: string;
}
 
// Entities
/**
 * DeliveryAttempt — tracks each send attempt for a notification.
 */
export interface DeliveryAttempt {
  attemptId: string;
  notificationId: string;
  status: AttemptStatus;
  provider: string;
  providerMessageId?: string;
  errorCode?: string;
  errorMessage?: string;
  attemptedAt: string;
  updatedAt: string;
}
 
/**
 * SuppressionEntry — email/phone addresses that must not be contacted.
 */
export interface SuppressionEntry {
  address: string;           // email or E.164 phone
  channel: NotificationChannel;
  reason: SuppressionReason;
  feedbackId?: string;
  suppressedAt: string;
}
 
export interface Variable {
  name: string;
  required: boolean;
  defaultValue?: string;
  description?: string;
}
 
export interface RecipientQuery {
  /** e.g. "all-attendees", "exhibitors", "speakers", or specific userId array */
  type: 'USER_LIST' | 'SEGMENT' | 'BROADCAST';
  userIds?: string[];
  segmentId?: string;
  filters?: Record<string, string>;
}
 
// Lambda I/O Contracts
/** Input/output for content-personalizer Lambda */
export interface PersonalizeContentInput {
  userId: string;
  templateId: string;
  channel: NotificationChannel;
  rawContent: NotificationContent;
  variables?: Record<string, string>;
  eventContext?: Record<string, unknown>;
}
 
export interface PersonalizeContentOutput {
  userId: string;
  channel: NotificationChannel;
  personalizedContent: NotificationContent;
  personalizationApplied: string[];
  locale: string;
}
 
/** Input/output for quiet-hours-filter Lambda */
export interface QuietHoursFilterInput {
  notificationId: string;
  userId: string;
  channel: NotificationChannel;
  priority: NotificationPriority;
  /** Pre-scheduled ISO datetime — if set, quiet hours check is skipped */
  scheduledFor?: string;
  originalPayload: Record<string, unknown>;
}
 
export interface QuietHoursFilterOutput {
  notificationId: string;
  userId: string;
  action: 'PROCEED' | 'DELAY' | 'SUPPRESS';
  reason: string;
  /** ISO datetime; only present when action === 'DELAY' */
  deliverAt?: string;
}
 
/** Input/output for notification-rules Lambda */
export interface NotificationRulesInput {
  notificationId: string;
  userId: string;
  channel: NotificationChannel;
  priority: NotificationPriority;
  category?: string;
  templateId?: string;
  content: NotificationContent;
  eventContext?: Record<string, unknown>;
}
 
export interface NotificationRulesOutput {
  notificationId: string;
  userId: string;
  decision: 'SEND' | 'SKIP' | 'REDIRECT';
  channel: NotificationChannel;
  reason: string;
  /** Populated when decision === 'REDIRECT' */
  redirectToChannel?: NotificationChannel;
}
 
/** Envelope published to EventBridge / SQS for notification dispatch */
export interface NotificationDispatchPayload {
  notificationId: string;
  userId: string;
  channel: NotificationChannel;
  priority: NotificationPriority;
  recipient: Recipient;
  content: NotificationContent;
  templateId?: string;
  scheduledFor?: string;
  category?: string;
  metadata?: Record<string, string>;
}
 
// SES / Pinpoint Delivery Events
export interface SesDeliveryMessage {
  notificationType: 'Delivery';
  mail: SesMailObject;
  delivery: {
    timestamp: string;
    processingTimeMillis: number;
    recipients: string[];
    smtpResponse: string;
  };
}
 
export interface SesBounceMessage {
  notificationType: 'Bounce';
  mail: SesMailObject;
  bounce: {
    bounceType: 'Permanent' | 'Transient' | 'Undetermined';
    bounceSubType: string;
    bouncedRecipients: SesBouncedRecipient[];
    timestamp: string;
    feedbackId: string;
  };
}
 
export interface SesComplaintMessage {
  notificationType: 'Complaint';
  mail: SesMailObject;
  complaint: {
    complainedRecipients: Array<{ emailAddress: string }>;
    timestamp: string;
    feedbackId: string;
    complaintFeedbackType?: string;
  };
}
 
export type SesNotificationMessage =
  | SesDeliveryMessage
  | SesBounceMessage
  | SesComplaintMessage;
 
export interface SesMailObject {
  messageId: string;
  timestamp: string;
  destination: string[];
  source: string;
  headers?: Array<{ name: string; value: string }>;
}
 
export interface SesBouncedRecipient {
  emailAddress: string;
  action?: string;
  status?: string;
  diagnosticCode?: string;
}
 
export interface PinpointDeliveryMessage {
  eventType:
    | 'sms.SUCCESS'
    | 'sms.FAILURE'
    | 'push.SUCCESS'
    | 'push.FAILURE'
    | '_email.delivered'
    | '_email.hardbounce'
    | '_email.softbounce';
  attributes: {
    message_id: string;
    campaign_id?: string;
    destination_phone_number?: string;
    record_status: string;
    iso_country_code?: string;
    mcc_mnc?: string;
  };
  metrics?: {
    price_in_millicents_usd?: number;
    duration_ms?: number;
  };
}
 
// EventBridge Domain Events
export interface DomainEvent<T = Record<string, unknown>> {
  source: string;
  detailType: string;
  detail: T;
  timestamp: string;
  environment: string;
}
 
export interface NotificationDeliveredEvent {
  notificationId: string;
  userId: string;
  channel: NotificationChannel;
  provider: string;
  providerMessageId?: string;
  deliveredAt: string;
}
 
export interface NotificationBouncedEvent {
  notificationId: string;
  userId: string;
  channel: NotificationChannel;
  provider: string;
  bounceType?: string;
  bounceSubType?: string;
  recipients: string[];
  isPermanent: boolean;
}
 
export interface NotificationComplainedEvent {
  notificationId: string;
  userId: string;
  channel: NotificationChannel;
  feedbackType?: string;
  recipients: string[];
}
 
export interface NotificationFailedEvent {
  notificationId: string;
  userId: string;
  channel: NotificationChannel;
  provider: string;
  errorCode?: string;
  errorMessage?: string;
}
 