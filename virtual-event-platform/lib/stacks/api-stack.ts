// lib/stacks/api-stack.ts

import * as cdk from 'aws-cdk-lib';
import * as apigatewayv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigatewayv2Integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as ssm from 'aws-cdk-lib/aws-ssm';

import { Construct } from 'constructs';
import * as path from 'path';

export interface ApiStackProps extends cdk.StackProps {
  environment: 'development' | 'staging' | 'production';
  userPool: cognito.IUserPool;
  mainTable: dynamodb.ITable;
  domainEventBus: events.IEventBus;
}

export class ApiStack extends cdk.Stack {

  public readonly httpApi: apigatewayv2.HttpApi;
  public readonly webSocketApi!: apigatewayv2.WebSocketApi;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
    super(scope, id, props);

    // =====================================================
    // SHARED LAMBDA LAYER
    // =====================================================

    const sharedLayer = new lambda.LayerVersion(this, 'SharedLayer', {
      code: lambda.Code.fromAsset(
        path.join(__dirname, '../../layers/shared')
      ),
      compatibleRuntimes: [lambda.Runtime.NODEJS_20_X],
      description: 'Shared utilities, types, and middleware',
    });

    // =====================================================
    // LAMBDA FUNCTION DEFAULTS
    // =====================================================

    const lambdaDefaults = {
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
      layers: [sharedLayer],

      environment: {
        ENVIRONMENT: props.environment,
        MAIN_TABLE_NAME: props.mainTable.tableName,
        DOMAIN_EVENT_BUS_NAME: props.domainEventBus.eventBusName,
        LOG_LEVEL: props.environment === 'production' ? 'INFO' : 'DEBUG',
      },

      bundling: {
        minify: true,
        sourceMap: true,
        externalModules: ['@aws-sdk/*'],
      },

      tracing: lambda.Tracing.ACTIVE,
    };

    // =====================================================
    // TICKETING SERVICE LAMBDAS
    // =====================================================

    const ticketingHandler = new lambdaNodejs.NodejsFunction(
      this,
      'TicketingHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-ticketing-api`,
        entry: path.join(
          __dirname,
          '../../src/handlers/ticketing/api.ts'
        ),
        handler: 'handler',
      }
    );

    const pricingEngine = new lambdaNodejs.NodejsFunction(
      this,
      'PricingEngine',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-pricing-engine`,
        entry: path.join(
          __dirname,
          '../../src/handlers/ticketing/pricing.ts'
        ),
        handler: 'handler',
      }
    );

    // =====================================================
    // EXHIBITION SERVICE LAMBDAS
    // =====================================================

    const exhibitionHandler = new lambdaNodejs.NodejsFunction(
      this,
      'ExhibitionHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-exhibition-api`,
        entry: path.join(
          __dirname,
          '../../src/handlers/exhibition/api.ts'
        ),
        handler: 'handler',
      }
    );

    const boothHandler = new lambdaNodejs.NodejsFunction(
      this,
      'BoothHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-booth-api`,
        entry: path.join(
          __dirname,
          '../../src/handlers/exhibition/booth.ts'
        ),
        handler: 'handler',
      }
    );

    const leadCaptureHandler = new lambdaNodejs.NodejsFunction(
      this,
      'LeadCaptureHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-lead-capture`,
        entry: path.join(
          __dirname,
          '../../src/handlers/exhibition/leads.ts'
        ),
        handler: 'handler',
      }
    );

    // =====================================================
    // NETWORKING SERVICE LAMBDAS
    // =====================================================

    const networkingHandler = new lambdaNodejs.NodejsFunction(
      this,
      'NetworkingHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-networking-api`,
        entry: path.join(
          __dirname,
          '../../src/handlers/networking/api.ts'
        ),
        handler: 'handler',
      }
    );

    const matchingHandler = new lambdaNodejs.NodejsFunction(
      this,
      'MatchingHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-matching-api`,
        entry: path.join(
          __dirname,
          '../../src/handlers/networking/matching.ts'
        ),
        handler: 'handler',
        timeout: cdk.Duration.seconds(60),
        memorySize: 1024,
      }
    );

    // =====================================================
    // SCHEDULING SERVICE LAMBDAS
    // =====================================================

    const schedulingHandler = new lambdaNodejs.NodejsFunction(
      this,
      'SchedulingHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-scheduling-api`,
        entry: path.join(
          __dirname,
          '../../src/handlers/scheduling/api.ts'
        ),
        handler: 'handler',
      }
    );

    // =====================================================
    // COMMUNICATION SERVICE LAMBDAS
    // =====================================================

    const chatHandler = new lambdaNodejs.NodejsFunction(
      this,
      'ChatHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-chat-api`,
        entry: path.join(
          __dirname,
          '../../src/handlers/communication/chat.ts'
        ),
        handler: 'handler',
      }
    );

    const qaHandler = new lambdaNodejs.NodejsFunction(
      this,
      'QAHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-qa-api`,
        entry: path.join(
          __dirname,
          '../../src/handlers/communication/qa.ts'
        ),
        handler: 'handler',
      }
    );

    const pollHandler = new lambdaNodejs.NodejsFunction(
      this,
      'PollHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-poll-api`,
        entry: path.join(
          __dirname,
          '../../src/handlers/communication/polls.ts'
        ),
        handler: 'handler',
      }
    );

    // =====================================================
    // GRANT PERMISSIONS
    // =====================================================

    const allHandlers = [
      ticketingHandler,
      pricingEngine,
      exhibitionHandler,
      boothHandler,
      leadCaptureHandler,
      networkingHandler,
      matchingHandler,
      schedulingHandler,
      chatHandler,
      qaHandler,
      pollHandler,
    ];

    allHandlers.forEach((handler) => {
      props.mainTable.grantReadWriteData(handler);
      props.domainEventBus.grantPutEventsTo(handler);
    });

    // =====================================================
    // HTTP API (API Gateway v2)
    // =====================================================

    this.httpApi = new apigatewayv2.HttpApi(this, 'HttpApi', {
      apiName: `vem-${props.environment}-api`,
      description: 'Virtual Events Management Platform API',

      corsPreflight: {
        allowOrigins:
          props.environment === 'production'
            ? ['https://yourdomain.com']
            : ['http://localhost:3000', 'https://*.vercel.app'],

        allowMethods: [
          apigatewayv2.CorsHttpMethod.GET,
          apigatewayv2.CorsHttpMethod.POST,
          apigatewayv2.CorsHttpMethod.PUT,
          apigatewayv2.CorsHttpMethod.PATCH,
          apigatewayv2.CorsHttpMethod.DELETE,
          apigatewayv2.CorsHttpMethod.OPTIONS,
        ],

        allowHeaders: [
          'Content-Type',
          'Authorization',
          'X-Request-Id',
          'X-Idempotency-Key',
        ],

        maxAge: cdk.Duration.days(1),
      },
    });

    // =====================================================
    // COGNITO AUTHORIZER
    // =====================================================

    const authorizer = new apigatewayv2.HttpAuthorizer(
      this,
      'CognitoAuthorizer',
      {
        httpApi: this.httpApi,
        authorizerName: 'CognitoAuthorizer',
        type: apigatewayv2.HttpAuthorizerType.JWT,
        identitySource: ['$request.header.Authorization'],

        jwtAudience: [
          ssm.StringParameter.valueForStringParameter(
            this,
            `/vem/${props.environment}/user-pool-client-id`
          ),
        ],

        jwtIssuer: `https://cognito-idp.${this.region}.amazonaws.com/${props.userPool.userPoolId}`,
      }
    );

    const _authorizationConfig = {
      authorizationType: apigatewayv2.HttpAuthorizerType.JWT,
      authorizer,
    };

    // =====================================================
    // HEALTH CHECK ROUTE
    // =====================================================

    this.httpApi.addRoutes({
      path: '/health',
      methods: [apigatewayv2.HttpMethod.GET],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'HealthIntegration',
        ticketingHandler
      ),
    });

    // =====================================================
    // SSM PARAMETERS
    // =====================================================

    new ssm.StringParameter(this, 'ApiEndpointParam', {
      parameterName: `/vem/${props.environment}/api-endpoint`,
      stringValue: this.httpApi.apiEndpoint,
    });

    // =====================================================
    // OUTPUTS
    // =====================================================

    new cdk.CfnOutput(this, 'HttpApiEndpoint', {
      value: this.httpApi.apiEndpoint,
      description: 'HTTP API Endpoint',
    });

  }
}