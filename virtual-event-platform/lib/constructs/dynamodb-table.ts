import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export type Environment = 'development' | 'staging' | 'production';

export interface GSIConfig {
  indexName: string;
  partitionKey: dynamodb.Attribute;
  sortKey?: dynamodb.Attribute;
  projectionType?: dynamodb.ProjectionType;
}

export interface SSMConfig {
  basePath: string;
  tableName?: boolean;
  tableArn?: boolean;
  streamArn?: boolean;
}

export interface DynamoDBTableProps {
  environment: Environment;
  tableSuffix: string;
  partitionKey: dynamodb.Attribute;
  sortKey?: dynamodb.Attribute;
  stream?: dynamodb.StreamViewType;
  timeToLiveAttribute?: string;
  pointInTimeRecovery?: boolean;
  globalSecondaryIndexes?: GSIConfig[];
  ssmParameters?: SSMConfig;
  removalPolicy?: cdk.RemovalPolicy;
}

export class DynamoDBTable extends Construct {
  public readonly table: dynamodb.Table;

  constructor(scope: Construct, id: string, props: DynamoDBTableProps) {
    super(scope, id);

    const tableName = `vem-${props.environment}-${props.tableSuffix}`;

    const removalPolicy =
      props.removalPolicy ??
      (props.environment === 'production'
        ? cdk.RemovalPolicy.RETAIN
        : cdk.RemovalPolicy.DESTROY);

    this.table = new dynamodb.Table(this, 'Table', {
      tableName,
      partitionKey: props.partitionKey,
      sortKey: props.sortKey,
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.DEFAULT,
      pointInTimeRecovery: props.pointInTimeRecovery ?? false,
      stream: props.stream,
      removalPolicy,
      timeToLiveAttribute: props.timeToLiveAttribute,
    });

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