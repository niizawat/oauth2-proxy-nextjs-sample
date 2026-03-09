import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';

/**
 * Base infrastructure stack — stable resources that rarely change.
 * Separated from ServiceStack so that ECS deployment failures do not
 * trigger rollback of VPC / Cognito / ALB / CloudFront.
 *
 * Public properties are consumed by ServiceStack via cross-stack references.
 */
export class Oauth2ProxyBaseStack extends cdk.Stack {
  public readonly vpc: ec2.Vpc;
  public readonly listener: elbv2.ApplicationListener;
  public readonly ecsSg: ec2.SecurityGroup;
  public readonly distribution: cloudfront.Distribution;
  public readonly userPool: cognito.UserPool;
  public readonly appClient: cognito.CfnUserPoolClient;
  public readonly cognitoClientSecret: secretsmanager.Secret;
  public readonly cookieSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // -------------------------------------------------------------------------
    // VPC
    // -------------------------------------------------------------------------
    this.vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 1,
      subnetConfiguration: [
        {
          name: 'Public',
          subnetType: ec2.SubnetType.PUBLIC,
          cidrMask: 24,
        },
        {
          name: 'Private',
          subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS,
          cidrMask: 24,
        },
      ],
    });

    // -------------------------------------------------------------------------
    // VPC Flow Logs (CloudWatch Logs)
    // -------------------------------------------------------------------------
    const flowLogGroup = new logs.LogGroup(this, 'VpcFlowLogGroup', {
      logGroupName: '/vpc/flow-logs/oauth2-proxy-test',
      retention: logs.RetentionDays.THREE_DAYS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const flowLogRole = new iam.Role(this, 'VpcFlowLogRole', {
      assumedBy: new iam.ServicePrincipal('vpc-flow-logs.amazonaws.com'),
    });
    flowLogGroup.grantWrite(flowLogRole);

    new ec2.FlowLog(this, 'VpcFlowLog', {
      resourceType: ec2.FlowLogResourceType.fromVpc(this.vpc),
      destination: ec2.FlowLogDestination.toCloudWatchLogs(flowLogGroup, flowLogRole),
      trafficType: ec2.FlowLogTrafficType.ALL,
    });

    // -------------------------------------------------------------------------
    // Cognito User Pool
    // -------------------------------------------------------------------------
    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName: 'oauth2-proxy-test-user-pool',
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: false,
        requireDigits: true,
        requireSymbols: false,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const userPoolDomain = this.userPool.addDomain('UserPoolDomain', {
      cognitoDomain: {
        domainPrefix: `oauth2-proxy-test-${this.account}`,
      },
    });

    // App Client -- placeholder callback URL updated via AwsCustomResource
    // after the CloudFront distribution domain becomes available.
    this.appClient = new cognito.CfnUserPoolClient(this, 'AppClient', {
      userPoolId: this.userPool.userPoolId,
      clientName: 'oauth2-proxy',
      generateSecret: true,
      allowedOAuthFlows: ['code'],
      allowedOAuthFlowsUserPoolClient: true,
      allowedOAuthScopes: ['openid', 'email', 'profile'],
      callbackUrLs: ['https://placeholder.example.com/oauth2/callback'],
      logoutUrLs: ['https://placeholder.example.com/oauth2/sign_out'],
      supportedIdentityProviders: ['COGNITO'],
      explicitAuthFlows: [
        'ALLOW_USER_PASSWORD_AUTH',
        'ALLOW_REFRESH_TOKEN_AUTH',
      ],
    });

    // -------------------------------------------------------------------------
    // Security Groups
    // -------------------------------------------------------------------------
    const albSg = new ec2.SecurityGroup(this, 'AlbSg', {
      vpc: this.vpc,
      description: 'Internal ALB - accepts traffic from CloudFront VPC Origin only',
      allowAllOutbound: true,
    });

    this.ecsSg = new ec2.SecurityGroup(this, 'EcsSg', {
      vpc: this.vpc,
      description: 'ECS Fargate tasks',
      allowAllOutbound: true,
    });
    this.ecsSg.addIngressRule(albSg, ec2.Port.tcp(4180), 'Allow ALB to OAuth2 Proxy');

    // -------------------------------------------------------------------------
    // Internal ALB (Private Subnet)
    // -------------------------------------------------------------------------
    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc: this.vpc,
      internetFacing: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroup: albSg,
    });

    this.listener = alb.addListener('HttpListener', {
      port: 80,
      open: false,
    });

    // -------------------------------------------------------------------------
    // CloudFront Distribution with VPC Origin
    // -------------------------------------------------------------------------
    const albOrigin = origins.VpcOrigin.withApplicationLoadBalancer(alb, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
      httpPort: 80,
    });

    // CACHING_DISABLED: TTL=0, forwards all viewer headers (including Authorization)
    //   to the origin without caching -- required for authenticated proxies.
    // ALL_VIEWER_EXCEPT_HOST_HEADER: forwards all viewer request headers except Host
    //   to the origin. CloudFront manages Host and X-Forwarded-* automatically.
    this.distribution = new cloudfront.Distribution(this, 'Distribution', {
      defaultBehavior: {
        origin: albOrigin,
        cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
        originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
        cachedMethods: cloudfront.CachedMethods.CACHE_GET_HEAD,
      },
      comment: 'OAuth2 Proxy Test - CloudFront with VPC Origin to Internal ALB',
    });

    // -------------------------------------------------------------------------
    // Allow CloudFront VPC Origin → ALB
    // VPC Origin creates a SG named "CloudFront-VPCOrigins-Service-SG".
    // CIDR-based rules do NOT match VPC Origin traffic; a SG reference is required.
    // -------------------------------------------------------------------------
    const getVpcOriginSg = new cr.AwsCustomResource(this, 'GetVpcOriginSg', {
      onCreate: {
        service: 'EC2',
        action: 'describeSecurityGroups',
        parameters: {
          Filters: [
            { Name: 'vpc-id', Values: [this.vpc.vpcId] },
            { Name: 'group-name', Values: ['CloudFront-VPCOrigins-Service-SG'] },
          ],
        },
        physicalResourceId: cr.PhysicalResourceId.of('CloudFront-VPCOrigins-Service-SG'),
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({ resources: ['*'] }),
    });
    getVpcOriginSg.node.addDependency(this.distribution);

    const vpcOriginSg = ec2.SecurityGroup.fromSecurityGroupId(
      this, 'VpcOriginSg',
      getVpcOriginSg.getResponseField('SecurityGroups.0.GroupId'),
    );
    albSg.addIngressRule(vpcOriginSg, ec2.Port.tcp(80), 'Allow CloudFront VPC Origin');

    // -------------------------------------------------------------------------
    // Secrets Manager
    // -------------------------------------------------------------------------
    const cognitoClientSecretValue = new cr.AwsCustomResource(this, 'GetAppClientSecret', {
      onCreate: {
        service: 'CognitoIdentityServiceProvider',
        action: 'describeUserPoolClient',
        parameters: {
          UserPoolId: this.userPool.userPoolId,
          ClientId: this.appClient.ref,
        },
        physicalResourceId: cr.PhysicalResourceId.of(this.appClient.ref),
      },
      onUpdate: {
        service: 'CognitoIdentityServiceProvider',
        action: 'describeUserPoolClient',
        parameters: {
          UserPoolId: this.userPool.userPoolId,
          ClientId: this.appClient.ref,
        },
        physicalResourceId: cr.PhysicalResourceId.of(this.appClient.ref),
      },
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
        resources: [this.userPool.userPoolArn],
      }),
    });

    this.cognitoClientSecret = new secretsmanager.Secret(this, 'CognitoClientSecret', {
      secretName: 'oauth2-proxy-test/cognito-client-secret',
      secretStringValue: cdk.SecretValue.unsafePlainText(
        cognitoClientSecretValue.getResponseField('UserPoolClient.ClientSecret'),
      ),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.cookieSecret = new secretsmanager.Secret(this, 'CookieSecret', {
      secretName: 'oauth2-proxy-test/cookie-secret',
      generateSecretString: {
        passwordLength: 32,
        excludePunctuation: true,
      },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // -------------------------------------------------------------------------
    // Update Cognito App Client callback URL to the real CloudFront domain
    // Kept in BaseStack because both the distribution and the app client live here.
    // -------------------------------------------------------------------------
    const callbackUrl = `https://${this.distribution.distributionDomainName}/oauth2/callback`;
    const signOutUrl = `https://${this.distribution.distributionDomainName}/oauth2/sign_out`;

    const updateAppClient = new cr.AwsCustomResource(this, 'UpdateAppClientCallbackUrl', {
      onCreate: {
        service: 'CognitoIdentityServiceProvider',
        action: 'updateUserPoolClient',
        parameters: {
          UserPoolId: this.userPool.userPoolId,
          ClientId: this.appClient.ref,
          ClientName: 'oauth2-proxy',
          AllowedOAuthFlows: ['code'],
          AllowedOAuthFlowsUserPoolClient: true,
          AllowedOAuthScopes: ['openid', 'email', 'profile'],
          CallbackURLs: [callbackUrl],
          LogoutURLs: [signOutUrl],
          SupportedIdentityProviders: ['COGNITO'],
          ExplicitAuthFlows: ['ALLOW_USER_PASSWORD_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'],
        },
        physicalResourceId: cr.PhysicalResourceId.of(`${this.appClient.ref}-callback-url`),
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['cognito-idp:UpdateUserPoolClient'],
          resources: [this.userPool.userPoolArn],
        }),
      ]),
    });
    updateAppClient.node.addDependency(this.distribution);
    updateAppClient.node.addDependency(this.appClient);

    // -------------------------------------------------------------------------
    // Outputs
    // -------------------------------------------------------------------------
    new cdk.CfnOutput(this, 'AppUrl', {
      value: `https://${this.distribution.distributionDomainName}`,
      description: 'CloudFront URL - access the OAuth2 Proxy test app here',
    });

    new cdk.CfnOutput(this, 'CognitoUserPoolId', {
      value: this.userPool.userPoolId,
      description: 'Cognito User Pool ID',
    });

    new cdk.CfnOutput(this, 'CognitoAppClientId', {
      value: this.appClient.ref,
      description: 'Cognito App Client ID',
    });

    new cdk.CfnOutput(this, 'CognitoHostedUiUrl', {
      value: `https://${userPoolDomain.domainName}.auth.${this.region}.amazoncognito.com`,
      description: 'Cognito Hosted UI base URL',
    });
  }
}
