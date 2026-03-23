// lib/stacks/sponsors-stack.ts

import * as cdk from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as kms from "aws-cdk-lib/aws-kms";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import * as path from "path";
import { ApiLambda } from "../constructs/api-lambda";

export interface SponsorsStackProps extends cdk.StackProps {
  environment: "development" | "staging" | "production";
  /** Main VEM single table (from DataStack) */
  mainTable: dynamodb.ITable;
  /** Domain EventBridge bus (from EventsStack) */
  domainEventBus: events.IEventBus;
  /** Uploads S3 bucket for sponsor asset binaries (from CoreStack) */
  uploadsBucket: s3.IBucket;
  /** KMS key for envelope encryption (from CoreStack) */
  encryptionKey: kms.IKey;
}

export interface SponsorsStackOutputs {
  sponsorHandlerArn: string;
  packagesHandlerArn: string;
  assetsHandlerArn: string;
  analyticsHandlerArn: string;
}

export class SponsorsStack extends cdk.Stack {
  // Public Lambda ARNs so ApiStack can attach routes
  public readonly sponsorFn: ApiLambda;
  public readonly packagesFn: ApiLambda;
  public readonly assetsFn: ApiLambda;
  public readonly analyticsFn: ApiLambda;

  constructor(scope: Construct, id: string, props: SponsorsStackProps) {
    super(scope, id, props);

    cdk.Tags.of(this).add("Project", "VirtualEventsManagement");
    cdk.Tags.of(this).add("Environment", props.environment);
    cdk.Tags.of(this).add("Domain", "sponsors");
    cdk.Tags.of(this).add("Owner", "platform-team");
    cdk.Tags.of(this).add("ManagedBy", "CDK");

    const sharedEnv: Record<string, string> = {
      MAIN_TABLE_NAME: props.mainTable.tableName,
      DOMAIN_EVENT_BUS_NAME: props.domainEventBus.eventBusName,
      UPLOADS_BUCKET_NAME: props.uploadsBucket.bucketName,
      ENVIRONMENT: props.environment,
      GSI_ACTIVE_PLACEMENT_BY_LOCATION: "GSI4", // EventId + LocationType
      GSI_SPONSORS_BY_TIER: "GSI5", // EventId + SponsorTier
      GSI_ANALYTICS_BY_EVENT: "GSI6", // EventId → SponsorAnalytics
    };

    const sponsorDomainDLQ = new sqs.Queue(this, "SponsorDomainDLQ", {
      queueName: `vem-${props.environment}-sponsor-domain-dlq`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.KMS_MANAGED,
    });

    // Responsibilities:
    //   • POST   /v1/sponsors                → create Sponsor (Org + tier + packageId)
    //   • GET    /v1/sponsors/{sponsorId}    → fetch Sponsor metadata
    //   • PUT    /v1/sponsors/{sponsorId}    → update status / tier
    //   • POST   /v1/sponsors/{sponsorId}/contracts          → sign SponsorContract
    //   • GET    /v1/sponsors/{sponsorId}/contracts/{cId}    → fetch contract
    //   • PATCH  /v1/sponsors/{sponsorId}/contracts/{cId}    → update payment status
    //
    // DynamoDB access:  READ + WRITE on mainTable  (contract creation is atomic)
    // EventBridge:      PUT to domainEventBus       (SponsorRegistered, ContractSigned)
    this.sponsorFn = new ApiLambda(this, "SponsorHandlerFn", {
      entry: path.join(__dirname, "../../src/handlers/sponsors/sponsor.ts"),
      functionName: `vem-${props.environment}-sponsor-handler`,
      environment: props.environment,
      domainName: "sponsors",
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      environmentVars: sharedEnv,
      tags: { SubDomain: "sponsor-aggregate", DevOwner: "Dev1" },
    });

    // Least-privilege: Dev 1 needs full read-write for ACID contract creation
    props.mainTable.grantReadWriteData(this.sponsorFn.function);
    props.domainEventBus.grantPutEventsTo(this.sponsorFn.function);
    // DLQ for async (EventBridge-triggered) invocations
    this.sponsorFn.function.configureAsyncInvoke({
      onFailure: new cdk.aws_lambda_destinations.SqsDestination(sponsorDomainDLQ),
    });

    // Responsibilities:
    //   • POST  /v1/events/{eventId}/sponsor-packages           → create SponsorPackage
    //   • GET   /v1/events/{eventId}/sponsor-packages           → list packages (by tier)
    //   • GET   /v1/events/{eventId}/sponsor-packages/{pkgId}   → get package + allocations
    //   • POST  /v1/events/{eventId}/sponsor-packages/{pkgId}/purchase  → assign to sponsor
    //   • GET   /v1/placements                                  → list all Placement definitions
    //   • POST  /v1/placements                                  → create Placement definition
    //
    // DynamoDB access:  READ + WRITE on mainTable
    //   (package creation and allocation use TransactWriteItems for ACID)
    // EventBridge:      PUT  (PackagePurchased, PlacementAllocated)

    this.packagesFn = new ApiLambda(this, "PackagesHandlerFn", {
      entry: path.join(__dirname, "../../src/handlers/sponsors/packages.ts"),
      functionName: `vem-${props.environment}-sponsor-packages-handler`,
      environment: props.environment,
      domainName: "sponsors",
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      environmentVars: sharedEnv,
      tags: { SubDomain: "packages-inventory", DevOwner: "Dev2" },
    });

    props.mainTable.grantReadWriteData(this.packagesFn.function);
    props.domainEventBus.grantPutEventsTo(this.packagesFn.function);
    this.packagesFn.function.configureAsyncInvoke({
      onFailure: new cdk.aws_lambda_destinations.SqsDestination(sponsorDomainDLQ),
    });

    // Responsibilities:
    //   • POST  /v1/sponsors/{sponsorId}/assets/upload-url  → generate presigned PUT URL
    //   • POST  /v1/sponsors/{sponsorId}/assets             → register asset metadata in DB
    //   • GET   /v1/sponsors/{sponsorId}/assets             → list sponsor assets
    //   • POST  /v1/sponsors/{sponsorId}/placements/{plId}/activate  → activate placement
    //   • DELETE /v1/sponsors/{sponsorId}/placements/{plId}          → deactivate placement
    //   • GET    /v1/events/{eventId}/active-placements              → list by location type
    //
    // DynamoDB access:  READ + WRITE on mainTable
    //   (activation is atomic: writes ACTIVE_PLACEMENT + updates Sponsor.placements[])
    // S3 access:        SCOPED presigned-URL generation  ← least-privilege focus
    //   The Lambda only calls s3:PutObject under sponsors/{sponsorId}/assets/* prefix.
    //   It does NOT receive s3:GetObject or s3:DeleteObject — those are CloudFront-served.
    // EventBridge:      PUT  (AssetUploaded, PlacementActivated, PlacementDeactivated)
    this.assetsFn = new ApiLambda(this, "AssetsHandlerFn", {
      entry: path.join(__dirname, "../../src/handlers/sponsors/assets.ts"),
      functionName: `vem-${props.environment}-sponsor-assets-handler`,
      environment: props.environment,
      domainName: "sponsors",
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      environmentVars: {
        ...sharedEnv,
        // Asset path prefix — restricts presigned URL scope (see IAM below)
        SPONSOR_ASSETS_PREFIX: "sponsors/",
        PRESIGNED_URL_EXPIRES_SECONDS: "300",
      },
      tags: { SubDomain: "asset-storage-placement", DevOwner: "Dev3" },
    });

    props.mainTable.grantReadWriteData(this.assetsFn.function);
    props.domainEventBus.grantPutEventsTo(this.assetsFn.function);
    this.assetsFn.function.configureAsyncInvoke({
      onFailure: new cdk.aws_lambda_destinations.SqsDestination(sponsorDomainDLQ),
    });

    this.assetsFn.function.addToRolePolicy(
      new iam.PolicyStatement({
        sid: "SponsorAssetPresignedPutOnly",
        effect: iam.Effect.ALLOW,
        actions: ["s3:PutObject", "s3:GetObjectAttributes"],
        resources: [`${props.uploadsBucket.bucketArn}/sponsors/*`],
        conditions: {
          StringEquals: {
            "s3:x-amz-server-side-encryption": "aws:kms",
          },
        },
      })
    );

    props.encryptionKey.grantEncrypt(this.assetsFn.function);

    this.analyticsFn = new ApiLambda(this, "AnalyticsHandlerFn", {
      entry: path.join(__dirname, "../../src/handlers/sponsors/analytics.ts"),
      functionName: `vem-${props.environment}-sponsor-analytics-handler`,
      environment: props.environment,
      domainName: "sponsors",
      memorySize: 256,
      timeout: cdk.Duration.seconds(30),
      environmentVars: sharedEnv,
      tags: { SubDomain: "analytics-leads", DevOwner: "Dev4" },
    });

    props.mainTable.grantReadData(this.analyticsFn.function);
    props.mainTable.grant(this.analyticsFn.function, "dynamodb:UpdateItem");
    props.domainEventBus.grantPutEventsTo(this.analyticsFn.function);
    this.analyticsFn.function.configureAsyncInvoke({
      onFailure: new cdk.aws_lambda_destinations.SqsDestination(sponsorDomainDLQ),
    });

    new events.Rule(this, "SponsorImpressionsRule", {
      eventBus: props.domainEventBus,
      ruleName: `vem-${props.environment}-sponsor-impressions`,
      description: "Route sponsor impression/click events to analytics Lambda",
      eventPattern: {
        source: ["vem.sponsors.analytics"],
        detailType: ["ImpressionRecorded", "ClickRecorded"],
      },
      targets: [
        new targets.LambdaFunction(this.analyticsFn.function, {
          retryAttempts: 2,
          deadLetterQueue: sponsorDomainDLQ,
        }),
      ],
    });

    new events.Rule(this, "PlacementActivatedRule", {
      eventBus: props.domainEventBus,
      ruleName: `vem-${props.environment}-placement-activated`,
      description: "Broadcast when a sponsor placement goes live",
      eventPattern: {
        source: ["vem.sponsors.placements"],
        detailType: ["PlacementActivated", "PlacementDeactivated"],
      },
      targets: [
        new targets.LambdaFunction(this.assetsFn.function, {
          retryAttempts: 2,
          deadLetterQueue: sponsorDomainDLQ,
        }),
      ],
    });

    new logs.LogGroup(this, "SponsorEventLogGroup", {
      logGroupName: `/vem/${props.environment}/sponsors/domain-events`,
      retention:
        props.environment === "production"
          ? logs.RetentionDays.ONE_YEAR
          : logs.RetentionDays.ONE_MONTH,
      encryptionKey: props.encryptionKey,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new ssm.StringParameter(this, "SponsorFnArnParam", {
      parameterName: `/vem/${props.environment}/sponsors/sponsor-fn-arn`,
      stringValue: this.sponsorFn.functionArn,
    });
    new ssm.StringParameter(this, "PackagesFnArnParam", {
      parameterName: `/vem/${props.environment}/sponsors/packages-fn-arn`,
      stringValue: this.packagesFn.functionArn,
    });
    new ssm.StringParameter(this, "AssetsFnArnParam", {
      parameterName: `/vem/${props.environment}/sponsors/assets-fn-arn`,
      stringValue: this.assetsFn.functionArn,
    });
    new ssm.StringParameter(this, "AnalyticsFnArnParam", {
      parameterName: `/vem/${props.environment}/sponsors/analytics-fn-arn`,
      stringValue: this.analyticsFn.functionArn,
    });

    new cdk.CfnOutput(this, "SponsorHandlerArn", {
      value: this.sponsorFn.functionArn,
      description: "Dev 1: Sponsor aggregate + Contract handler ARN",
      exportName: `VEM-${props.environment}-SponsorHandlerArn`,
    });
    new cdk.CfnOutput(this, "PackagesHandlerArn", {
      value: this.packagesFn.functionArn,
      description: "Dev 2: SponsorPackage + Placement inventory handler ARN",
      exportName: `VEM-${props.environment}-PackagesHandlerArn`,
    });
    new cdk.CfnOutput(this, "AssetsHandlerArn", {
      value: this.assetsFn.functionArn,
      description: "Dev 3: SponsorAsset + ActivePlacement handler ARN",
      exportName: `VEM-${props.environment}-AssetsHandlerArn`,
    });
    new cdk.CfnOutput(this, "AnalyticsHandlerArn", {
      value: this.analyticsFn.functionArn,
      description: "Dev 4: SponsorAnalytics + Lead generation handler ARN",
      exportName: `VEM-${props.environment}-AnalyticsHandlerArn`,
    });
  }
}
