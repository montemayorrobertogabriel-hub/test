// lib/stacks/media-stack.ts
import * as cdk from "aws-cdk-lib";
import * as ivs from "aws-cdk-lib/aws-ivs";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as lambdaNodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as ssm from "aws-cdk-lib/aws-ssm";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as mediaconvert from "aws-cdk-lib/aws-mediaconvert";
import * as kms from "aws-cdk-lib/aws-kms";
import { Construct } from "constructs";
import * as path from "path";
// Need to import s3 notifications
import * as s3n from "aws-cdk-lib/aws-s3-notifications";
export interface MediaStackProps extends cdk.StackProps {
  environment: "development" | "staging" | "production";
  encryptionKey: kms.IKey;
  domainEventBus: events.IEventBus;
}
export class MediaStack extends cdk.Stack {
  public readonly recordingBucket: s3.Bucket;
  public readonly vodBucket: s3.Bucket;
  constructor(scope: Construct, id: string, props: MediaStackProps) {
    super(scope, id, props);
    // ==========================================
    // S3 BUCKETS FOR MEDIA
    // ==========================================
    // Bucket for IVS stream recordings
    this.recordingBucket = new s3.Bucket(this, "RecordingBucket", {
      bucketName: `vem-${props.environment}-recordings-${this.account}`,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: props.encryptionKey,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: false,
      lifecycleRules: [
        {
          id: "MoveToGlacierAfter90Days",
          transitions: [
            {
              storageClass: s3.StorageClass.GLACIER,
              transitionAfter: cdk.Duration.days(90),
            },
          ],
          expiration: cdk.Duration.days(365),
        },
      ],
      cors: [
        {
          allowedMethods: [s3.HttpMethods.GET],
          allowedOrigins: ["*"],
          allowedHeaders: ["*"],
        },
      ],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    // Bucket for processed VOD content
    this.vodBucket = new s3.Bucket(this, "VodBucket", {
      bucketName: `vem-${props.environment}-vod-${this.account}`,
      encryption: s3.BucketEncryption.KMS,
      encryptionKey: props.encryptionKey,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      versioned: false,
      lifecycleRules: [
        {
          id: "IntelligentTiering",
          transitions: [
            {
              storageClass: s3.StorageClass.INTELLIGENT_TIERING,
              transitionAfter: cdk.Duration.days(30),
            },
          ],
        },
      ],
      cors: [
        {
          allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedOrigins: ["*"],
          allowedHeaders: ["*"],
          maxAge: 3600,
        },
      ],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    // ==========================================
    // IVS RECORDING CONFIGURATION
    // ==========================================
    const recordingConfig = new ivs.CfnRecordingConfiguration(
      this,
      "RecordingConfig",
      {
        name: `vem-${props.environment}-recording`,
        destinationConfiguration: {
          s3: {
            bucketName: this.recordingBucket.bucketName,
          },
        },
        thumbnailConfiguration: {
          recordingMode: "INTERVAL",
          targetIntervalSeconds: 60,
          resolution: "HD",
          storage: ["SEQUENTIAL"],
        },
        recordingReconnectWindowSeconds: 60,
      },
    );
    // ==========================================
    // IVS CHANNEL MANAGEMENT LAMBDA
    // ==========================================
    const ivsManagementRole = new iam.Role(this, "IvsManagementRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName(
          "service-role/AWSLambdaBasicExecutionRole",
        ),
      ],
    });
    // IVS permissions
    ivsManagementRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "ivs:CreateChannel",
          "ivs:DeleteChannel",
          "ivs:GetChannel",
          "ivs:ListChannels",
          "ivs:UpdateChannel",
          "ivs:CreateStreamKey",
          "ivs:DeleteStreamKey",
          "ivs:GetStreamKey",
          "ivs:ListStreamKeys",
          "ivs:GetStream",
          "ivs:ListStreams",
          "ivs:StopStream",
          "ivs:PutMetadata",
          "ivs:TagResource",
          "ivs:UntagResource",
        ],
        resources: ["*"],
      }),
    );
    // IVS Channel Manager Lambda
    const channelManagerLambda = new lambdaNodejs.NodejsFunction(
      this,
      "ChannelManagerLambda",
      {
        runtime: lambda.Runtime.NODEJS_20_X,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/media/channel-manager.ts",
        ),
        functionName: `vem-${props.environment}-ivs-channel-manager`,
        timeout: cdk.Duration.seconds(30),
        memorySize: 512,
        role: ivsManagementRole,
        environment: {
          ENVIRONMENT: props.environment,
          RECORDING_CONFIG_ARN: recordingConfig.attrArn,
          DOMAIN_EVENT_BUS_NAME: props.domainEventBus.eventBusName,
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );
    props.domainEventBus.grantPutEventsTo(channelManagerLambda);
    // ==========================================
    // STREAM EVENT PROCESSOR
    // ==========================================
    const streamEventProcessorLambda = new lambdaNodejs.NodejsFunction(
      this,
      "StreamEventProcessorLambda",
      {
        runtime: lambda.Runtime.NODEJS_20_X,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/media/stream-events.ts",
        ),
        functionName: `vem-${props.environment}-stream-event-processor`,
        timeout: cdk.Duration.seconds(30),
        memorySize: 256,
        environment: {
          ENVIRONMENT: props.environment,
          DOMAIN_EVENT_BUS_NAME: props.domainEventBus.eventBusName,
          MAIN_TABLE_NAME: ssm.StringParameter.valueForStringParameter(
            this,
            `/vem/${props.environment}/main-table-name`,
          ),
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );
    props.domainEventBus.grantPutEventsTo(streamEventProcessorLambda);
    // EventBridge rule for IVS state changes
    new events.Rule(this, "IvsStateChangeRule", {
      ruleName: `vem-${props.environment}-ivs-state-change`,
      eventPattern: {
        source: ["aws.ivs"],
        detailType: ["IVS Stream State Change", "IVS Recording State Change"],
      },
      targets: [new targets.LambdaFunction(streamEventProcessorLambda)],
    });
    // ==========================================
    // VOD PROCESSOR (MediaConvert)
    // ==========================================
    // MediaConvert Role
    const mediaConvertRole = new iam.Role(this, "MediaConvertRole", {
      assumedBy: new iam.ServicePrincipal("mediaconvert.amazonaws.com"),
    });
    this.recordingBucket.grantRead(mediaConvertRole);
    this.vodBucket.grantReadWrite(mediaConvertRole);
    // VOD Processor Lambda
    const vodProcessorLambda = new lambdaNodejs.NodejsFunction(
      this,
      "VodProcessorLambda",
      {
        runtime: lambda.Runtime.NODEJS_20_X,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/media/vod-processor.ts",
        ),
        functionName: `vem-${props.environment}-vod-processor`,
        timeout: cdk.Duration.minutes(5),
        memorySize: 512,
        environment: {
          ENVIRONMENT: props.environment,
          RECORDING_BUCKET: this.recordingBucket.bucketName,
          VOD_BUCKET: this.vodBucket.bucketName,
          MEDIACONVERT_ROLE_ARN: mediaConvertRole.roleArn,
          DOMAIN_EVENT_BUS_NAME: props.domainEventBus.eventBusName,
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );
    // MediaConvert permissions
    vodProcessorLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "mediaconvert:CreateJob",
          "mediaconvert:GetJob",
          "mediaconvert:ListJobs",
          "mediaconvert:DescribeEndpoints",
        ],
        resources: ["*"],
      }),
    );
    vodProcessorLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ["iam:PassRole"],
        resources: [mediaConvertRole.roleArn],
      }),
    );
    this.recordingBucket.grantRead(vodProcessorLambda);
    this.vodBucket.grantReadWrite(vodProcessorLambda);
    props.domainEventBus.grantPutEventsTo(vodProcessorLambda);
    // Trigger VOD processing when recording completes
    this.recordingBucket.addEventNotification(
      s3.EventType.OBJECT_CREATED,
      new s3n.LambdaDestination(vodProcessorLambda),
      { suffix: ".m3u8" },
    );
    // ==========================================
    // CHIME SDK MEETING MANAGER
    // ==========================================
    const chimeMeetingManagerLambda = new lambdaNodejs.NodejsFunction(
      this,
      "ChimeMeetingManagerLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/media/chime-manager.ts",
        ),
        functionName: `vem-${props.environment}-chime-meeting-manager`,
        timeout: cdk.Duration.seconds(30),
        memorySize: 512,
        environment: {
          ENVIRONMENT: props.environment,
          DOMAIN_EVENT_BUS_NAME: props.domainEventBus.eventBusName,
          MAIN_TABLE_NAME: ssm.StringParameter.valueForStringParameter(
            this,
            `/vem/${props.environment}/main-table-name`,
          ),
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );
    // Chime SDK permissions
    chimeMeetingManagerLambda.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "chime:CreateMeeting",
          "chime:CreateMeetingWithAttendees",
          "chime:DeleteMeeting",
          "chime:GetMeeting",
          "chime:ListMeetings",
          "chime:CreateAttendee",
          "chime:BatchCreateAttendee",
          "chime:DeleteAttendee",
          "chime:GetAttendee",
          "chime:ListAttendees",
        ],
        resources: ["*"],
      }),
    );
    props.domainEventBus.grantPutEventsTo(chimeMeetingManagerLambda);
    // ==========================================
    // SSM PARAMETERS
    // ==========================================
    new ssm.StringParameter(this, "RecordingBucketNameParam", {
      parameterName: `/vem/${props.environment}/recording-bucket-name`,
      stringValue: this.recordingBucket.bucketName,
    });
    new ssm.StringParameter(this, "VodBucketNameParam", {
      parameterName: `/vem/${props.environment}/vod-bucket-name`,
      stringValue: this.vodBucket.bucketName,
    });
    new ssm.StringParameter(this, "RecordingConfigArnParam", {
      parameterName: `/vem/${props.environment}/ivs-recording-config-arn`,
      stringValue: recordingConfig.attrArn,
    });
    new ssm.StringParameter(this, "ChannelManagerFunctionNameParam", {
      parameterName: `/vem/${props.environment}/ivs-channel-manager-function`,
      stringValue: channelManagerLambda.functionName,
    });
    new ssm.StringParameter(this, "ChimeMeetingManagerFunctionNameParam", {
      parameterName: `/vem/${props.environment}/chime-meeting-manager-function`,
      stringValue: chimeMeetingManagerLambda.functionName,
    });
    // ==========================================
    // 📊 Analytics Stack - AWS CDK
    // OUTPUTS
    // ==========================================
    new cdk.CfnOutput(this, "RecordingBucketName", {
      value: this.recordingBucket.bucketName,
    });
    new cdk.CfnOutput(this, "VodBucketName", {
      value: this.vodBucket.bucketName,
    });
    new cdk.CfnOutput(this, "RecordingConfigArn", {
      value: recordingConfig.attrArn,
    });
  }
}
