import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as apigatewayv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import * as path from 'path';

/**
 * Properties used when creating an API Lambda.
 * This allows flexible configuration per Lambda.
 */
interface ApiLambdaProps {

  // Entry file of the Lambda handler (TypeScript file)
  entry: string;

  // Exported handler function name
  handler?: string;

  // Environment type
  environment: 'development' | 'staging' | 'production';

  // Lambda timeout
  timeout?: cdk.Duration;

  // Memory allocation
  memorySize?: number;

  // Additional environment variables
  environmentVars?: Record<string, string>;

  // Optional Lambda layers
  layers?: lambda.ILayerVersion[];

  // Optional custom function name
  functionName?: string;

  // Domain or module name (ticketing, networking, etc.)
  domainName?: string;

  // Additional tags
  tags?: Record<string, string>;

  // Enable X-Ray tracing
  enableTracing?: boolean;

  // Tracing mode
  tracingMode?: lambda.Tracing;
}

/**
 * ApiLambda Construct
 *
 * A reusable construct used to standardize Lambda creation
 * across the entire API layer.
 *
 * It automatically configures:
 * - runtime
 * - logging
 * - tracing
 * - bundling
 * - tagging
 * - environment variables
 */
export class ApiLambda extends Construct {

  // Reference to the created Lambda function
  public readonly function: lambdaNodejs.NodejsFunction;

  // ARN of the Lambda
  public readonly functionArn: string;

  // Lambda function name
  public readonly functionName: string;

  // IAM role used by the Lambda
  public readonly role: iam.IRole;

  constructor(scope: Construct, id: string, props: ApiLambdaProps) {
    super(scope, id);

    // Validate required entry file
    if (!props.entry) {
      throw new Error('ApiLambda: entry is required');
    }

    // Default handler function
    const handler = props.handler ?? 'handler';

    // Default timeout (30 seconds)
    const timeout = props.timeout ?? cdk.Duration.seconds(30);

    // Default memory allocation
    const memorySize = props.memorySize ?? 512;

    // Enable X-Ray tracing by default
    const enableTracing = props.enableTracing ?? true;
    const tracingMode = props.tracingMode ?? lambda.Tracing.ACTIVE;

    // Configure log retention depending on environment
    const logRetention = props.environment === 'production'
      ? logs.RetentionDays.ONE_YEAR
      : logs.RetentionDays.ONE_MONTH;

    // Default function name pattern
    const functionName = props.functionName ||
      `vem-${props.environment}-${props.domainName || id}-api`;

    /**
     * Default environment variables for every Lambda
     */
    const defaultEnvVars: Record<string, string> = {
      ENVIRONMENT: props.environment,
      LOG_LEVEL: props.environment === 'production' ? 'INFO' : 'DEBUG',
      AWS_NODEJS_CONNECTION_REUSE_ENABLED: '1',
    };

    // Merge default and custom environment variables
    const mergedEnvVars = {
      ...defaultEnvVars,
      ...props.environmentVars,
    };

    /**
     * Create the Lambda function using NodejsFunction
     * (automatically bundles TypeScript using esbuild)
     */
    this.function = new lambdaNodejs.NodejsFunction(this, id, {
      entry: props.entry,
      handler,

      runtime: lambda.Runtime.NODEJS_20_X,

      timeout,
      memorySize,

      functionName,

      // ARM architecture is cheaper and faster
      architecture: lambda.Architecture.ARM_64,

      layers: props.layers,

      environment: mergedEnvVars,

      // Enable AWS X-Ray tracing
      tracing: enableTracing ? tracingMode : lambda.Tracing.DISABLED,

      // Configure log retention
      logRetention,

      // Structured logging
      logFormat: lambda.LogFormat.JSON,

      // System log levels
      systemLogLevel: props.environment === 'production'
        ? lambda.SystemLogLevel.WARN
        : lambda.SystemLogLevel.INFO,

      // Application log levels
      applicationLogLevel: props.environment === 'production'
        ? lambda.ApplicationLogLevel.INFO
        : lambda.ApplicationLogLevel.DEBUG,

      /**
       * Bundling configuration
       * Uses esbuild to optimize Lambda bundle size
       */
      bundling: {
        minify: true,
        sourceMap: true,

        // Exclude AWS SDK v3 since Lambda runtime already includes it
        externalModules: ['@aws-sdk/*'],

        target: 'node20',

        tsconfig: path.join(process.cwd(), 'tsconfig.json'),
      },

      // Lock dependencies for reproducible builds
      depsLockFilePath: path.join(process.cwd(), 'package-lock.json'),

      awsSdkConnectionReuse: true,
    });

    // Store references
    this.functionArn = this.function.functionArn;
    this.functionName = this.function.functionName;
    this.role = this.function.role!;

    /**
     * Default resource tags
     * Useful for cost tracking and organization
     */
    const defaultTags: Record<string, string> = {
      Environment: props.environment,
      Domain: props.domainName || 'api',
      Type: 'ApiHandler',
    };

    cdk.Tags.of(this.function).add('ManagedBy', 'CDK');

    // Apply tags
    Object.entries({ ...defaultTags, ...(props.tags || {}) }).forEach(
      ([key, value]) => cdk.Tags.of(this.function).add(key, value)
    );

    /**
     * Store Lambda metadata in AWS Parameter Store
     * Useful for cross-stack references
     */

    new ssm.StringParameter(this, 'FunctionNameParam', {
      parameterName: `/vem/${props.environment}/lambda/${props.domainName || id}/function-name`,
      stringValue: this.function.functionName,
    });

    new ssm.StringParameter(this, 'FunctionArnParam', {
      parameterName: `/vem/${props.environment}/lambda/${props.domainName || id}/function-arn`,
      stringValue: this.function.functionArn,
    });
  }

  /**
   * Grant DynamoDB access to the Lambda
   */
  public grantDynamoDbAccess(
    table: dynamodb.ITable,
    permission: 'read' | 'write' | 'readWrite' = 'readWrite'
  ): ApiLambda {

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
   * Allow Lambda to publish events to EventBridge
   */
  public grantEventBridgePublish(eventBus: events.IEventBus): ApiLambda {
    eventBus.grantPutEventsTo(this.function);
    return this;
  }

  /**
   * Grant S3 bucket permissions
   */
  public grantS3Access(
    bucket: s3.IBucket,
    permission: 'read' | 'write' | 'readWrite' = 'read'
  ): ApiLambda {

    switch (permission) {
      case 'read':
        bucket.grantRead(this.function);
        break;

      case 'write':
        bucket.grantWrite(this.function);
        break;

      case 'readWrite':
        bucket.grantReadWrite(this.function);
        break;
    }

    return this;
  }

  /**
   * Grant SQS queue permissions
   */
  public grantSQSAccess(
    queue: sqs.IQueue,
    permission: 'send' | 'receive' | 'sendReceive' = 'send'
  ): ApiLambda {

    switch (permission) {
      case 'send':
        queue.grantSendMessages(this.function);
        break;

      case 'receive':
        queue.grantConsumeMessages(this.function);
        break;

      case 'sendReceive':
        queue.grantSendMessages(this.function);
        queue.grantConsumeMessages(this.function);
        break;
    }

    return this;
  }

  /**
   * Grant custom IAM permissions
   */
  public grantCustomPermissions(actions: string[], resources: string[]): ApiLambda {

    this.function.grantPrincipal.addToPrincipalPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions,
        resources,
      })
    );

    return this;
  }

  /**
   * Creates an API Gateway route and integrates it with this Lambda
   */
  public createRoute(
  api: apigatewayv2.HttpApi,  // Change from IHttpApi to HttpApi
  path: string,
  method: apigatewayv2.HttpMethod,
  authorizer?: apigatewayv2.IHttpRouteAuthorizer
): apigatewayv2.IHttpRoute {
  return api.addRoutes({
    path,
    methods: [method],
    integration: new integrations.HttpLambdaIntegration(
      `${this.functionName}-integration`,
      this.function
    ),
    authorizer,
  })[0];
}
}