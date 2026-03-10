// lib/stacks/core-stack.ts
import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
export interface CoreStackProps extends cdk.StackProps {
    environment: 'development' | 'staging' | 'production';
    domainName: string;
}
export class CoreStack extends cdk.Stack {
    public readonly assetsBucket: s3.Bucket;
    public readonly uploadsBucket: s3.Bucket;
    public readonly distribution: cloudfront.Distribution;
    public readonly encryptionKey: kms.Key;
    public readonly logGroup: logs.LogGroup;
    constructor(scope: Construct, id: string, props: CoreStackProps) {
        super(scope, id, props);
        // KMS Key for encryption at rest
        this.encryptionKey = new kms.Key(this, 'EncryptionKey', {
            alias: `${props.environment}/vem/master-key`,
            description: 'Master encryption key for Virtual Events Platform',
            enableKeyRotation: true,
            removalPolicy: props.environment === 'production'
                ? cdk.RemovalPolicy.RETAIN
                : cdk.RemovalPolicy.DESTROY,
        });
        // CloudWatch Log Group for centralized logging
        this.logGroup = new logs.LogGroup(this, 'CentralLogGroup', {
            logGroupName: `/vem/${props.environment}/application`,
            retention: props.environment === 'production'
                ? logs.RetentionDays.ONE_YEAR
                : logs.RetentionDays.ONE_MONTH,
            encryptionKey: this.encryptionKey,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
        });
        // S3 Bucket for static assets (3D models, images, documents)
        this.assetsBucket = new s3.Bucket(this, 'AssetsBucket', {
            bucketName: `vem-${props.environment}-assets-${this.account}`,
            encryption: s3.BucketEncryption.KMS,
            encryptionKey: this.encryptionKey,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            versioned: true,
            cors: [
                {
                    allowedMethods: [s3.HttpMethods.GET, s3.HttpMethods.HEAD],
                    allowedOrigins: [`https://${props.domainName}`, 'http://localhost:3000'],
                    allowedHeaders: ['*'],
                    maxAge: 3600,
                },
            ],
            lifecycleRules: [
                {
                    id: 'MoveToInfrequentAccess',
                    transitions: [
                        {
                            storageClass: s3.StorageClass.INTELLIGENT_TIERING,
                            transitionAfter: cdk.Duration.days(30),
                        },
                    ],
                },
                {
                    id: 'CleanupOldVersions',
                    noncurrentVersionExpiration: cdk.Duration.days(90),
                },
            ],
            removalPolicy: cdk.RemovalPolicy.RETAIN,
        });
        // S3 Bucket for user uploads (exhibitor booth customizations, documents)
        this.uploadsBucket = new s3.Bucket(this, 'UploadsBucket', {
            bucketName: `vem-${props.environment}-uploads-${this.account}`,
            encryption: s3.BucketEncryption.KMS,
            encryptionKey: this.encryptionKey,
            blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
            versioned: true,
            cors: [
                {
                    allowedMethods: [
                        s3.HttpMethods.GET,
                        s3.HttpMethods.PUT,
                        s3.HttpMethods.POST,
                    ],
                    allowedOrigins: [`https://${props.domainName}`, 'http://localhost:3000'],
                    allowedHeaders: ['*'],
                    exposedHeaders: ['ETag'],
                    maxAge: 3600,
                },
            ],
            lifecycleRules: [
                {
                    id: 'AbortIncompleteMultipartUpload',
                    abortIncompleteMultipartUploadAfter: cdk.Duration.days(7),
                },
                {
                    id: 'ExpireTemporaryUploads',
                    prefix: 'temp/',
                    expiration: cdk.Duration.days(1),
                },
            ],
            removalPolicy: cdk.RemovalPolicy.RETAIN,
        });
        // WAF Web ACL for CloudFront
        const webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
            name: `vem-${props.environment}-waf`,
            scope: 'CLOUDFRONT',
            defaultAction: { allow: {} },
            visibilityConfig: {
                cloudWatchMetricsEnabled: true,
                metricName: `vem-${props.environment}-waf`,
                sampledRequestsEnabled: true,
            },
            rules: [
                // AWS Managed Rules - Common Rule Set
                {
                    name: 'AWS-AWSManagedRulesCommonRuleSet',
                    priority: 1,
                    overrideAction: { none: {} },
                    statement: {
                        managedRuleGroupStatement: {
                            vendorName: 'AWS',
                            name: 'AWSManagedRulesCommonRuleSet',
                        },
                    },
                    visibilityConfig: {
                        cloudWatchMetricsEnabled: true,
                        metricName: 'AWS-AWSManagedRulesCommonRuleSet',
                        sampledRequestsEnabled: true,
                    },
                },
                // Rate limiting rule
                {
                    name: 'RateLimitRule',
                    priority: 2,
                    action: { block: {} },
                    statement: {
                        rateBasedStatement: {
                            limit: 2000,
                            aggregateKeyType: 'IP',
                        },
                    },
                    visibilityConfig: {
                        cloudWatchMetricsEnabled: true,
                        metricName: 'RateLimitRule',
                        sampledRequestsEnabled: true,
                    },
                },
                // Bot Control
                {
                    name: 'AWS-AWSManagedRulesBotControlRuleSet',
                    priority: 3,
                    overrideAction: { none: {} },
                    statement: {
                        managedRuleGroupStatement: {
                            vendorName: 'AWS',
                            name: 'AWSManagedRulesBotControlRuleSet',
                        },
                    },
                    visibilityConfig: {
                        cloudWatchMetricsEnabled: true,
                        metricName: 'AWS-AWSManagedRulesBotControlRuleSet',
                        sampledRequestsEnabled: true,
                    },
                },
            ],
        });
        // CloudFront Origin Access Identity
        const originAccessIdentity = new cloudfront.OriginAccessIdentity(
            this,
            'OAI',
            {
                comment: `OAI for ${props.environment} Virtual Events Platform`,
            }
        );
        this.assetsBucket.grantRead(originAccessIdentity);
        // CloudFront Distribution
        this.distribution = new cloudfront.Distribution(this, 'Distribution', {
            comment: `Virtual Events Platform - ${props.environment}`,
            defaultBehavior: {
                origin: new origins.S3Origin(this.assetsBucket, {
                    originAccessIdentity,
                }),
                viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
                cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
                originRequestPolicy: cloudfront.OriginRequestPolicy.CORS_S3_ORIGIN,
                responseHeadersPolicy:
                    cloudfront.ResponseHeadersPolicy.CORS_ALLOW_ALL_ORIGINS,
                compress: true,
            },
            additionalBehaviors: {
                '/3d-assets/*': {
                    origin: new origins.S3Origin(this.assetsBucket, {
                        originAccessIdentity,
                    }),
                    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
                    cachePolicy: new cloudfront.CachePolicy(this, '3DAssetsCachePolicy', {
                        cachePolicyName: `vem-${props.environment}-3d-assets`,
                        minTtl: cdk.Duration.hours(1),
                        maxTtl: cdk.Duration.days(365),
                        defaultTtl: cdk.Duration.days(30),
                        enableAcceptEncodingGzip: true,
                        enableAcceptEncodingBrotli: true,
                    }),
                    compress: true,
                },
                '/uploads/*': {
                    origin: new origins.S3Origin(this.uploadsBucket, {
                        originAccessIdentity,
                    }),
                    viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
                    cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
                    originRequestPolicy: cloudfront.OriginRequestPolicy.CORS_S3_ORIGIN,
                },
            },
            webAclId: webAcl.attrArn,
            priceClass: props.environment === 'production'
                ? cloudfront.PriceClass.PRICE_CLASS_ALL
                : cloudfront.PriceClass.PRICE_CLASS_100,
            enableLogging: true,
            logBucket: new s3.Bucket(this, 'LogsBucket', {
                bucketName: `vem-${props.environment}-cf-logs-${this.account}`,
                ///Data Stack (DynamoDB)
                encryption: s3.BucketEncryption.S3_MANAGED,
                lifecycleRules: [
                    {
                        expiration: cdk.Duration.days(90),
                    },
                ],
                removalPolicy: cdk.RemovalPolicy.DESTROY,
                autoDeleteObjects: true,
            }),
        });
        // SSM Parameters for cross-stack references
        new ssm.StringParameter(this, 'AssetsBucketNameParam', {
            parameterName: `/vem/${props.environment}/assets-bucket-name`,
            stringValue: this.assetsBucket.bucketName,
        });
        new ssm.StringParameter(this, 'UploadsBucketNameParam', {
            parameterName: `/vem/${props.environment}/uploads-bucket-name`,
            stringValue: this.uploadsBucket.bucketName,
        });
        new ssm.StringParameter(this, 'DistributionDomainParam', {
            parameterName: `/vem/${props.environment}/distribution-domain`,
            stringValue: this.distribution.distributionDomainName,
        });
        new ssm.StringParameter(this, 'EncryptionKeyArnParam', {
            parameterName: `/vem/${props.environment}/encryption-key-arn`,
            stringValue: this.encryptionKey.keyArn,
        });
        // Outputs
        new cdk.CfnOutput(this, 'DistributionDomain', {
            value: this.distribution.distributionDomainName,
            description: 'CloudFront Distribution Domain',
        });
        new cdk.CfnOutput(this, 'AssetsBucketName', {
            value: this.assetsBucket.bucketName,
            description: 'Assets S3 Bucket Name',
        });
    }
}

