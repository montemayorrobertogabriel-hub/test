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