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
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as iam from 'aws-cdk-lib/aws-iam';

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
  public readonly webSocketApi?: apigatewayv2.WebSocketApi;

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
    
    const sponsorAnalyticsHandler = new lambdaNodejs.NodejsFunction(
    this,
    'SponsorAnalyticsHandler',
    {
      ...lambdaDefaults,
      functionName: `vem-${props.environment}-sponsor-analytics`,
      entry: path.join(
        __dirname,
        '../../src/handlers/sponsors/analytics.ts'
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

    const networkingPresenceHandler = new lambdaNodejs.NodejsFunction(
      this,
      'NetworkingPresenceHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-networking-presence`,
        entry: path.join(__dirname, '../../src/handlers/networking/presence.ts'),
        handler: 'handler',
      }
    );

    const networkingBusinessCardHandler = new lambdaNodejs.NodejsFunction(
      this,
      'NetworkingBusinessCardHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-networking-business-card`,
        entry: path.join(__dirname, '../../src/handlers/networking/business-card.ts'),
        handler: 'handler',
      }
    );

    const networkingEmbeddingGeneratorHandler = new lambdaNodejs.NodejsFunction(
      this,
      'NetworkingEmbeddingGeneratorHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-networking-embedding-generator`,
        entry: path.join(
          __dirname,
          '../../src/handlers/networking/embedding-generator.ts'
        ),
        handler: 'handler',
        timeout: cdk.Duration.seconds(60),
        memorySize: 1024,
        environment: {
          ...lambdaDefaults.environment,
          BEDROCK_EMBEDDING_MODEL_ID: 'amazon.titan-embed-text-v2:0',
        },
      }
    );

    const networkingInteractionsHandler = new lambdaNodejs.NodejsFunction(
      this,
      'NetworkingInteractionsHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-networking-interactions`,
        entry: path.join(__dirname, '../../src/handlers/networking/interactions.ts'),
        handler: 'handler',
      }
    );

    const networkingMatchFeedbackHandler = new lambdaNodejs.NodejsFunction(
      this,
      'NetworkingMatchFeedbackHandler',
      {
        ...lambdaDefaults,
        functionName: `vem-${props.environment}-networking-match-feedback`,
        entry: path.join(__dirname, '../../src/handlers/networking/match-feedback.ts'),
        handler: 'handler',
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
      sponsorAnalyticsHandler,
      networkingHandler,
      networkingPresenceHandler,
      networkingBusinessCardHandler,
      networkingEmbeddingGeneratorHandler,
      networkingInteractionsHandler,
      networkingMatchFeedbackHandler,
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

    // Grant Bedrock model invocation permissions only to handlers
    // that generate AI-powered networking outputs:
    // - matchingHandler: generates AI match reasons
    // - networkingEmbeddingGeneratorHandler: generates profile embeddings
    [matchingHandler, networkingEmbeddingGeneratorHandler].forEach((handler) => {
      handler.addToRolePolicy(
        new iam.PolicyStatement({
          effect: iam.Effect.ALLOW,
          actions: ['bedrock:InvokeModel'],
          resources: ['*'],
        })
      );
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
    // COGNITO AUTHORIZER - Replaced with HttpJwtAuthorizer
    // =====================================================

    const authorizer = new HttpJwtAuthorizer(
      'CognitoAuthorizer',
      `https://cognito-idp.${this.region}.amazonaws.com/${props.userPool.userPoolId}`,
      {
        jwtAudience: [
          ssm.StringParameter.valueForStringParameter(
            this,
            `/vem/${props.environment}/user-pool-client-id`
          ),
        ],
      }
    );

    const authorizationConfig = {
      authorizer,
    };

    // =====================================================
    // Networking API Routes
    // =====================================================

    this.httpApi.addRoutes({
      path: '/api/v1/networking/profile',
      methods: [
        apigatewayv2.HttpMethod.GET,
        apigatewayv2.HttpMethod.PUT,
        apigatewayv2.HttpMethod.PATCH,
      ],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'NetworkProfileIntegration',
        networkingHandler
      ),
      ...authorizationConfig,
    });
    this.httpApi.addRoutes({
      path: '/api/v1/networking/matches',
      methods: [apigatewayv2.HttpMethod.GET],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'MatchesIntegration',
        matchingHandler
      ),
      ...authorizationConfig,
    });
    this.httpApi.addRoutes({
      path: '/api/v1/networking/connections',
      methods: [apigatewayv2.HttpMethod.GET, apigatewayv2.HttpMethod.POST],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'ConnectionsIntegration',
        networkingHandler
      ),
      ...authorizationConfig,
    });
    this.httpApi.addRoutes({
      path: '/api/v1/networking/meetings',
      methods: [apigatewayv2.HttpMethod.GET, apigatewayv2.HttpMethod.POST],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'MeetingsIntegration',
        networkingHandler
      ),
      ...authorizationConfig,
    });

    this.httpApi.addRoutes({
      path: '/api/v1/networking/presence',
      methods: [
        apigatewayv2.HttpMethod.GET,
        apigatewayv2.HttpMethod.PUT,
        apigatewayv2.HttpMethod.PATCH,
        apigatewayv2.HttpMethod.DELETE,
      ],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'NetworkingPresenceIntegration',
        networkingPresenceHandler
      ),
      ...authorizationConfig,
    });

    this.httpApi.addRoutes({
      path: '/api/v1/networking/presence/{userId}',
      methods: [apigatewayv2.HttpMethod.GET],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'NetworkingPresenceByUserIntegration',
        networkingPresenceHandler
      ),
      ...authorizationConfig,
    });

    this.httpApi.addRoutes({
      path: '/api/v1/networking/business-card',
      methods: [
        apigatewayv2.HttpMethod.GET,
        apigatewayv2.HttpMethod.PUT,
        apigatewayv2.HttpMethod.PATCH,
      ],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'NetworkingBusinessCardIntegration',
        networkingBusinessCardHandler
      ),
      ...authorizationConfig,
    });

    this.httpApi.addRoutes({
      path: '/api/v1/networking/business-card/{userId}',
      methods: [apigatewayv2.HttpMethod.GET],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'NetworkingBusinessCardByUserIntegration',
        networkingBusinessCardHandler
      ),
      ...authorizationConfig,
    });

    this.httpApi.addRoutes({
      path: '/api/v1/networking/business-card/exchange',
      methods: [apigatewayv2.HttpMethod.POST],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'NetworkingBusinessCardExchangeIntegration',
        networkingBusinessCardHandler
      ),
      ...authorizationConfig,
    });

    this.httpApi.addRoutes({
      path: '/api/v1/networking/business-card/exchanges',
      methods: [apigatewayv2.HttpMethod.GET],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'NetworkingBusinessCardExchangesIntegration',
        networkingBusinessCardHandler
      ),
      ...authorizationConfig,
    });

    this.httpApi.addRoutes({
      path: '/api/v1/networking/profile/embedding',
      methods: [
        apigatewayv2.HttpMethod.GET,
        apigatewayv2.HttpMethod.POST,
      ],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'NetworkingProfileEmbeddingIntegration',
        networkingEmbeddingGeneratorHandler
      ),
      ...authorizationConfig,
    });

    this.httpApi.addRoutes({
      path: '/api/v1/networking/interactions',
      methods: [apigatewayv2.HttpMethod.GET, apigatewayv2.HttpMethod.POST],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'NetworkingInteractionsIntegration',
        networkingInteractionsHandler
      ),
      ...authorizationConfig,
    });

    this.httpApi.addRoutes({
      path: '/api/v1/networking/matches/{matchId}/feedback',
      methods: [apigatewayv2.HttpMethod.GET, apigatewayv2.HttpMethod.POST],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'NetworkingMatchFeedbackIntegration',
        networkingMatchFeedbackHandler
      ),
      ...authorizationConfig,
    });

    this.httpApi.addRoutes({
      path: '/api/v1/sponsors/analytics',
      methods: [apigatewayv2.HttpMethod.POST],
      integration: new apigatewayv2Integrations.HttpLambdaIntegration(
        'SponsorAnalyticsIntegration',
        sponsorAnalyticsHandler
      ),
      ...authorizationConfig,
    });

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
