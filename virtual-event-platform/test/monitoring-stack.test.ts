import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as apigatewayv2 from 'aws-cdk-lib/aws-apigatewayv2';
import * as events from 'aws-cdk-lib/aws-events';
import { MonitoringStack } from '../lib/stacks/monitoring-stack';
import { describe, beforeAll, test, expect } from '@jest/globals';

describe('MonitoringStack', () => {
  let template: Template;

  beforeAll(() => {
    const app = new cdk.App();
    const parentStack = new cdk.Stack(app, 'ParentStack');

    const mainTable = new dynamodb.Table(parentStack, 'MockTable', {
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
    });

    const analyticsStream = new kinesis.Stream(parentStack, 'MockStream');

    const httpApi = new apigatewayv2.HttpApi(parentStack, 'MockApi');

    const domainEventBus = new events.EventBus(parentStack, 'MockEventBus');

    const stack = new MonitoringStack(app, 'TestMonitoringStack', {
      environment: 'development',
      mainTable,
      analyticsStream,
      httpApi,
      domainEventBus,
    });

    template = Template.fromStack(stack);
  });

  test('creates critical alert SNS topic', () => {
    template.hasResourceProperties('AWS::SNS::Topic', {
      TopicName: 'vem-development-critical-alerts',
    });
  });

  test('creates warning alert SNS topic', () => {
    template.hasResourceProperties('AWS::SNS::Topic', {
      TopicName: 'vem-development-warning-alerts',
    });
  });

  test('creates CloudWatch dashboard', () => {
    template.hasResourceProperties('AWS::CloudWatch::Dashboard', {
      DashboardName: 'VEM-development-Overview',
    });
  });

  test('creates API 5xx alarm', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'VEM-development-API-5xx-High',
    });
  });

  test('creates DynamoDB throttle alarm', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'VEM-development-DynamoDB-Throttling',
    });
  });

  test('creates Kinesis consumer lag alarm', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'VEM-development-Kinesis-Consumer-Lag',
    });
  });

  test('creates Lambda error alarm', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'VEM-development-Lambda-Errors-High',
    });
  });

 test('creates composite alarm', () => {
  template.hasResourceProperties('AWS::CloudWatch::CompositeAlarm', {
    AlarmName: 'VEM-development-Critical-System-Health',
  });
});
});