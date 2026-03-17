// lib/stacks/data-stack.ts
import * as cdk from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as kms from "aws-cdk-lib/aws-kms";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";

export interface DataStackProps extends cdk.StackProps {
  environment: "development" | "staging" | "production";
  encryptionKey: kms.IKey;
}

export class DataStack extends cdk.Stack {
  public readonly mainTable: dynamodb.Table;
  public readonly analyticsTable: dynamodb.Table;
  public readonly connectionsTable: dynamodb.Table;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);

    // Main Single-Table Design for all domains
    this.mainTable = new dynamodb.Table(this, "MainTable", {
      tableName: `vem-${props.environment}-main`,
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: props.encryptionKey,
      pointInTimeRecovery: true,
      stream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      removalPolicy:
        props.environment === "production" ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
      timeToLiveAttribute: "TTL",
    });

    // GSI1: Inverted index for querying by related entity
    this.mainTable.addGlobalSecondaryIndex({
      indexName: "GSI1",
      partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI1SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // GSI2: Type-based access pattern
    this.mainTable.addGlobalSecondaryIndex({
      indexName: "GSI2",
      partitionKey: { name: "GSI2PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI2SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // GSI3: Status-based queries (e.g., pending orders, active sessions)
    this.mainTable.addGlobalSecondaryIndex({
      indexName: "GSI3",
      partitionKey: { name: "GSI3PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI3SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.KEYS_ONLY,
    });

    this.mainTable.addGlobalSecondaryIndex({
      indexName: "GSI4",
      partitionKey: { name: "GSI4PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI4SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.mainTable.addGlobalSecondaryIndex({
      indexName: "GSI5",
      partitionKey: { name: "GSI5PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI5SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.mainTable.addGlobalSecondaryIndex({
      indexName: "GSI6",
      partitionKey: { name: "GSI6PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "GSI6SK", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Analytics Table (high-write for real-time metrics)
    this.analyticsTable = new dynamodb.Table(this, "AnalyticsTable", {
      tableName: `vem-${props.environment}-analytics`,
      partitionKey: { name: "PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "SK", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: props.encryptionKey,
      stream: dynamodb.StreamViewType.NEW_IMAGE,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      timeToLiveAttribute: "TTL",
    });

    // Add GSI for time-range queries
    this.analyticsTable.addGlobalSecondaryIndex({
      indexName: "GSI1",
      partitionKey: { name: "GSI1PK", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "timestamp", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // WebSocket Connections Table (for AppSync/API Gateway WebSocket)
    this.connectionsTable = new dynamodb.Table(this, "ConnectionsTable", {
      tableName: `vem-${props.environment}-connections`,
      partitionKey: {
        name: "connectionId",
        type: dynamodb.AttributeType.STRING,
      },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: props.encryptionKey,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      timeToLiveAttribute: "TTL",
    });

    // GSI for querying connections by user
    this.connectionsTable.addGlobalSecondaryIndex({
      indexName: "ByUserId",
      partitionKey: { name: "userId", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // GSI for querying connections by room
    this.connectionsTable.addGlobalSecondaryIndex({
      indexName: "ByRoomId",
      partitionKey: { name: "roomId", type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // SSM Parameters
    new ssm.StringParameter(this, "MainTableNameParam", {
      parameterName: `/vem/${props.environment}/main-table-name`,
      stringValue: this.mainTable.tableName,
    });

    new ssm.StringParameter(this, "MainTableArnParam", {
      parameterName: `/vem/${props.environment}/main-table-arn`,
      stringValue: this.mainTable.tableArn,
    });

    new ssm.StringParameter(this, "MainTableStreamArnParam", {
      parameterName: `/vem/${props.environment}/main-table-stream-arn`,
      stringValue: this.mainTable.tableStreamArn!,
    });

    // Outputs
    new cdk.CfnOutput(this, "MainTableName", {
      value: this.mainTable.tableName,
    });

    new cdk.CfnOutput(this, "MainTableStreamArn", {
      value: this.mainTable.tableStreamArn!,
    });
  }
}
