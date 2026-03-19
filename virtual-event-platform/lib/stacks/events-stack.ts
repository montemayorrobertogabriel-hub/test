// lib/stacks/events-stack.ts
import * as cdk from "aws-cdk-lib";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as sqs from "aws-cdk-lib/aws-sqs";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as lambdaNodejs from "aws-cdk-lib/aws-lambda-nodejs";
import * as logs from "aws-cdk-lib/aws-logs";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { Construct } from "constructs";
import * as path from "path";
import { EventHandler } from "../constructs/event-handler";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";

export interface EventsStackProps extends cdk.StackProps {
  environment: "development" | "staging" | "production";
  mainTableStreamArn: string;
  mainTableName: string;
  mainTable: dynamodb.ITable;
}

export class EventsStack extends cdk.Stack {
  public readonly domainEventBus: events.EventBus;
  public readonly integrationEventBus: events.EventBus;
  public readonly analyticsQueue: sqs.Queue;
  public readonly notificationQueue: sqs.Queue;
  public readonly notificationTopic: sns.Topic;

  constructor(scope: Construct, id: string, props: EventsStackProps) {
    super(scope, id, props);

    // ==========================================
    // EVENT BUSES
    // ==========================================

    // Domain Event Bus - for internal domain events
    this.domainEventBus = new events.EventBus(this, "DomainEventBus", {
      eventBusName: `vem-${props.environment}-domain-events`,
    });

    // Integration Event Bus - for external integrations
    this.integrationEventBus = new events.EventBus(
      this,
      "IntegrationEventBus",
      {
        eventBusName: `vem-${props.environment}-integration-events`,
      },
    );

    // Event Archive for replay capability
    new events.CfnArchive(this, "DomainEventArchive", {
      archiveName: `vem-${props.environment}-domain-archive`,
      sourceArn: this.domainEventBus.eventBusArn,
      retentionDays: props.environment === "production" ? 365 : 30,
      eventPattern: {
        source: [{ prefix: "vem." }] as any,
      },
    });

    // ==========================================
    // DEAD LETTER QUEUES
    // ==========================================

    const analyticsDLQ = new sqs.Queue(this, "AnalyticsDLQ", {
      queueName: `vem-${props.environment}-analytics-dlq`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.KMS_MANAGED,
    });

    const notificationDLQ = new sqs.Queue(this, "NotificationDLQ", {
      queueName: `vem-${props.environment}-notification-dlq`,
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.KMS_MANAGED,
    });

    // ==========================================
    // SQS QUEUES
    // ==========================================

    // Analytics Queue - high throughput for event tracking
    this.analyticsQueue = new sqs.Queue(this, "AnalyticsQueue", {
      queueName: `vem-${props.environment}-analytics`,
      visibilityTimeout: cdk.Duration.seconds(300),
      retentionPeriod: cdk.Duration.days(7),
      encryption: sqs.QueueEncryption.KMS_MANAGED,
      deadLetterQueue: {
        queue: analyticsDLQ,
        maxReceiveCount: 3,
      },
    });

    // Notification Queue - for email/SMS/push processing
    this.notificationQueue = new sqs.Queue(this, "NotificationQueue", {
      queueName: `vem-${props.environment}-notifications`,
      visibilityTimeout: cdk.Duration.seconds(60),
      retentionPeriod: cdk.Duration.days(4),
      encryption: sqs.QueueEncryption.KMS_MANAGED,
      deadLetterQueue: {
        queue: notificationDLQ,
        maxReceiveCount: 5,
      },
    });

    // Lead Processing Queue - for exhibitor lead capture
    const leadProcessingQueue = new sqs.Queue(this, "LeadProcessingQueue", {
      queueName: `vem-${props.environment}-lead-processing`,
      visibilityTimeout: cdk.Duration.seconds(120),
      retentionPeriod: cdk.Duration.days(7),
      encryption: sqs.QueueEncryption.KMS_MANAGED,
    });

    // ==========================================
    // SNS TOPICS
    // ==========================================

    // Notification Fan-out Topic
    this.notificationTopic = new sns.Topic(this, "NotificationTopic", {
      topicName: `vem-${props.environment}-notifications`,
      displayName: "VEM Notifications",
    });

    // Subscribe notification queue to topic
    this.notificationTopic.addSubscription(
      new subscriptions.SqsSubscription(this.notificationQueue, {
        filterPolicy: {
          priority: sns.SubscriptionFilter.stringFilter({
            allowlist: ["HIGH", "MEDIUM", "LOW"],
          }),
        },
      }),
    );

    // High Priority Notifications Topic (for urgent alerts)
    const urgentNotificationsTopic = new sns.Topic(
      this,
      "UrgentNotificationsTopic",
      {
        topicName: `vem-${props.environment}-urgent-notifications`,
        displayName: "VEM Urgent Notifications",
      },
    );

    // ==========================================
    // EVENTBRIDGE RULES
    // ==========================================

    // Rule: Route all Ticketing events to Analytics
    new events.Rule(this, "TicketingToAnalyticsRule", {
      eventBus: this.domainEventBus,
      ruleName: `vem-${props.environment}-ticketing-to-analytics`,
      eventPattern: {
        source: ["vem.ticketing"],
      },
      targets: [new targets.SqsQueue(this.analyticsQueue)],
    });

    // Rule: Route OrderConfirmed to Notifications
    new events.Rule(this, "OrderConfirmedNotificationRule", {
      eventBus: this.domainEventBus,
      ruleName: `vem-${props.environment}-order-confirmed-notification`,
      eventPattern: {
        source: ["vem.ticketing.orders"],
        detailType: ["OrderConfirmed"],
      },
      targets: [
        new targets.SnsTopic(this.notificationTopic, {
          message: events.RuleTargetInput.fromObject({
            type: "ORDER_CONFIRMATION",
            priority: "HIGH",
            payload: events.EventField.fromPath("$.detail"),
          }),
        }),
      ],
    });

    // Rule: Route LeadCaptured to Lead Processing
    new events.Rule(this, "LeadCapturedRule", {
      eventBus: this.domainEventBus,
      ruleName: `vem-${props.environment}-lead-captured`,
      eventPattern: {
        source: ["vem.exhibition.leads"],
        detailType: ["LeadCaptured"],
      },
      targets: [new targets.SqsQueue(leadProcessingQueue)],
    });

    // Rule: Route BoothVisit events to Analytics
    new events.Rule(this, "BoothVisitAnalyticsRule", {
      eventBus: this.domainEventBus,
      ruleName: `vem-${props.environment}-booth-visit-analytics`,
      eventPattern: {
        source: ["vem.exhibition.visits"],
        detailType: ["BoothVisitStarted", "BoothVisitEnded"],
      },
      targets: [new targets.SqsQueue(this.analyticsQueue)],
    });

    // Rule: Route MatchSuggested to Notifications
    new events.Rule(this, "MatchSuggestedNotificationRule", {
      eventBus: this.domainEventBus,
      ruleName: `vem-${props.environment}-match-suggested-notification`,
      eventPattern: {
        source: ["vem.networking"],
        detailType: ["MatchSuggested"],
      },
      targets: [
        new targets.SnsTopic(this.notificationTopic, {
          message: events.RuleTargetInput.fromObject({
            type: "MATCH_SUGGESTION",
            priority: "MEDIUM",
            payload: events.EventField.fromPath("$.detail"),
          }),
        }),
      ],
    });

    // Rule: Route MeetingRequested to Notifications
    new events.Rule(this, "MeetingRequestedNotificationRule", {
      eventBus: this.domainEventBus,
      ruleName: `vem-${props.environment}-meeting-requested-notification`,
      eventPattern: {
        source: ["vem.networking"],
        detailType: ["MeetingRequested"],
      },
      targets: [
        new targets.SnsTopic(this.notificationTopic, {
          message: events.RuleTargetInput.fromObject({
            type: "MEETING_REQUEST",
            priority: "HIGH",
            payload: events.EventField.fromPath("$.detail"),
          }),
        }),
      ],
    });

    // Rule: All events to CloudWatch Logs for debugging
    const eventLogGroup = new logs.LogGroup(this, "EventLogGroup", {
      logGroupName: `/vem/${props.environment}/domain-events`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    new events.Rule(this, "AllEventsToLogsRule", {
      eventBus: this.domainEventBus,
      ruleName: `vem-${props.environment}-all-events-to-logs`,
      eventPattern: {
        source: [{ prefix: "vem." }] as any,
      },
      targets: [new targets.CloudWatchLogGroup(eventLogGroup)],
    });

    // Example EventBridge -> Lambda consumer using the EventHandler construct
    new EventHandler(this, "OrderConfirmedHandler", {
      environment: props.environment,
      eventBus: this.domainEventBus,
      handlerPath: "../../src/handlers/events/order-confirmed.ts",
      functionName: `vem-${props.environment}-order-confirmed-handler`,
      eventPattern: {
        source: ["vem.ticketing.orders"],
        detailType: ["OrderConfirmed"],
      },
    });

    // ==========================================
    // DYNAMODB STREAM PROCESSOR
    // ==========================================

    // Lambda to process DynamoDB Streams and publish domain events
    const streamProcessorLambda = new lambdaNodejs.NodejsFunction(
      this,
      "StreamProcessorLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/events/stream-processor.ts",
        ),
        functionName: `vem-${props.environment}-stream-processor`,
        timeout: cdk.Duration.seconds(30),
        memorySize: 512,
        environment: {
          ENVIRONMENT: props.environment,
          DOMAIN_EVENT_BUS_NAME: this.domainEventBus.eventBusName,
        },
        bundling: {
          minify: true,
          sourceMap: true,
        },
      },
    );

    // Grant permissions to publish to EventBridge
    this.domainEventBus.grantPutEventsTo(streamProcessorLambda);

    // Add DynamoDB Stream as event source
    streamProcessorLambda.addEventSourceMapping("DynamoDBStreamSource", {
      eventSourceArn: props.mainTableStreamArn,
      startingPosition: lambda.StartingPosition.TRIM_HORIZON,
      batchSize: 100,
      maxBatchingWindow: cdk.Duration.seconds(5),
      retryAttempts: 3,
      bisectBatchOnError: true,
      reportBatchItemFailures: true,
    });

    // ==========================================
    // NOTIFICATION PROCESSING LAMBDAS
    // ==========================================

    // Content Personalizer
    const contentPersonalizerLambda = new lambdaNodejs.NodejsFunction(
      this,
      "ContentPersonalizerLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/events/content-personalizer.ts",
        ),
        functionName: `vem-${props.environment}-content-personalizer`,
        timeout: cdk.Duration.seconds(10),
        memorySize: 256,
        environment: {
          ENVIRONMENT: props.environment,
          MAIN_TABLE_NAME: props.mainTableName,
        },
        bundling: { minify: true, sourceMap: true },
      },
    );

    // Quiet Hours Filter
    const quietHoursFilterLambda = new lambdaNodejs.NodejsFunction(
      this,
      "QuietHoursFilterLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/events/quiet-hours-filter.ts",
        ),
        functionName: `vem-${props.environment}-quiet-hours-filter`,
        timeout: cdk.Duration.seconds(10),
        memorySize: 256,
        environment: {
          ENVIRONMENT: props.environment,
          MAIN_TABLE_NAME: props.mainTableName,
          NOTIFICATION_QUEUE_URL: this.notificationQueue.queueUrl,
        },
        bundling: { minify: true, sourceMap: true },
      },
    );

    // Delivery Tracker
    const deliveryTrackerLambda = new lambdaNodejs.NodejsFunction(
      this,
      "DeliveryTrackerLambda",
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: "handler",
        entry: path.join(
          __dirname,
          "../../src/handlers/events/delivery-tracker.ts",
        ),
        functionName: `vem-${props.environment}-delivery-tracker`,
        timeout: cdk.Duration.seconds(30),
        memorySize: 256,
        environment: {
          ENVIRONMENT: props.environment,
          MAIN_TABLE_NAME: props.mainTableName,
          DOMAIN_EVENT_BUS_NAME: this.domainEventBus.eventBusName,
        },
        bundling: { minify: true, sourceMap: true },
      },
    );

    // Permissions

    props.mainTable.grantReadData(contentPersonalizerLambda);

    props.mainTable.grantReadData(quietHoursFilterLambda);
    this.notificationQueue.grantSendMessages(quietHoursFilterLambda);

    props.mainTable.grantReadWriteData(deliveryTrackerLambda);
    this.domainEventBus.grantPutEventsTo(deliveryTrackerLambda);

    // DeliveryTracker SNS Subscription
    this.notificationTopic.addSubscription(
      new subscriptions.LambdaSubscription(deliveryTrackerLambda),
    );

    // SES and Pinpoint route bounce/delivery/complaint events through SNS
    this.notificationTopic.addSubscription(
      new subscriptions.LambdaSubscription(deliveryTrackerLambda, {
        filterPolicy: {
          // Only route delivery receipt event types to this Lambda
          priority: sns.SubscriptionFilter.stringFilter({
            allowlist: ["HIGH", "MEDIUM", "LOW"],
          }),
        },
      }),
    );

    // ==========================================
    // SSM PARAMETERS
    // ==========================================

    new ssm.StringParameter(this, "DomainEventBusNameParam", {
      parameterName: `/vem/${props.environment}/domain-event-bus-name`,
      stringValue: this.domainEventBus.eventBusName,
    });

    new ssm.StringParameter(this, "DomainEventBusArnParam", {
      parameterName: `/vem/${props.environment}/domain-event-bus-arn`,
      stringValue: this.domainEventBus.eventBusArn,
    });

    new ssm.StringParameter(this, "AnalyticsQueueUrlParam", {
      parameterName: `/vem/${props.environment}/analytics-queue-url`,
      stringValue: this.analyticsQueue.queueUrl,
    });

    new ssm.StringParameter(this, "NotificationQueueUrlParam", {
      parameterName: `/vem/${props.environment}/notification-queue-url`,
      stringValue: this.notificationQueue.queueUrl,
    });

    new ssm.StringParameter(this, "NotificationTopicArnParam", {
      parameterName: `/vem/${props.environment}/notification-topic-arn`,
      stringValue: this.notificationTopic.topicArn,
    });

    // ==========================================
    // OUTPUTS
    // ==========================================

    new cdk.CfnOutput(this, "DomainEventBusName", {
      value: this.domainEventBus.eventBusName,
    });

    new cdk.CfnOutput(this, "IntegrationEventBusName", {
      value: this.integrationEventBus.eventBusName,
    });

    new cdk.CfnOutput(this, "AnalyticsQueueUrl", {
      value: this.analyticsQueue.queueUrl,
    });

    new cdk.CfnOutput(this, "NotificationQueueUrl", {
      value: this.notificationQueue.queueUrl,
    });

    new cdk.CfnOutput(this, "NotificationTopicArn", {
      value: this.notificationTopic.topicArn,
    });

    new cdk.CfnOutput(this, "UrgentNotificationsTopicArn", {
      value: urgentNotificationsTopic.topicArn,
    });
  }
}
