import * as cdk from 'aws-cdk-lib';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import { Construct } from 'constructs';
import * as path from 'path';

export interface EventHandlerProps {
  environment: 'development' | 'staging' | 'production';
  eventBus: events.IEventBus;
  handlerPath: string;
  functionName: string;
  eventPattern: events.EventPattern;
  ruleName?: string;
  timeout?: cdk.Duration;
  memorySize?: number;
  environmentVariables?: Record<string, string>;
}

export class EventHandler extends Construct {
  public readonly handler: lambdaNodejs.NodejsFunction;
  public readonly rule: events.Rule;

  constructor(scope: Construct, id: string, props: EventHandlerProps) {
    super(scope, id);

    this.handler = new lambdaNodejs.NodejsFunction(this, 'Handler', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'handler',
      entry: path.join(__dirname, props.handlerPath),
      functionName: props.functionName,
      timeout: props.timeout ?? cdk.Duration.seconds(30),
      memorySize: props.memorySize ?? 512,
      environment: {
        ENVIRONMENT: props.environment,
        ...props.environmentVariables,
      },
      bundling: {
        minify: true,
        sourceMap: true,
      },
    });

    this.rule = new events.Rule(this, 'Rule', {
      eventBus: props.eventBus,
      ruleName: props.ruleName ?? `${props.functionName}-rule`,
      eventPattern: props.eventPattern,
      targets: [new targets.LambdaFunction(this.handler)],
    });
  }
}
