import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as apigatewayv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export interface MonitoringStackProps extends cdk.StackProps {
  environment: 'development' | 'staging' | 'production';
  mainTable: dynamodb.ITable;
  analyticsStream: kinesis.IStream;
  httpApi: apigatewayv2.IHttpApi;
  domainEventBus: events.IEventBus;
}

export class MonitoringStack extends cdk.Stack {
  public readonly alertTopic: sns.Topic;
  public readonly dashboard: cloudwatch.Dashboard;

  constructor(scope: Construct, id: string, props: MonitoringStackProps) {
    super(scope, id, props);

    // ==========================================
    // ALERTING SNS TOPICS
    // ==========================================

    this.alertTopic = new sns.Topic(this, 'CriticalAlertTopic', {
      topicName: `vem-${props.environment}-critical-alerts`,
      displayName: 'VEM Critical Alerts',
    });

    const warningTopic = new sns.Topic(this, 'WarningAlertTopic', {
      topicName: `vem-${props.environment}-warning-alerts`,
      displayName: 'VEM Warning Alerts',
    });

    if (props.environment === 'production') {
      const opsEmail = ssm.StringParameter.valueForStringParameter(
        this,
        `/vem/${props.environment}/ops-email`
      );

      this.alertTopic.addSubscription(
        new snsSubscriptions.EmailSubscription(opsEmail)
      );
    }

    // ==========================================
    // CLOUDWATCH LOG GROUPS WITH METRIC FILTERS
    // ==========================================

    const applicationLogGroup = logs.LogGroup.fromLogGroupName(
      this,
      'ApplicationLogGroup',
      `/vem/${props.environment}/application`
    );

    new logs.MetricFilter(this, 'ErrorMetricFilter', {
      logGroup: applicationLogGroup,
      metricNamespace: 'VEM/Application',
      metricName: 'ErrorCount',
      filterPattern: logs.FilterPattern.anyTerm('ERROR', 'Error', 'error'),
      metricValue: '1',
    });

    new logs.MetricFilter(this, 'WarningMetricFilter', {
      logGroup: applicationLogGroup,
      metricNamespace: 'VEM/Application',
      metricName: 'WarningCount',
      filterPattern: logs.FilterPattern.anyTerm('WARN', 'Warning', 'warning'),
      metricValue: '1',
    });

    // ==========================================
    // MAIN DASHBOARD
    // ==========================================

    this.dashboard = new cloudwatch.Dashboard(this, 'MainDashboard', {
      dashboardName: `VEM-${props.environment}-Overview`,
      periodOverride: cloudwatch.PeriodOverride.AUTO,
    });

    // ==========================================
    // DASHBOARD: HEADER
    // ==========================================

    this.dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: `# 🎪 Virtual Events Management Platform - ${props.environment.toUpperCase()}\n\n**Dashboard Updated:** ${new Date().toISOString()}\n| Quick Links | Status |\n|-------------|--------|\n| [API Gateway Console](https://console.aws.amazon.com/apigateway) | [CloudWatch Logs](https://console.aws.amazon.com/cloudwatch/home#logsV2:log-groups) |\n| [DynamoDB Console](https://console.aws.amazon.com/dynamodb) | [EventBridge](https://console.aws.amazon.com/events) |`,
        width: 24,
        height: 4,
      })
    );

    // ==========================================
    // DASHBOARD: API GATEWAY METRICS
    // ==========================================

    this.dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: '## 🌐 API Gateway Metrics',
        width: 24,
        height: 1,
      })
    );

    const apiRequestMetric = new cloudwatch.Metric({
      namespace: 'AWS/ApiGateway',
      metricName: 'Count',
      dimensionsMap: { ApiId: props.httpApi.apiId },
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
    });

    const apiLatencyP50 = new cloudwatch.Metric({
      namespace: 'AWS/ApiGateway',
      metricName: 'Latency',
      dimensionsMap: { ApiId: props.httpApi.apiId },
      statistic: 'p50',
      period: cdk.Duration.minutes(1),
      label: 'p50',
    });

    const apiLatencyP90 = new cloudwatch.Metric({
      namespace: 'AWS/ApiGateway',
      metricName: 'Latency',
      dimensionsMap: { ApiId: props.httpApi.apiId },
      statistic: 'p90',
      period: cdk.Duration.minutes(1),
      label: 'p90',
    });

    const apiLatencyP99 = new cloudwatch.Metric({
      namespace: 'AWS/ApiGateway',
      metricName: 'Latency',
      dimensionsMap: { ApiId: props.httpApi.apiId },
      statistic: 'p99',
      period: cdk.Duration.minutes(1),
      label: 'p99',
    });

    const api4xxMetric = new cloudwatch.Metric({
      namespace: 'AWS/ApiGateway',
      metricName: '4xx',
      dimensionsMap: { ApiId: props.httpApi.apiId },
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
      color: '#ff7f0e',
    });

    const api5xxMetric = new cloudwatch.Metric({
      namespace: 'AWS/ApiGateway',
      metricName: '5xx',
      dimensionsMap: { ApiId: props.httpApi.apiId },
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
      color: '#d62728',
    });

    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'API Requests (per minute)',
        left: [apiRequestMetric],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'API Latency (p50, p90, p99)',
        left: [apiLatencyP50, apiLatencyP90, apiLatencyP99],
        width: 8,
        height: 6,
        leftYAxis: { min: 0, label: 'Milliseconds' },
      }),
      new cloudwatch.GraphWidget({
        title: 'API Errors (4xx, 5xx)',
        left: [api4xxMetric, api5xxMetric],
        width: 8,
        height: 6,
        leftYAxis: { min: 0 },
      })
    );

    // ==========================================
    // DASHBOARD: DYNAMODB METRICS
    // ==========================================

    this.dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: '## 🗄️ DynamoDB Metrics',
        width: 24,
        height: 1,
      })
    );

    const dynamoReadCapacity = props.mainTable.metricConsumedReadCapacityUnits({
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
      label: 'Read Capacity',
    });

    const dynamoWriteCapacity = props.mainTable.metricConsumedWriteCapacityUnits({
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
      label: 'Write Capacity',
    });

    const dynamoThrottledRequests = new cloudwatch.Metric({
      namespace: 'AWS/DynamoDB',
      metricName: 'ThrottledRequests',
      dimensionsMap: { TableName: props.mainTable.tableName },
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
    });

    const dynamoUserErrors = new cloudwatch.Metric({
      namespace: 'AWS/DynamoDB',
      metricName: 'UserErrors',
      dimensionsMap: { TableName: props.mainTable.tableName },
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
    });

    const dynamoSystemErrors = new cloudwatch.Metric({
      namespace: 'AWS/DynamoDB',
      metricName: 'SystemErrors',
      dimensionsMap: { TableName: props.mainTable.tableName },
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
    });

    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'DynamoDB Consumed Capacity',
        left: [dynamoReadCapacity, dynamoWriteCapacity],
        width: 8,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'DynamoDB Throttled Requests',
        left: [dynamoThrottledRequests],
        width: 8,
        height: 6,
        leftYAxis: { min: 0 },
      }),
      new cloudwatch.GraphWidget({
        title: 'DynamoDB Errors',
        left: [dynamoUserErrors, dynamoSystemErrors],
        width: 8,
        height: 6,
      })
    );

    // ==========================================
    // DASHBOARD: KINESIS ANALYTICS STREAM
    // ==========================================

    this.dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: '## 📊 Kinesis Analytics Stream',
        width: 24,
        height: 1,
      })
    );

    const kinesisIncomingRecords = new cloudwatch.Metric({
      namespace: 'AWS/Kinesis',
      metricName: 'IncomingRecords',
      dimensionsMap: { StreamName: props.analyticsStream.streamName },
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
    });

    const kinesisIncomingBytes = new cloudwatch.Metric({
      namespace: 'AWS/Kinesis',
      metricName: 'IncomingBytes',
      dimensionsMap: { StreamName: props.analyticsStream.streamName },
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
    });

    const kinesisIteratorAge = new cloudwatch.Metric({
      namespace: 'AWS/Kinesis',
      metricName: 'GetRecords.IteratorAgeMilliseconds',
      dimensionsMap: { StreamName: props.analyticsStream.streamName },
      statistic: 'Maximum',
      period: cdk.Duration.minutes(1),
    });

    const kinesisWriteProvisionedThroughputExceeded = new cloudwatch.Metric({
      namespace: 'AWS/Kinesis',
      metricName: 'WriteProvisionedThroughputExceeded',
      dimensionsMap: { StreamName: props.analyticsStream.streamName },
      statistic: 'Sum',
      period: cdk.Duration.minutes(1),
    });

    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Kinesis Incoming Records',
        left: [kinesisIncomingRecords],
        width: 6,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Kinesis Incoming Bytes',
        left: [kinesisIncomingBytes],
        width: 6,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Kinesis Iterator Age (Consumer Lag)',
        left: [kinesisIteratorAge],
        width: 6,
        height: 6,
        leftYAxis: { label: 'Milliseconds' },
      }),
      new cloudwatch.GraphWidget({
        title: 'Kinesis Throughput Exceeded',
        left: [kinesisWriteProvisionedThroughputExceeded],
        width: 6,
        height: 6,
      })
    );

    // ==========================================
    // DASHBOARD: BUSINESS METRICS
    // ==========================================

    this.dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: '## 📈 Business Metrics (Custom)',
        width: 24,
        height: 1,
      })
    );

    const ordersCreatedMetric = new cloudwatch.Metric({
      namespace: 'VEM/Business',
      metricName: 'OrdersCreated',
      statistic: 'Sum',
      period: cdk.Duration.hours(1),
    });

    const ticketsCheckedInMetric = new cloudwatch.Metric({
      namespace: 'VEM/Business',
      metricName: 'TicketsCheckedIn',
      statistic: 'Sum',
      period: cdk.Duration.hours(1),
    });

    const boothVisitsMetric = new cloudwatch.Metric({
      namespace: 'VEM/Business',
      metricName: 'BoothVisits',
      statistic: 'Sum',
      period: cdk.Duration.hours(1),
    });

    const leadsCapturedMetric = new cloudwatch.Metric({
      namespace: 'VEM/Business',
      metricName: 'LeadsCaptured',
      statistic: 'Sum',
      period: cdk.Duration.hours(1),
    });

    const meetingsScheduledMetric = new cloudwatch.Metric({
      namespace: 'VEM/Business',
      metricName: 'MeetingsScheduled',
      statistic: 'Sum',
      period: cdk.Duration.hours(1),
    });

    const chatMessagesSentMetric = new cloudwatch.Metric({
      namespace: 'VEM/Business',
      metricName: 'ChatMessagesSent',
      statistic: 'Sum',
      period: cdk.Duration.hours(1),
    });

    this.dashboard.addWidgets(
      new cloudwatch.SingleValueWidget({
        title: 'Orders (Last Hour)',
        metrics: [ordersCreatedMetric],
        width: 4,
        height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title: 'Check-ins (Last Hour)',
        metrics: [ticketsCheckedInMetric],
        width: 4,
        height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title: 'Booth Visits (Last Hour)',
        metrics: [boothVisitsMetric],
        width: 4,
        height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title: 'Leads Captured (Last Hour)',
        metrics: [leadsCapturedMetric],
        width: 4,
        height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title: 'Meetings Scheduled (Last Hour)',
        metrics: [meetingsScheduledMetric],
        width: 4,
        height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title: 'Chat Messages (Last Hour)',
        metrics: [chatMessagesSentMetric],
        width: 4,
        height: 4,
      })
    );

    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Business Activity Over Time',
        left: [
          ordersCreatedMetric,
          ticketsCheckedInMetric,
          boothVisitsMetric,
          leadsCapturedMetric,
        ],
        width: 24,
        height: 6,
        period: cdk.Duration.hours(1),
      })
    );

    // ==========================================
    // DASHBOARD: LAMBDA METRICS
    // ==========================================

    this.dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: '## ⚡ Lambda Function Metrics',
        width: 24,
        height: 1,
      })
    );

    const lambdaInvocations = new cloudwatch.Metric({
      namespace: 'AWS/Lambda',
      metricName: 'Invocations',
      statistic: 'Sum',
      period: cdk.Duration.minutes(5),
    });

    const lambdaErrors = new cloudwatch.Metric({
      namespace: 'AWS/Lambda',
      metricName: 'Errors',
      statistic: 'Sum',
      period: cdk.Duration.minutes(5),
    });

    const lambdaThrottles = new cloudwatch.Metric({
      namespace: 'AWS/Lambda',
      metricName: 'Throttles',
      statistic: 'Sum',
      period: cdk.Duration.minutes(5),
    });

    const lambdaDuration = new cloudwatch.Metric({
      namespace: 'AWS/Lambda',
      metricName: 'Duration',
      statistic: 'Average',
      period: cdk.Duration.minutes(5),
    });

    const lambdaConcurrentExecutions = new cloudwatch.Metric({
      namespace: 'AWS/Lambda',
      metricName: 'ConcurrentExecutions',
      statistic: 'Maximum',
      period: cdk.Duration.minutes(5),
    });

    this.dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Lambda Invocations',
        left: [lambdaInvocations],
        width: 6,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Lambda Errors & Throttles',
        left: [lambdaErrors, lambdaThrottles],
        width: 6,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Lambda Duration (avg)',
        left: [lambdaDuration],
        width: 6,
        height: 6,
        leftYAxis: { label: 'Milliseconds' },
      }),
      new cloudwatch.GraphWidget({
        title: 'Lambda Concurrent Executions',
        left: [lambdaConcurrentExecutions],
        width: 6,
        height: 6,
      })
    );

    // ==========================================
    // ALARMS: CRITICAL
    // ==========================================

    const api5xxAlarm = new cloudwatch.Alarm(this, 'Api5xxAlarm', {
      alarmName: `VEM-${props.environment}-API-5xx-High`,
      alarmDescription: 'API 5xx error rate is critically high',
      metric: api5xxMetric,
      threshold: props.environment === 'production' ? 10 : 50,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    api5xxAlarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertTopic));
    api5xxAlarm.addOkAction(new cloudwatchActions.SnsAction(this.alertTopic));

    const apiLatencyAlarm = new cloudwatch.Alarm(this, 'ApiLatencyAlarm', {
      alarmName: `VEM-${props.environment}-API-Latency-High`,
      alarmDescription: 'API p99 latency exceeds 3 seconds',
      metric: apiLatencyP99,
      threshold: 3000,
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    apiLatencyAlarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertTopic));

    const dynamoThrottleAlarm = new cloudwatch.Alarm(this, 'DynamoThrottleAlarm', {
      alarmName: `VEM-${props.environment}-DynamoDB-Throttling`,
      alarmDescription: 'DynamoDB requests are being throttled',
      metric: dynamoThrottledRequests,
      threshold: 1,
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    dynamoThrottleAlarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertTopic));

    const dynamoSystemErrorAlarm = new cloudwatch.Alarm(this, 'DynamoSystemErrorAlarm', {
      alarmName: `VEM-${props.environment}-DynamoDB-SystemErrors`,
      alarmDescription: 'DynamoDB is experiencing system errors',
      metric: dynamoSystemErrors,
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    dynamoSystemErrorAlarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertTopic));

    const kinesisLagAlarm = new cloudwatch.Alarm(this, 'KinesisLagAlarm', {
      alarmName: `VEM-${props.environment}-Kinesis-Consumer-Lag`,
      alarmDescription: 'Kinesis consumer is falling behind (iterator age > 5 minutes)',
      metric: kinesisIteratorAge,
      threshold: 300000,
      evaluationPeriods: 3,
      datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    kinesisLagAlarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertTopic));

    const kinesisThroughputAlarm = new cloudwatch.Alarm(this, 'KinesisThroughputAlarm', {
      alarmName: `VEM-${props.environment}-Kinesis-Throughput-Exceeded`,
      alarmDescription: 'Kinesis write throughput is being exceeded',
      metric: kinesisWriteProvisionedThroughputExceeded,
      threshold: 1,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    kinesisThroughputAlarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertTopic));

    const lambdaErrorAlarm = new cloudwatch.Alarm(this, 'LambdaErrorAlarm', {
      alarmName: `VEM-${props.environment}-Lambda-Errors-High`,
      alarmDescription: 'Lambda error rate is high',
      metric: lambdaErrors,
      threshold: props.environment === 'production' ? 10 : 50,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    lambdaErrorAlarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertTopic));

    const lambdaThrottleAlarm = new cloudwatch.Alarm(this, 'LambdaThrottleAlarm', {
      alarmName: `VEM-${props.environment}-Lambda-Throttles`,
      alarmDescription: 'Lambda functions are being throttled',
      metric: lambdaThrottles,
      threshold: 1,
      evaluationPeriods: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    lambdaThrottleAlarm.addAlarmAction(new cloudwatchActions.SnsAction(warningTopic));

    // ==========================================
    // ALARMS: WARNING
    // ==========================================

    const api4xxWarning = new cloudwatch.Alarm(this, 'Api4xxWarning', {
      alarmName: `VEM-${props.environment}-API-4xx-Warning`,
      alarmDescription: 'API 4xx error rate is elevated (may indicate client issues)',
      metric: api4xxMetric,
      threshold: 100,
      evaluationPeriods: 5,
      datapointsToAlarm: 3,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    api4xxWarning.addAlarmAction(new cloudwatchActions.SnsAction(warningTopic));

    // ==========================================
    // COMPOSITE ALARMS
    // ==========================================

    const criticalCompositeAlarm = new cloudwatch.CompositeAlarm(this, 'CriticalCompositeAlarm', {
      compositeAlarmName: `VEM-${props.environment}-Critical-System-Health`,
      alarmRule: cloudwatch.AlarmRule.anyOf(
        api5xxAlarm,
        dynamoSystemErrorAlarm,
        dynamoThrottleAlarm
      ),
      alarmDescription: 'Critical system health issue detected',
    });
    criticalCompositeAlarm.addAlarmAction(new cloudwatchActions.SnsAction(this.alertTopic));

    // ==========================================
    // ALARM STATUS WIDGET
    // ==========================================

    this.dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: '## 🚨 Alarm Status',
        width: 24,
        height: 1,
      })
    );

    this.dashboard.addWidgets(
      new cloudwatch.AlarmStatusWidget({
        title: 'Critical Alarms',
        alarms: [
          api5xxAlarm,
          apiLatencyAlarm,
          dynamoThrottleAlarm,
          dynamoSystemErrorAlarm,
          kinesisLagAlarm,
          lambdaErrorAlarm,
        ],
        width: 12,
        height: 4,
      }),
      new cloudwatch.AlarmStatusWidget({
        title: 'Warning Alarms',
        alarms: [
          api4xxWarning,
          lambdaThrottleAlarm,
          kinesisThroughputAlarm,
        ],
        width: 12,
        height: 4,
      })
    );

    // ==========================================
    // SSM PARAMETERS
    // ==========================================

    new ssm.StringParameter(this, 'AlertTopicArnParam', {
      parameterName: `/vem/${props.environment}/alert-topic-arn`,
      stringValue: this.alertTopic.topicArn,
    });

    new ssm.StringParameter(this, 'DashboardNameParam', {
      parameterName: `/vem/${props.environment}/dashboard-name`,
      stringValue: this.dashboard.dashboardName,
    });

    // ==========================================
    // OUTPUTS
    // ==========================================

    new cdk.CfnOutput(this, 'AlertTopicArn', {
      value: this.alertTopic.topicArn,
      description: 'Critical Alert SNS Topic ARN',
    });

    new cdk.CfnOutput(this, 'DashboardUrl', {
      value: `https://${this.region}.console.aws.amazon.com/cloudwatch/home?region=${this.region}#dashboards:name=${this.dashboard.dashboardName}`,
      description: 'CloudWatch Dashboard URL',
    });
  }
}