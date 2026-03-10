// lib/stacks/analytics-stack.ts
import * as cdk from "aws-cdk-lib";
import * as kinesis from "aws-cdk-lib/aws-kinesis";
import * as firehose from "aws-cdk-lib/aws-kinesisfirehose";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as glue from "aws-cdk-lib/aws-glue";
import * as athena from "aws-cdk-lib/aws-athena";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as lambdaNodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as lambdaEventSources from "aws-cdk-lib/aws-lambda-event-sources";
import * as iam from "aws-cdk-lib/aws-iam";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as kms from "aws-cdk-lib/aws-kms";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as logs from "aws-cdk-lib/aws-logs";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import { Construct } from "constructs";
import * as path from "path";

export interface AnalyticsStackProps extends cdk.StackProps {
  environment: "development" | "staging" | "production";
  encryptionKey: kms.IKey;
  domainEventBus: events.IEventBus;
  mainTable: dynamodb.ITable;
}

export class AnalyticsStack extends cdk.Stack {
  public readonly analyticsStream: kinesis.Stream;
  public readonly dataLakeBucket: s3.Bucket;

  constructor(scope: Construct, id: string, props: AnalyticsStackProps) {
    super(scope, id, props);

    // ==========================================
    // DATA LAKE S3 BUCKET
    // ==========================================

    this.dataLakeBucket = new s3.Bucket(this, "DataLakeBucket", {
      bucketName: `vem-${props.environment}-data-lake-${this.account}`,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: props.encryptionKey,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: false,
      lifecycleRules: [
        {
          id: "TransitionToIA",
          prefix: "raw/",
          transitions: [
            {
              storageClass: s3.StorageClass.INFREQUENT_ACCESS,
              transitionAfter: cdk.Duration.days(90),
            },
            {
              storageClass: s3.StorageClass.GLACIER,
              transitionAfter: cdk.Duration.days(180),
            },
          ],
        },
        {
          id: "ProcessedRetention",
          prefix: "processed/",
          expiration: cdk.Duration.days(730), // 2 years
        },
      ],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Athena query results bucket
    const athenaResultsBucket = new s3.Bucket(this, "AthenaResultsBucket", {
      bucketName: `vem-${props.environment}-athena-results-${this.account}`,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: props.encryptionKey,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      lifecycleRules: [
        {
          expiration: cdk.Duration.days(30),
        },
      ],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // ==========================================
    // KINESIS DATA STREAM
    // ==========================================

    this.analyticsStream = new kinesis.Stream(this, "AnalyticsStream", {
      streamName: `vem-${props.environment}-analytics`,
      shardCount: props.environment === "production" ? 4 : 1,
      retentionPeriod: cdk.Duration.days(7),
      encryption: kinesis.StreamEncryption.KMS,
      encryptionKey: props.encryptionKey,
      streamMode: kinesis.StreamMode.ON_DEMAND,
    });

    // ==========================================
    // KINESIS FIREHOSE TO S3
    // ==========================================

    // Firehose role
    const firehoseRole = new iam.Role(this, "FirehoseRole", {
      assumedBy: new iam.ServicePrincipal("firehose.amazonaws.com"),
    });

    this.dataLakeBucket.grantReadWrite(firehoseRole);
    this.analyticsStream.grantRead(firehoseRole);
    props.encryptionKey.grantEncryptDecrypt(firehoseRole);

    // Firehose log group
    const firehoseLogGroup = new logs.LogGroup(this, "FirehoseLogGroup", {
      logGroupName: `/vem/${props.environment}/firehose`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const firehoseLogStream = new logs.LogStream(this, "FirehoseLogStream", {
      logGroup: firehoseLogGroup,
      logStreamName: "delivery",
    });

    // Firehose Delivery Stream
    const deliveryStream = new firehose.CfnDeliveryStream(
      this,
      "AnalyticsDeliveryStream",
      {
        deliveryStreamName: `vem-${props.environment}-analytics-delivery`,
        deliveryStreamType: "KinesisStreamAsSource",
        kinesisStreamSourceConfiguration: {
          kinesisStreamArn: this.analyticsStream.streamArn,
          roleArn: firehoseRole.roleArn,
        },
        extendedS3DestinationConfiguration: {
          bucketArn: this.dataLakeBucket.bucketArn,
          roleArn: firehoseRole.roleArn,
          prefix:
            "raw/events/year=!{timestamp:yyyy}/month=!{timestamp:MM}/day=!{timestamp:dd}/",
          errorOutputPrefix:
            "errors/!{firehose:error-output-type}/year=!{timestamp:yyyy}/month=!{timestamp:MM}/day=!{timestamp:dd}/",
          bufferingHints: {
            sizeInMBs: 128,
            intervalInSeconds: 300,
          },
          compressionFormat: "GZIP",
          cloudWatchLoggingOptions: {
            enabled: true,
            logGroupName: firehoseLogGroup.logGroupName,
            logStreamName: firehoseLogStream.logStreamName,
          },
          dataFormatConversionConfiguration: {
            enabled: true,
            inputFormatConfiguration: {
              deserializer: {
                openXJsonSerDe: {},
              },
            },
            outputFormatConfiguration: {
              serializer: {
                parquetSerDe: {
                  compression: "SNAPPY",
                },
              },
            },
            schemaConfiguration: {
              databaseName: `vem_${props.environment}_analytics`,
              tableName: "events",
              roleArn: firehoseRole.roleArn,
              catalogId: this.account,
              region: this.region,
            },
          },
        },
      },
    );

    // ==========================================
    // GLUE DATABASE AND TABLES
    // ==========================================

    const glueDatabase = new glue.CfnDatabase(this, "GlueDatabase", {
      catalogId: this.account,
      databaseInput: {
        name: `vem_${props.environment}_analytics`,
        description: "Analytics database for Virtual Events Platform",
      },
    });

    // Events table
    const eventsTable = new glue.CfnTable(this, "EventsTable", {
      catalogId: this.account,
      databaseName: glueDatabase.ref,
      tableInput: {
        name: "events",
        description: "Domain events from the platform",
        tableType: "EXTERNAL_TABLE",
        parameters: {
          classification: "parquet",
          compressionType: "snappy",
        },
        storageDescriptor: {
          location: `s3://${this.dataLakeBucket.bucketName}/raw/events/`,
          inputFormat:
            "org.apache.hadoop.hive.ql.io.parquet.MapredParquetInputFormat",
          outputFormat:
            "org.apache.hadoop.hive.ql.io.parquet.MapredParquetOutputFormat",
          serdeInfo: {
            serializationLibrary:
              "org.apache.hadoop.hive.ql.io.parquet.serde.ParquetHiveSerDe",
          },
          columns: [
            { name: "event_id", type: "string" },
            { name: "event_type", type: "string" },
            { name: "source", type: "string" },
            { name: "timestamp", type: "timestamp" },
            { name: "user_id", type: "string" },
            { name: "event_context_id", type: "string" },
            { name: "session_id", type: "string" },
            { name: "booth_id", type: "string" },
            { name: "detail", type: "string" },
            { name: "metadata", type: "map<string,string>" },
          ],
        },
        partitionKeys: [
          { name: "year", type: "string" },
          { name: "month", type: "string" },
          { name: "day", type: "string" },
        ],
      },
    });

    // ==========================================
    // ATHENA WORKGROUP
    // ==========================================

    const athenaWorkgroup = new athena.CfnWorkGroup(this, "AthenaWorkgroup", {
      name: `vem-${props.environment}-analytics`,
      description: "Workgroup for VEM analytics queries",
      state: "ENABLED",
      workGroupConfiguration: {
        resultConfiguration: {
          outputLocation: `s3://${athenaResultsBucket.bucketName}/results/`,
          encryptionConfiguration: {
            encryptionOption: "SSE_KMS",
            kmsKey: props.encryptionKey.keyArn,
          },
        },
        enforceWorkGroupConfiguration: true,
        publishCloudWatchMetricsEnabled: true,
        bytesScannedCutoffPerQuery: 10737418240, // 10 GB limit
        engineVersion: {
          selectedEngineVersion: "Athena engine version 3",
        },
      },
    });

    // ==========================================
    // REAL-TIME AGGREGATION LAMBDA
    // ==========================================

    const realTimeAggregationLambda = new lambdaNodejs.NodejsFunction(
      this,
      "RealTimeAggregationLambda",
      {
        runtime: lambda.Runtime.NODEJS_20_X,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/analytics/real-time-aggregation.ts",
        ),
        functionName: `vem-${props.environment}-realtime-aggregation`,
        timeout: cdk.Duration.minutes(1),
        memorySize: 1024,
        environment: {
          ENVIRONMENT: props.environment,
          MAIN_TABLE_NAME: props.mainTable.tableName,
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );

    props.mainTable.grantReadWriteData(realTimeAggregationLambda);

    // Process Kinesis stream for real-time aggregation
    realTimeAggregationLambda.addEventSource(
      new lambdaEventSources.KinesisEventSource(this.analyticsStream, {
        batchSize: 100,
        maxBatchingWindow: cdk.Duration.seconds(10),
        startingPosition: lambda.StartingPosition.TRIM_HORIZON,
        retryAttempts: 3,
        bisectBatchOnError: true,
        reportBatchItemFailures: true,
      }),
    );

    // ==========================================
    // SSM PARAMETERS
    // ==========================================

    new ssm.StringParameter(this, "AnalyticsStreamNameParam", {
      parameterName: `/vem/${props.environment}/analytics-stream-name`,
      stringValue: this.analyticsStream.streamName,
    });

    new ssm.StringParameter(this, "DataLakeBucketNameParam", {
      parameterName: `/vem/${props.environment}/data-lake-bucket-name`,
      stringValue: this.dataLakeBucket.bucketName,
    });

    new ssm.StringParameter(this, "AthenaWorkgroupNameParam", {
      parameterName: `/vem/${props.environment}/athena-workgroup-name`,
      stringValue: athenaWorkgroup.name,
    });

    new ssm.StringParameter(this, "GlueDatabaseNameParam", {
      parameterName: `/vem/${props.environment}/glue-database-name`,
      stringValue: glueDatabase.ref,
    });

    // ==========================================
    // OUTPUTS
    // ==========================================

    new cdk.CfnOutput(this, "AnalyticsStreamName", {
      value: this.analyticsStream.streamName,
    });

    new cdk.CfnOutput(this, "DataLakeBucketName", {
      value: this.dataLakeBucket.bucketName,
    });

    new cdk.CfnOutput(this, "AthenaWorkgroupName", {
      value: athenaWorkgroup.name,
    });
  }
}