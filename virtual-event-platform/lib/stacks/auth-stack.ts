// lib/stacks/auth-stack.ts
import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';
import * as path from 'path';

export interface AuthStackProps extends cdk.StackProps {
  environment: 'development' | 'staging' | 'production';
  domainPrefix: string;
  callbackUrls: string[];
  logoutUrls: string[];
}

export class AuthStack extends cdk.Stack {
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly identityPool: cognito.CfnIdentityPool;

  constructor(scope: Construct, id: string, props: AuthStackProps) {
    super(scope, id, props);

    // ==========================================
    // PRE-SIGNUP LAMBDA
    // ==========================================

    // Pre-signup Lambda trigger (validation, auto-confirmation for dev)
    const preSignupTrigger = new lambdaNodejs.NodejsFunction(this, 'PreSignupTrigger', {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: 'handler',
      entry: path.join(__dirname, '../../src/handlers/auth/pre-signup.ts'),
      environment: {
        ENVIRONMENT: props.environment,
      },
      timeout: cdk.Duration.seconds(10),
    });


    // ==========================================
    // POST-CONFIRMATION LAMBDA
    // ==========================================

    // Post-confirmation Lambda trigger (create user profile)
    const postConfirmationTrigger = new lambdaNodejs.NodejsFunction(
      this,
      'PostConfirmationTrigger',
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: 'handler',
        entry: path.join(__dirname, '../../src/handlers/auth/post-confirmation.ts'),
        environment: {
          ENVIRONMENT: props.environment,
          MAIN_TABLE_NAME: ssm.StringParameter.valueForStringParameter(
            this,
            `/vem/${props.environment}/main-table-name`
          ),
        },
        timeout: cdk.Duration.seconds(30),
      }
    );

    // ==========================================
    // PRE-TOKEN LAMBDA
    // ==========================================

    // Pre-token generation trigger (add custom claims)
    const preTokenGenerationTrigger = new lambdaNodejs.NodejsFunction(
      this,
      'PreTokenGenerationTrigger',
      {
        runtime: lambda.Runtime.NODEJS_22_X,
        handler: 'handler',
        entry: path.join(__dirname, '../../src/handlers/auth/pre-token-generation.ts'),
        environment: {
          ENVIRONMENT: props.environment,
          MAIN_TABLE_NAME: ssm.StringParameter.valueForStringParameter(
            this,
            `/vem/${props.environment}/main-table-name`
          ),
        },
        timeout: cdk.Duration.seconds(10),
      }
    );

    // User Pool
    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: `vem-${props.environment}-users`,
      selfSignUpEnabled: true,
      signInAliases: {
        email: true,
      },
      autoVerify: {
        email: true,
      },
      standardAttributes: {
        email: {
          required: true,
          mutable: true,
        },
        givenName: {
          required: true,
          mutable: true,
        },
        familyName: {
          required: true,
          mutable: true,
        },
      },
      customAttributes: {
        company: new cognito.StringAttribute({ mutable: true }),
        jobTitle: new cognito.StringAttribute({ mutable: true }),
        timezone: new cognito.StringAttribute({ mutable: true }),
      },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: cdk.Duration.days(7),
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      mfa: props.environment === 'production' ? cognito.Mfa.OPTIONAL : cognito.Mfa.OFF,
      mfaSecondFactor: {
        sms: false,
        otp: true,
      },
      lambdaTriggers: {
        preSignUp: preSignupTrigger,
        postConfirmation: postConfirmationTrigger,
        preTokenGeneration: preTokenGenerationTrigger,
      },
      removalPolicy:
        props.environment === 'production' ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY,
    });

    // User Pool Domain
    this.userPool.addDomain('UserPoolDomain', {
      cognitoDomain: {
        domainPrefix: props.domainPrefix,
      },
    });

    // Google Identity Provider
    const googleProvider = new cognito.UserPoolIdentityProviderGoogle(this, 'GoogleProvider', {
      userPool: this.userPool,
      clientId: ssm.StringParameter.valueForStringParameter(
        this,
        `/vem/${props.environment}/google-client-id`
      ),
      clientSecretValue: cdk.SecretValue.ssmSecure(
        `/vem/${props.environment}/google-client-secret`
      ),
      scopes: ['email', 'profile', 'openid'],
      attributeMapping: {
        email: cognito.ProviderAttribute.GOOGLE_EMAIL,
        givenName: cognito.ProviderAttribute.GOOGLE_GIVEN_NAME,
        familyName: cognito.ProviderAttribute.GOOGLE_FAMILY_NAME,
        profilePicture: cognito.ProviderAttribute.GOOGLE_PICTURE,
      },
    });

    // LinkedIn Identity Provider
    const linkedInProvider = new cognito.UserPoolIdentityProviderOidc(
      this,
      'LinkedInProvider',
      {
        userPool: this.userPool,
        name: 'LinkedIn',
        clientId: ssm.StringParameter.valueForStringParameter(
          this,
          `/vem/${props.environment}/linkedin-client-id`
        ),
        clientSecret: ssm.StringParameter.valueForStringParameter(
          this,
          `/vem/${props.environment}/linkedin-client-secret`
        ),
        issuerUrl: 'https://www.linkedin.com',
        scopes: ['openid', 'profile', 'email'],
        attributeMapping: {
          email: cognito.ProviderAttribute.other('email'),
          givenName: cognito.ProviderAttribute.other('given_name'),
          familyName: cognito.ProviderAttribute.other('family_name'),
        },
      }
    );

    // User Pool Client
    this.userPoolClient = this.userPool.addClient('WebClient', {
      userPoolClientName: `vem-${props.environment}-web-client`,
      generateSecret: false,
      authFlows: {
        userPassword: true,
        userSrp: true,
        custom: true,
      },
      oAuth: {
        flows: {
          authorizationCodeGrant: true,
          implicitCodeGrant: false,
        },
        scopes: [cognito.OAuthScope.EMAIL, cognito.OAuthScope.OPENID, cognito.OAuthScope.PROFILE],
        callbackUrls: props.callbackUrls,
        logoutUrls: props.logoutUrls,
      },
      supportedIdentityProviders: [
        cognito.UserPoolClientIdentityProvider.COGNITO,
        cognito.UserPoolClientIdentityProvider.GOOGLE,
        cognito.UserPoolClientIdentityProvider.custom('LinkedIn'),
      ],
      accessTokenValidity: cdk.Duration.hours(1),
      idTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(30),
      preventUserExistenceErrors: true,
    });

    this.userPoolClient.node.addDependency(googleProvider);
    this.userPoolClient.node.addDependency(linkedInProvider);

    // Identity Pool for AWS resource access
    this.identityPool = new cognito.CfnIdentityPool(this, 'IdentityPool', {
      identityPoolName: `vem_${props.environment}_identity_pool`,
      allowUnauthenticatedIdentities: false,
      cognitoIdentityProviders: [
        {
          clientId: this.userPoolClient.userPoolClientId,
          providerName: this.userPool.userPoolProviderName,
        },
      ],
    });

    // Authenticated Role
    const authenticatedRole = new iam.Role(this, 'AuthenticatedRole', {
      assumedBy: new iam.FederatedPrincipal(
        'cognito-identity.amazonaws.com',
        {
          StringEquals: {
            'cognito-identity.amazonaws.com:aud': this.identityPool.ref,
          },
          'ForAnyValue:StringLike': {
            'cognito-identity.amazonaws.com:amr': 'authenticated',
          },
        },
        'sts:AssumeRoleWithWebIdentity'
      ),
    });

    // S3 upload permissions for authenticated users
    authenticatedRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: ['s3:PutObject', 's3:GetObject'],
        resources: [
          `arn:aws:s3:::vem-${props.environment}-uploads-${this.account}/private/\${cognito-identity.amazonaws.com:sub}/*`,
        ],
      })
    );

    // Role attachment
    new cognito.CfnIdentityPoolRoleAttachment(this, 'RoleAttachment', {
      identityPoolId: this.identityPool.ref,
      roles: {
        authenticated: authenticatedRole.roleArn,
      },
    });

    // SSM Parameters
    new ssm.StringParameter(this, 'UserPoolIdParam', {
      parameterName: `/vem/${props.environment}/user-pool-id`,
      stringValue: this.userPool.userPoolId,
    });

    new ssm.StringParameter(this, 'UserPoolClientIdParam', {
      parameterName: `/vem/${props.environment}/user-pool-client-id`,
      stringValue: this.userPoolClient.userPoolClientId,
    });

    new ssm.StringParameter(this, 'IdentityPoolIdParam', {
      parameterName: `/vem/${props.environment}/identity-pool-id`,
      stringValue: this.identityPool.ref,
    });

    // Outputs
    new cdk.CfnOutput(this, 'UserPoolId', {
      value: this.userPool.userPoolId,
    });

    new cdk.CfnOutput(this, 'UserPoolClientId', {
      value: this.userPoolClient.userPoolClientId,
    });

    new cdk.CfnOutput(this, 'IdentityPoolId', {
      value: this.identityPool.ref,
    });

    new cdk.CfnOutput(this, 'UserPoolDomainUrl', {
      value: `https://${props.domainPrefix}.auth.${this.region}.amazoncognito.com`,
    });
  }
}
