#!/usr/bin/env node

import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { AuthStack } from "../lib/stacks/auth-stack";
import { ApiStack } from "../lib/stacks/api-stack";
import { DataStack } from "../lib/stacks/data-stack";
import { CoreStack } from "../lib/stacks/core-stack";
import { EventsStack } from "../lib/stacks/events-stack";
import { SponsorsStack } from "../lib/stacks/sponsors-stack";

const app = new cdk.App();

// Environment configuration
const environment = (app.node.tryGetContext("environment") as string) || "development";
const domainName = app.node.tryGetContext("domainName") || "virtualexpo.example.com";

// Validate environment
const validEnvironments = ["development", "staging", "production"];
if (!validEnvironments.includes(environment)) {
  throw new Error(
    `Invalid environment: ${environment}. Must be one of: ${validEnvironments.join(", ")}`
  );
}

// AWS Account and Region
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT || process.env.AWS_ACCOUNT_ID,
  region: process.env.CDK_DEFAULT_REGION || "us-east-1",
};

console.log(`Deploying Auth Stack to ${environment} environment`);
console.log(`Account: ${env.account}, Region: ${env.region}`);

// Tags applied to all resources
const tags = {
  Environment: environment,
  Project: "VirtualEventsManagement",
  ManagedBy: "CDK",
  CostCenter: "Engineering",
};

// 1. Core Stack - S3 buckets, CloudFront, WAF, KMS
const coreStack = new CoreStack(app, `VEM-${environment}-Core`, {
  env,
  environment: environment as "development" | "staging" | "production",
  domainName,
  description: "Core infrastructure: S3, CloudFront, WAF, KMS encryption",
  tags,
});

// 2. Data Stack - DynamoDB tables
const dataStack = new DataStack(app, `VEM-${environment}-Data`, {
  env,
  environment: environment as "development" | "staging" | "production",
  encryptionKey: coreStack.encryptionKey,
  description: "Data layer: DynamoDB single-table design",
  tags,
});
dataStack.addDependency(coreStack);

// 4. Events Stack - EventBridge, SQS, SNS
const eventsStack = new EventsStack(app, `VEM-${environment}-Events`, {
  env,
  environment: environment as "development" | "staging" | "production",
  mainTableStreamArn: dataStack.mainTable.tableStreamArn!,
  mainTableName: dataStack.mainTable.tableName,
  mainTable: dataStack.mainTable,
  description: "Event-driven architecture: EventBridge, SQS, SNS",
  tags,
});
eventsStack.addDependency(dataStack);

const authStack = new AuthStack(app, `VEM-${environment}-Auth`, {
  env,
  environment: environment as "development" | "staging" | "production",
  domainPrefix: `vem-${environment}`,
  callbackUrls:
    environment === "production"
      ? [`https://${domainName}/auth/callback`]
      : [
          "http://localhost:3000/auth/callback",
          `https://${environment}.${domainName}/auth/callback`,
        ],
  logoutUrls:
    environment === "production"
      ? [`https://${domainName}`]
      : ["http://localhost:3000", `https://${environment}.${domainName}`],
  description: "Authentication: Cognito User Pool and Identity Pool",
});

void authStack;

// 5. API Stack - API Gateway, Lambda handlers
const apiStack = new ApiStack(app, `VEM-${environment}-API`, {
  env,
  environment: environment as "development" | "staging" | "production",
  userPool: authStack.userPool,
  mainTable: dataStack.mainTable,
  domainEventBus: eventsStack.domainEventBus,
  description: "API layer: API Gateway HTTP API and Lambda functions",
  tags,
});
apiStack.addDependency(authStack);
apiStack.addDependency(eventsStack);

// 6. Sponsors Stack
const sponsorsStack = new SponsorsStack(app, `VEM-${environment}-Sponsors`, {
  env,
  environment: environment as "development" | "staging" | "production",
  mainTable: dataStack.mainTable,
  domainEventBus: eventsStack.domainEventBus,
  uploadsBucket: coreStack.uploadsBucket,
  encryptionKey: coreStack.encryptionKey,
  description: "Sponsor domain: aggregates, packages, assets, placements, analytics",
  tags,
});
sponsorsStack.addDependency(dataStack);
sponsorsStack.addDependency(eventsStack);
sponsorsStack.addDependency(coreStack);
