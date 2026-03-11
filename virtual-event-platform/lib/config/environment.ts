// lib/config/environments.ts

export type Environment = 'development' | 'staging' | 'production';

export interface EnvironmentConfig {
  environment: Environment;
  domainName: string;
  certificateArn?: string;

  // Feature flags
  features: {
    aiMatchmaking: boolean;
    liveStreaming: boolean;
    videoMeetings: boolean;
    advancedAnalytics: boolean;
  };

  // Scaling configuration
  scaling: {
    dynamoDbOnDemand: boolean;
    lambdaProvisionedConcurrency: number;
    kinesisShardCount: number;
  };

  // Security configuration
  security: {
    wafEnabled: boolean;
    requireMfa: boolean;
    sessionDurationHours: number;
  };

  // Cost controls
  costs: {
    cloudFrontPriceClass: 'PriceClass_100' | 'PriceClass_200' | 'PriceClass_All';
    logRetentionDays: number;
    dataRetentionDays: number;
  };
}

export const environments: Record<Environment, EnvironmentConfig> = {
  development: {
    environment: 'development',
    domainName: 'dev.virtualexpo.example.com',
    features: {
      aiMatchmaking: true,
      liveStreaming: true,
      videoMeetings: true,
      advancedAnalytics: false,
    },
    scaling: {
      dynamoDbOnDemand: true,
      lambdaProvisionedConcurrency: 0,
      kinesisShardCount: 1,
    },
    security: {
      wafEnabled: false,
      requireMfa: false,
      sessionDurationHours: 24,
    },
    costs: {
      cloudFrontPriceClass: 'PriceClass_100',
      logRetentionDays: 7,
      dataRetentionDays: 30,
    },
  },

  staging: {
    environment: 'staging',
    domainName: 'staging.virtualexpo.example.com',
    features: {
      aiMatchmaking: true,
      liveStreaming: true,
      videoMeetings: true,
      advancedAnalytics: true,
    },
    scaling: {
      dynamoDbOnDemand: true,
      lambdaProvisionedConcurrency: 0,
      kinesisShardCount: 2,
    },
    security: {
      wafEnabled: true,
      requireMfa: false,
      sessionDurationHours: 12,
    },
    costs: {
      cloudFrontPriceClass: 'PriceClass_100',
      logRetentionDays: 14,
      dataRetentionDays: 60,
    },
  },

  production: {
    environment: 'production',
    domainName: 'virtualexpo.example.com',
    certificateArn: 'arn:aws:acm:us-east-1:ACCOUNT:certificate/CERT_ID',
    features: {
      aiMatchmaking: true,
      liveStreaming: true,
      videoMeetings: true,
      advancedAnalytics: true,
    },
    scaling: {
      dynamoDbOnDemand: true,
      lambdaProvisionedConcurrency: 5,
      kinesisShardCount: 4,
    },
    security: {
      wafEnabled: true,
      requireMfa: true,
      sessionDurationHours: 8,
    },
    costs: {
      cloudFrontPriceClass: 'PriceClass_All',
      logRetentionDays: 365,
      dataRetentionDays: 730,
    },
  },
};

export function getEnvironmentConfig(env: string): EnvironmentConfig {
  if (!(env in environments)) {
    throw new Error(
      `Unknown environment: ${env}. Valid environments: ${Object.keys(environments).join(', ')}`
    );
  }

  return environments[env as Environment];
}