#!/usr/bin/env node

import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { AuthStack } from '../lib/stacks/auth-stack';

const app = new cdk.App();

// Environment configuration
const environment = (app.node.tryGetContext('environment') as string) || 'development';
const domainName = app.node.tryGetContext('domainName') || 'virtualexpo.example.com';

// Validate environment
const validEnvironments = ['development', 'staging', 'production'];
if (!validEnvironments.includes(environment)) {
  throw new Error(
    `Invalid environment: ${environment}. Must be one of: ${validEnvironments.join(', ')}`
  );
}

// AWS Account and Region
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT || process.env.AWS_ACCOUNT_ID,
  region: process.env.CDK_DEFAULT_REGION || 'us-east-1',
};

console.log(`Deploying Auth Stack to ${environment} environment`);
console.log(`Account: ${env.account}, Region: ${env.region}`);

const authStack = new AuthStack(app, `VEM-${environment}-Auth`, {
  env,
  environment: environment as 'development' | 'staging' | 'production',
  domainPrefix: `vem-${environment}`,
  callbackUrls:
    environment === 'production'
      ? [`https://${domainName}/auth/callback`]
      : [
          'http://localhost:3000/auth/callback',
          `https://${environment}.${domainName}/auth/callback`,
        ],
  logoutUrls:
    environment === 'production'
      ? [`https://${domainName}`]
      : ['http://localhost:3000', `https://${environment}.${domainName}`],
  description: 'Authentication: Cognito User Pool and Identity Pool',
});

void authStack;
