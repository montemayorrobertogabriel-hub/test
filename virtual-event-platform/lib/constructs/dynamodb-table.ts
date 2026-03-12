// lib/constructs/dynamodb-table.ts
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

// ─── Types ───────────────────────────────────────────────────────────

export type Environment = 'development' | 'staging' | 'production';

export interface GSIConfig {
  indexName: string;
  partitionKey: dynamodb.Attribute;
  sortKey?: dynamodb.Attribute;
  projectionType?: dynamodb.ProjectionType;
}

export interface SSMConfig {
  /** Base path for SSM parameters, e.g. `/vem/development` */
  basePath: string;
  /** Publish table name to SSM */
  tableName?: boolean;
  /** Publish table ARN to SSM */
  tableArn?: boolean;
  /** Publish stream ARN to SSM (requires stream to be enabled) */
  streamArn?: boolean;
}

export interface DynamoDBTableProps {
  /** Environment name used for naming and removal policy */
  environment: Environment;

  /** Table name suffix — final name will be `vem-{environment}-{tableSuffix}` */
  tableSuffix: string;

  /** Partition key definition */
  partitionKey: dynamodb.Attribute;

  /** Sort key definition (optional) */
  sortKey?: dynamodb.Attribute;

  /** KMS encryption key */
  encryptionKey: kms.IKey;

  /** DynamoDB stream view type (optional — no stream if omitted) */
  stream?: dynamodb.StreamViewType;

  /** TTL attribute name (optional — no TTL if omitted) */
  timeToLiveAttribute?: string;

  /** Point-in-time recovery (default: false) */
  pointInTimeRecovery?: boolean;

  /** GSI definitions (optional) */
  globalSecondaryIndexes?: GSIConfig[];

  /** SSM parameter publishing config (optional) */
  ssmParameters?: SSMConfig;

  /** Override removal policy (default: RETAIN for production, DESTROY otherwise) */
  removalPolicy?: cdk.RemovalPolicy;
}

// ─── Construct ───────────────────────────────────────────────────────

export class DynamoDBTable extends Construct {
  public readonly table: dynamodb.Table;

  constructor(scope: Construct, id: string, props: DynamoDBTableProps) {
    super(scope, id);

    const tableName = `vem-${props.environment}-${props.tableSuffix}`;

    // Determine removal policy
    const removalPolicy =
      props.removalPolicy ??
      (props.environment === 'production'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY);

    // ── Create Table ──────────────────────────────────────────────

    this.table = new dynamodb.Table(this, 'Table', {
      tableName,
      partitionKey: props.partitionKey,
      sortKey: props.sortKey,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: props.encryptionKey,
      pointInTimeRecovery: props.pointInTimeRecovery ?? false,
      stream: props.stream,
      removalPolicy,
      timeToLiveAttribute: props.timeToLiveAttribute,
    });

    // ── Add GSIs ──────────────────────────────────────────────────

    if (props.globalSecondaryIndexes) {
      for (const gsi of props.globalSecondaryIndexes) {
        this.table.addGlobalSecondaryIndex({
          indexName: gsi.indexName,
          partitionKey: gsi.partitionKey,
          sortKey: gsi.sortKey,
          projectionType: gsi.projectionType ?? dynamodb.ProjectionType.ALL,
        });
      }
    }

    // ── SSM Parameters ────────────────────────────────────────────

    if (props.ssmParameters) {
      const basePath = props.ssmParameters.basePath;

      if (props.ssmParameters.tableName !== false) {
        new ssm.StringParameter(this, 'TableNameParam', {
          parameterName: `${basePath}/${props.tableSuffix}-table-name`,
          stringValue: this.table.tableName,
        });
      }

      if (props.ssmParameters.tableArn) {
        new ssm.StringParameter(this, 'TableArnParam', {
          parameterName: `${basePath}/${props.tableSuffix}-table-arn`,
          stringValue: this.table.tableArn,
        });
      }

      if (props.ssmParameters.streamArn && this.table.tableStreamArn) {
        new ssm.StringParameter(this, 'StreamArnParam', {
          parameterName: `${basePath}/${props.tableSuffix}-stream-arn`,
          stringValue: this.table.tableStreamArn,
        });
      }
    }

    // ── CloudFormation Outputs ────────────────────────────────────

    new cdk.CfnOutput(this, 'TableName', {
      value: this.table.tableName,
      description: `DynamoDB table name for ${props.tableSuffix}`,
    });

    if (this.table.tableStreamArn) {
      new cdk.CfnOutput(this, 'TableStreamArn', {
        value: this.table.tableStreamArn,
        description: `DynamoDB stream ARN for ${props.tableSuffix}`,
      });
    }
  }
}