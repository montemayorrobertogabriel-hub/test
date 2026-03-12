import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import * as path from 'path';

type EventSourceType = 'eventbridge' | 'sqs' | 'dynamodb-stream' | 'none';

interface DomainServiceProps {
  entry: string;
  handler?: string;
  environment: 'development' | 'staging' | 'production';
  domain: string;
  eventSourceType: EventSourceType;
  timeout?: cdk.Duration;
  memorySize?: number;
  environmentVars?: Record<string, string>;
  layers?: lambda.ILayerVersion[];
  functionName?: string;
  enableDLQ?: boolean;
  dlqRetentionDays?: number;
  maxRetries?: number;
  batchSize?: number;
  maxBatchingWindow?: cdk.Duration;
  enableTracing?: boolean;
  tags?: Record<string, string>;
}

export class DomainService extends Construct {

  // Main Lambda function instance
  public readonly function: lambdaNodejs.NodejsFunction;

  // Lambda metadata references
  public readonly functionArn: string;
  public readonly functionName: string;

  // IAM role used by the Lambda
  public readonly role: iam.IRole;

  // Optional Dead Letter Queue
  public readonly deadLetterQueue: sqs.Queue | undefined;

  private eventSourceType: EventSourceType;
  private environment: 'development' | 'staging' | 'production';
  private domain: string;

  constructor(scope: Construct, id: string, props: DomainServiceProps) {
    super(scope, id);

    // Ensure handler entry file exists
    if (!props.entry) {
      throw new Error('DomainService: entry is required');
    }

    this.eventSourceType = props.eventSourceType;
    this.environment = props.environment;
    this.domain = props.domain;

    // Default handler name
    const handler = props.handler ?? 'handler';

    // Background/event Lambdas typically need longer timeout
    const timeout = props.timeout ?? cdk.Duration.seconds(60);

    // Default memory allocation
    const memorySize = props.memorySize ?? 512;

    // Enable tracing by default
    const enableTracing = props.enableTracing ?? true;

    // Log retention policy based on environment
    const logRetention = props.environment === 'production'
      ? logs.RetentionDays.ONE_YEAR
      : logs.RetentionDays.ONE_MONTH;

    // Standardized naming convention
    const functionName = props.functionName ||
      `vem-${props.environment}-${props.domain}-service`;

    /**
     * Dead Letter Queue
     * Captures failed event messages for later inspection
     */
    if (props.enableDLQ ?? true) {

      this.deadLetterQueue = new sqs.Queue(this, 'DLQ', {
        queueName: `${functionName}-dlq`,
        retentionPeriod: cdk.Duration.days(props.dlqRetentionDays ?? 14),
        encryption: sqs.QueueEncryption.KMS_MANAGED,
      });

      /**
       * Alarm triggered when DLQ receives messages
       */
      new cloudwatch.Alarm(this, 'DLQAlarm', {
        metric: this.deadLetterQueue.metricApproximateNumberOfMessagesVisible(),
        threshold: 1,
        evaluationPeriods: 1,
        alarmDescription: `Messages in DLQ for ${functionName}`,
      });
    }

    /**
     * Default environment variables shared by all domain services
     */
    const defaultEnvVars: Record<string, string> = {
      ENVIRONMENT: props.environment,
      LOG_LEVEL: props.environment === 'production' ? 'INFO' : 'DEBUG',
      DOMAIN: props.domain,
      AWS_NODEJS_CONNECTION_REUSE_ENABLED: '1',
    };

    const mergedEnvVars = {
      ...defaultEnvVars,
      ...props.environmentVars,
    };

    /**
     * Create Lambda using NodejsFunction (esbuild bundling)
     */
    this.function = new lambdaNodejs.NodejsFunction(this, id, {
      entry: props.entry,
      handler,
      runtime: lambda.Runtime.NODEJS_20_X, //subject to change? ask in meeting whether 20 or different.
      timeout,
      memorySize,
      functionName,
      architecture: lambda.Architecture.ARM_64,
      layers: props.layers,
      environment: mergedEnvVars,

      tracing: enableTracing ? lambda.Tracing.ACTIVE : lambda.Tracing.DISABLED,

      logRetention,

      // Structured logging
      logFormat: lambda.LogFormat.JSON,

      systemLogLevel: props.environment === 'production'
        ? lambda.SystemLogLevel.WARN
        : lambda.SystemLogLevel.INFO,

      applicationLogLevel: props.environment === 'production'
        ? lambda.ApplicationLogLevel.INFO
        : lambda.ApplicationLogLevel.DEBUG,

      /**
       * Build optimization using esbuild
       */
      bundling: {
        minify: true,
        sourceMap: true,
        externalModules: ['@aws-sdk/*'],
        target: 'node20',
        tsconfig: path.join(process.cwd(), 'tsconfig.json'),
      },

      depsLockFilePath: path.join(process.cwd(), 'package-lock.json'),

      awsSdkConnectionReuse: true,
    });

    // Store Lambda metadata references
    this.functionArn = this.function.functionArn;
    this.functionName = this.function.functionName;
    this.role = this.function.role!;

    /**
     * Default tagging strategy
     */
    const defaultTags: Record<string, string> = {
      Environment: props.environment,
      Domain: props.domain,
      Type: 'DomainService',
      EventSourceType: props.eventSourceType,
    };

    cdk.Tags.of(this.function).add('ManagedBy', 'CDK');

    Object.entries({ ...defaultTags, ...(props.tags || {}) }).forEach(
      ([key, value]) => cdk.Tags.of(this.function).add(key, value)
    );

    /**
     * Store Lambda metadata in AWS Parameter Store
     * Allows other stacks/services to reference it
     */
    new ssm.StringParameter(this, 'FunctionNameParam', {
      parameterName: `/vem/${props.environment}/lambda/${props.domain}-service/function-name`,
      stringValue: this.function.functionName,
    });

    new ssm.StringParameter(this, 'FunctionArnParam', {
      parameterName: `/vem/${props.environment}/lambda/${props.domain}-service/function-arn`,
      stringValue: this.function.functionArn,
    });
  }

  /**
   * Connect Lambda to EventBridge rule
   */
  public connectEventBridge(
    eventBus: events.IEventBus,
    eventPattern: events.EventPattern
  ): events.Rule {

    return new events.Rule(this, 'EventBridgeRule', {
      eventBus,
      eventPattern,
      targets: [
        new targets.LambdaFunction(this.function, {
          maxEventAge: cdk.Duration.hours(2),
          retryAttempts: 2,
        }),
      ],
    });
  }

  /**
   * Connect Lambda to an SQS queue
   */
  public connectSQS(
  queue: sqs.IQueue,
  batchSize?: number
): lambda.IEventSourceMapping {
  return this.function.addEventSourceMapping('SQSEventSource', {
    eventSourceArn: queue.queueArn,
    batchSize: batchSize ?? 10,
    maxBatchingWindow: cdk.Duration.seconds(5),
    reportBatchItemFailures: true,
  });
}

  /**
   * Connect Lambda to DynamoDB stream
   */
  public connectDynamoDbStream(
  streamArn: string,
  batchSize?: number
): lambda.IEventSourceMapping {
  return this.function.addEventSourceMapping('DynamoDBStreamEventSource', {
    eventSourceArn: streamArn,
    startingPosition: lambda.StartingPosition.TRIM_HORIZON,
    batchSize: batchSize ?? 100,
    maxBatchingWindow: cdk.Duration.seconds(5),
    parallelizationFactor: 10,
    reportBatchItemFailures: true,
    bisectBatchOnError: true,
    maxRecordAge: cdk.Duration.hours(24),
  });
}

  /**
   * Grant DynamoDB access
   */
  public grantDynamoDbAccess(
    table: dynamodb.ITable,
    permission: 'read' | 'write' | 'readWrite' = 'readWrite'
  ): DomainService {

    switch (permission) {

      case 'read':
        table.grantReadData(this.function);
        break;

      case 'write':
        table.grantWriteData(this.function);
        break;

      case 'readWrite':
        table.grantReadWriteData(this.function);
        break;
    }

    return this;
  }

  /**
   * Allow publishing events to EventBridge
   */
  public grantEventBridgePublish(eventBus: events.IEventBus): DomainService {
    eventBus.grantPutEventsTo(this.function);
    return this;
  }

  /**
   * Allow sending messages to SQS
   */
  public grantSQSSend(queue: sqs.IQueue): DomainService {
    queue.grantSendMessages(this.function);
    return this;
  }

  /**
   * Grant custom IAM permissions
   */
  public grantCustomPermissions(actions: string[], resources: string[]): DomainService {

    this.function.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions,
        resources,
      })
    );

    return this;
  }
}