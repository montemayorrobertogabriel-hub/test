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
import * as sqs from "aws-cdk-lib/aws-sqs";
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

    // COST-ALLOCATION TAGS
    cdk.Tags.of(this).add("Project", "VEM");
    cdk.Tags.of(this).add("Environment", props.environment);
    cdk.Tags.of(this).add("Owner", "platform-team");

    // DATA LAKE S3 BUCKET
    this.dataLakeBucket = new s3.Bucket(this, "DataLakeBucket", {
      bucketName: `vem-s3-data-lake-${props.environment}-${this.account}`,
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

    // ATHENA RESULTS BUCKET
    const athenaResultsBucket = new s3.Bucket(this, "AthenaResultsBucket", {
      bucketName: `vem-s3-athena-results-${props.environment}-${this.account}`,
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

    // KINESIS DATA STREAM
    this.analyticsStream = new kinesis.Stream(this, "AnalyticsStream", {
      streamName: `vem-analytics-stream-${props.environment}`,
      retentionPeriod: cdk.Duration.days(7),
      encryption: kinesis.StreamEncryption.KMS,
      encryptionKey: props.encryptionKey,
      streamMode: kinesis.StreamMode.ON_DEMAND,
    });

    // KINESIS FIREHOSE ROLE
    const firehoseRole = new iam.Role(this, "FirehoseRole", {
      roleName: `vem-role-firehose-${props.environment}`,
      assumedBy: new iam.ServicePrincipal("firehose.amazonaws.com"),
    });

    this.dataLakeBucket.grantReadWrite(firehoseRole);
    this.analyticsStream.grantRead(firehoseRole);
    props.encryptionKey.grantEncryptDecrypt(firehoseRole);

    // FIREHOSE LOG GROUP
    const firehoseLogGroup = new logs.LogGroup(this, "FirehoseLogGroup", {
      logGroupName: `/vem/logs/firehose-${props.environment}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const firehoseLogStream = new logs.LogStream(this, "FirehoseLogStream", {
      logGroup: firehoseLogGroup,
      logStreamName: "delivery",
    });

    // KINESIS FIREHOSE TO S3
    const _deliveryStream = new firehose.CfnDeliveryStream(
      this,
      "AnalyticsDeliveryStream",
      {
        deliveryStreamName: `vem-firehose-analytics-${props.environment}`,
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

    // GLUE DATABASE AND TABLES
    const glueDatabase = new glue.CfnDatabase(this, "GlueDatabase", {
      catalogId: this.account,
      databaseInput: {
        name: `vem_${props.environment}_analytics`,
        description: "Analytics database for Virtual Events Platform",
      },
    });

    const _eventsTable = new glue.CfnTable(this, "EventsTable", {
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

    // ATHENA WORKGROUP
    const athenaWorkgroup = new athena.CfnWorkGroup(this, "AthenaWorkgroup", {
      name: `vem-athena-analytics-${props.environment}`,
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
        bytesScannedCutoffPerQuery: 10737418240, // 10 GB limit per query
        engineVersion: {
          selectedEngineVersion: "Athena engine version 3",
        },
      },
    });

    // EVENT INGESTION LAMBDA
    const eventIngestionDLQ = new sqs.Queue(this, "EventIngestionDLQ", {
      queueName: `vem-event-ingestion-dlq-${props.environment}`,
      encryptionMasterKey: props.encryptionKey,
    });

    const eventIngestionLambda = new lambdaNodejs.NodejsFunction(
      this,
      "EventIngestionLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/analytics/event-ingestion.ts",
        ),
        functionName: `vem-event-ingestion-lambda-${props.environment}`,
        timeout: cdk.Duration.seconds(30),
        memorySize: 512,
        tracing: lambda.Tracing.ACTIVE,
        logRetention: logs.RetentionDays.ONE_MONTH,
        deadLetterQueue: eventIngestionDLQ,
        environment: {
          ENVIRONMENT: props.environment,
          KINESIS_STREAM_NAME: this.analyticsStream.streamName,
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );

    this.analyticsStream.grantWrite(eventIngestionLambda);

    new events.Rule(this, "IngestAllEventsRule", {
      eventBus: props.domainEventBus,
      ruleName: `vem-ingest-all-events-rule-${props.environment}`,
      eventPattern: {
        source: ["vem."],
      },
      targets: [new targets.LambdaFunction(eventIngestionLambda)],
    });

    // REAL-TIME AGGREGATION LAMBDA
    // Reads from Kinesis and writes aggregated counters to DynamoDB.
    const realTimeAggregationDLQ = new sqs.Queue(
      this,
      "RealTimeAggregationDLQ",
      {
        queueName: `vem-realtime-aggregation-dlq-${props.environment}`,
        encryptionMasterKey: props.encryptionKey,
      },
    );

    const realTimeAggregationLambda = new lambdaNodejs.NodejsFunction(
      this,
      "RealTimeAggregationLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/analytics/real-time-aggregation.ts",
        ),
        functionName: `vem-realtime-aggregation-lambda-${props.environment}`,
        timeout: cdk.Duration.minutes(1),
        memorySize: 1024,
        tracing: lambda.Tracing.ACTIVE,
        logRetention: logs.RetentionDays.ONE_MONTH,
        deadLetterQueue: realTimeAggregationDLQ,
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

    // Least-privilege: aggregation only writes counters — no read access needed.
    props.mainTable.grantWriteData(realTimeAggregationLambda);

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

    // SCHEDULED AGGREGATION LAMBDA
    // Reads from S3/Athena and writes hourly aggregates back to DynamoDB.
    const scheduledAggregationDLQ = new sqs.Queue(
      this,
      "ScheduledAggregationDLQ",
      {
        queueName: `vem-scheduled-aggregation-dlq-${props.environment}`,
        encryptionMasterKey: props.encryptionKey,
      },
    );

    const scheduledAggregationLambda = new lambdaNodejs.NodejsFunction(
      this,
      "ScheduledAggregationLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/analytics/scheduled-aggregation.ts",
        ),
        functionName: `vem-scheduled-aggregation-lambda-${props.environment}`,
        timeout: cdk.Duration.minutes(5),
        memorySize: 1024,
        tracing: lambda.Tracing.ACTIVE,
        logRetention: logs.RetentionDays.ONE_MONTH,
        deadLetterQueue: scheduledAggregationDLQ,
        environment: {
          ENVIRONMENT: props.environment,
          MAIN_TABLE_NAME: props.mainTable.tableName,
          DATA_LAKE_BUCKET: this.dataLakeBucket.bucketName,
          ATHENA_WORKGROUP: athenaWorkgroup.name,
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );

    props.mainTable.grantReadWriteData(scheduledAggregationLambda);
    this.dataLakeBucket.grantRead(scheduledAggregationLambda);
    athenaResultsBucket.grantReadWrite(scheduledAggregationLambda);

    scheduledAggregationLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "athena:StartQueryExecution",
          "athena:GetQueryExecution",
          "athena:GetQueryResults",
          "athena:StopQueryExecution",
        ],
        resources: [
          `arn:aws:athena:${this.region}:${this.account}:workgroup/${athenaWorkgroup.name}`,
        ],
      }),
    );

    scheduledAggregationLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "glue:GetTable",
          "glue:GetPartitions",
          "glue:BatchCreatePartition",
        ],
        resources: [
          `arn:aws:glue:${this.region}:${this.account}:catalog`,
          `arn:aws:glue:${this.region}:${this.account}:database/${glueDatabase.ref}`,
          `arn:aws:glue:${this.region}:${this.account}:table/${glueDatabase.ref}/*`,
        ],
      }),
    );

    new events.Rule(this, "HourlyAggregationRule", {
      ruleName: `vem-hourly-aggregation-rule-${props.environment}`,
      schedule: events.Schedule.rate(cdk.Duration.hours(1)),
      targets: [new targets.LambdaFunction(scheduledAggregationLambda)],
    });

    // REPORT GENERATOR LAMBDA
    // Reads from DynamoDB and S3/Athena to generate reports; does not write
    // back to DynamoDB so only read access is granted.
    const reportGeneratorDLQ = new sqs.Queue(this, "ReportGeneratorDLQ", {
      queueName: `vem-report-generator-dlq-${props.environment}`,
      encryptionMasterKey: props.encryptionKey,
    });

    const reportGeneratorLambda = new lambdaNodejs.NodejsFunction(
      this,
      "ReportGeneratorLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/analytics/report-generator.ts",
        ),
        functionName: `vem-report-generator-lambda-${props.environment}`,
        timeout: cdk.Duration.minutes(10),
        memorySize: 2048,
        tracing: lambda.Tracing.ACTIVE,
        logRetention: logs.RetentionDays.ONE_MONTH,
        deadLetterQueue: reportGeneratorDLQ,
        environment: {
          ENVIRONMENT: props.environment,
          MAIN_TABLE_NAME: props.mainTable.tableName,
          DATA_LAKE_BUCKET: this.dataLakeBucket.bucketName,
          ATHENA_WORKGROUP: athenaWorkgroup.name,
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );

    // Least-privilege: report generation reads data and writes report files to
    // S3 but does not mutate DynamoDB records.
    props.mainTable.grantReadData(reportGeneratorLambda);
    this.dataLakeBucket.grantReadWrite(reportGeneratorLambda);
    athenaResultsBucket.grantReadWrite(reportGeneratorLambda);

    reportGeneratorLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "athena:StartQueryExecution",
          "athena:GetQueryExecution",
          "athena:GetQueryResults",
        ],
        resources: [
          `arn:aws:athena:${this.region}:${this.account}:workgroup/${athenaWorkgroup.name}`,
        ],
      }),
    );

    const excelExporterDLQ = new sqs.Queue(this, "ExcelExporterDLQ", {
      queueName: `vem-excel-exporter-dlq-${props.environment}`,
      encryptionMasterKey: props.encryptionKey,
    });

    // EXCEL EXPORTER LAMBDA
    const excelExporterLambda = new lambdaNodejs.NodejsFunction(
      this,
      "ExcelExporterLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/analytics/excel-exporter.ts",
        ),
        functionName: `vem-excel-exporter-lambda-${props.environment}`,
        timeout: cdk.Duration.minutes(5),
        memorySize: 1024,
        tracing: lambda.Tracing.ACTIVE,
        logRetention: logs.RetentionDays.ONE_MONTH,
        deadLetterQueue: excelExporterDLQ,
        environment: {
          ENVIRONMENT: props.environment,
          MAIN_TABLE_NAME: props.mainTable.tableName,
          DATA_LAKE_BUCKET: this.dataLakeBucket.bucketName,
          ATHENA_WORKGROUP: athenaWorkgroup.name,
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );

    props.mainTable.grantReadWriteData(excelExporterLambda);
    this.dataLakeBucket.grantReadWrite(excelExporterLambda);
    athenaResultsBucket.grantReadWrite(excelExporterLambda);

    // EXCEL EXPORTED ATHENA PERMISSIONS - allows the lambda to execute queries and retrieve results
    excelExporterLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "athena:StartQueryExecution",
          "athena:GetQueryExecution",
          "athena:GetQueryResults",
          "athena:StopQueryExecution",
        ],
        resources: [
          `arn:aws:athena:${this.region}:${this.account}:workgroup/${athenaWorkgroup.name}`,
        ],
      }),
    );

    // EXCEL EXPORTER GLUE - read-only schema access so Athena can resolve table metadata
    excelExporterLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["glue:GetTable", "glue:GetPartitions"],
        resources: [
          `arn:aws:glue:${this.region}:${this.account}:catalog`,
          `arn:aws:glue:${this.region}:${this.account}:database/${glueDatabase.ref}`,
          `arn:aws:glue:${this.region}:${this.account}:table/${glueDatabase.ref}/*`,
        ],
      }),
    );

    const benchmarkCalculatorDLQ = new sqs.Queue(
      this,
      "BenchmarkCalculatorDLQ",
      {
        queueName: `vem-benchmark-calculator-dlq-${props.environment}`,
        encryptionMasterKey: props.encryptionKey,
      },
    );

    // BENCHMARK CALCULATOR LAMBDA
    const benchmarkCalculatorLambda = new lambdaNodejs.NodejsFunction(
      this,
      "BenchmarkCalculatorLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/analytics/benchmark-calculator.ts",
        ),
        functionName: `vem-benchmark-calculator-lambda-${props.environment}`,
        timeout: cdk.Duration.minutes(5),
        memorySize: 512,
        tracing: lambda.Tracing.ACTIVE,
        logRetention: logs.RetentionDays.ONE_MONTH,
        deadLetterQueue: benchmarkCalculatorDLQ,
        environment: {
          ENVIRONMENT: props.environment,
          MAIN_TABLE_NAME: props.mainTable.tableName,
          DATA_LAKE_BUCKET: this.dataLakeBucket.bucketName,
          ATHENA_WORKGROUP: athenaWorkgroup.name,
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );

    props.mainTable.grantReadWriteData(benchmarkCalculatorLambda);
    this.dataLakeBucket.grantRead(benchmarkCalculatorLambda);
    athenaResultsBucket.grantReadWrite(benchmarkCalculatorLambda);

    // Athena permissions for benchmark calculator
    benchmarkCalculatorLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "athena:StartQueryExecution",
          "athena:GetQueryExecution",
          "athena:GetQueryResults",
          "athena:StopQueryExecution",
        ],
        resources: [
          `arn:aws:athena:${this.region}:${this.account}:workgroup/${athenaWorkgroup.name}`,
        ],
      }),
    );

    // Glue — read-only schema access
    benchmarkCalculatorLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["glue:GetTable", "glue:GetPartitions"],
        resources: [
          `arn:aws:glue:${this.region}:${this.account}:catalog`,
          `arn:aws:glue:${this.region}:${this.account}:database/${glueDatabase.ref}`,
          `arn:aws:glue:${this.region}:${this.account}:table/${glueDatabase.ref}/*`,
        ],
      }),
    );

    const pdfExporterDLQ = new sqs.Queue(this, "PdfExporterDLQ", {
      queueName: `vem-pdf-exporter-dlq-${props.environment}`,
      encryptionMasterKey: props.encryptionKey,
    });

    // PDF EXPORTER LAMBDA
    const pdfExporterLambda = new lambdaNodejs.NodejsFunction(
      this,
      "PdfExporterLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/analytics/pdf-exporter.ts",
        ),
        functionName: `vem-pdf-exporter-lambda-${props.environment}`,
        timeout: cdk.Duration.minutes(5),
        memorySize: 1024,
        tracing: lambda.Tracing.ACTIVE,
        logRetention: logs.RetentionDays.ONE_MONTH,
        deadLetterQueue: pdfExporterDLQ,
        environment: {
          ENVIRONMENT: props.environment,
          MAIN_TABLE_NAME: props.mainTable.tableName,
          DATA_LAKE_BUCKET: this.dataLakeBucket.bucketName,
          ATHENA_WORKGROUP: athenaWorkgroup.name,
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );

    props.mainTable.grantReadWriteData(pdfExporterLambda);
    this.dataLakeBucket.grantReadWrite(pdfExporterLambda);
    athenaResultsBucket.grantReadWrite(pdfExporterLambda);

    // Athena
    pdfExporterLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "athena:StartQueryExecution",
          "athena:GetQueryExecution",
          "athena:GetQueryResults",
          "athena:StopQueryExecution",
        ],
        resources: [
          `arn:aws:athena:${this.region}:${this.account}:workgroup/${athenaWorkgroup.name}`,
        ],
      }),
    );

    // Glue — read-only schema access so Athena can resolve table metadata
    pdfExporterLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["glue:GetTable", "glue:GetPartitions"],
        resources: [
          `arn:aws:glue:${this.region}:${this.account}:catalog`,
          `arn:aws:glue:${this.region}:${this.account}:database/${glueDatabase.ref}`,
          `arn:aws:glue:${this.region}:${this.account}:table/${glueDatabase.ref}/*`,
        ],
      }),
    );

    const dashboardApiDLQ = new sqs.Queue(this, "DashboardApiDLQ", {
      queueName: `vem-dashboard-api-dlq-${props.environment}`,
      encryptionMasterKey: props.encryptionKey,
    });

    const dashboardApiLambda = new lambdaNodejs.NodejsFunction(
      this,
      "DashboardApiLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/analytics/dashboard-api.ts",
        ),
        functionName: `vem-dashboard-api-lambda-${props.environment}`,
        timeout: cdk.Duration.seconds(10),
        memorySize: 256,
        tracing: lambda.Tracing.ACTIVE,
        logRetention: logs.RetentionDays.ONE_MONTH,
        deadLetterQueue: dashboardApiDLQ,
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

    props.mainTable.grantReadWriteData(dashboardApiLambda);

    // SSM PARAMETERS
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

    new ssm.StringParameter(this, "ExcelExporterFunctionNameParam", {
      parameterName: `/vem/${props.environment}/excel-exporter-function-name`,
      stringValue: excelExporterLambda.functionName,
    });

    new ssm.StringParameter(this, "BenchmarkCalculatorFunctionNameParam", {
      parameterName: `/vem/${props.environment}/benchmark-calculator-function-name`,
      stringValue: benchmarkCalculatorLambda.functionName,
    });

    new ssm.StringParameter(this, "DashboardApiFunctionNameParam", {
      parameterName: `/vem/${props.environment}/dashboard-api-function-name`,
      stringValue: dashboardApiLambda.functionName,
    });

    // STACK OUTPUTS
    new cdk.CfnOutput(this, "AnalyticsStreamName", {
      value: this.analyticsStream.streamName,
    });

    new cdk.CfnOutput(this, "DataLakeBucketName", {
      value: this.dataLakeBucket.bucketName,
    });

    new cdk.CfnOutput(this, "AthenaWorkgroupName", {
      value: athenaWorkgroup.name,
    });

    new cdk.CfnOutput(this, "ExcelExporterFunctionName", {
      value: excelExporterLambda.functionName,
    });

    new cdk.CfnOutput(this, "BenchmarkCalculatorFunctionName", {
      value: benchmarkCalculatorLambda.functionName,
    });

    new cdk.CfnOutput(this, "DashboardApiFunctionName", {
      value: dashboardApiLambda.functionName,
    });
  }
}
