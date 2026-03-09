import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import { Platform } from 'aws-cdk-lib/aws-ecr-assets';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as logs from 'aws-cdk-lib/aws-logs';

export interface ServiceStackProps extends cdk.StackProps {
  vpc: ec2.Vpc;
  listener: elbv2.ApplicationListener;
  ecsSg: ec2.SecurityGroup;
  distribution: cloudfront.Distribution;
  userPool: cognito.UserPool;
  appClient: cognito.CfnUserPoolClient;
  cognitoClientSecret: secretsmanager.Secret;
  cookieSecret: secretsmanager.Secret;
}

/**
 * ECS service stack -- contains only the resources involved in container
 * deployments. Separated from BaseStack so that a failed ECS deployment
 * triggers rollback of this stack only, leaving VPC / Cognito / ALB /
 * CloudFront untouched.
 */
export class Oauth2ProxyServiceStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: ServiceStackProps) {
    super(scope, id, props);

    const {
      vpc,
      listener,
      ecsSg,
      distribution,
      userPool,
      appClient,
      cognitoClientSecret,
      cookieSecret,
    } = props;

    // -------------------------------------------------------------------------
    // ECS Cluster
    // -------------------------------------------------------------------------
    const cluster = new ecs.Cluster(this, 'Cluster', {
      vpc,
      clusterName: 'oauth2-proxy-test',
      containerInsightsV2: ecs.ContainerInsights.DISABLED,
    });

    const logGroup = new logs.LogGroup(this, 'LogGroup', {
      logGroupName: '/ecs/oauth2-proxy-test',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      retention: logs.RetentionDays.ONE_WEEK,
    });

    // -------------------------------------------------------------------------
    // Task Definition
    // -------------------------------------------------------------------------
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDef', {
      memoryLimitMiB: 1024,
      cpu: 512,
      runtimePlatform: {
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
      },
    });

    // Next.js app container
    const appContainer = taskDefinition.addContainer('app', {
      image: ecs.ContainerImage.fromAsset(path.join(__dirname, '../../app'), {
        platform: Platform.LINUX_ARM64,
      }),
      portMappings: [{ containerPort: 3000 }],
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'app',
        logGroup,
      }),
      environment: {
        NODE_ENV: 'production',
        PORT: '3000',
        HOSTNAME: '0.0.0.0',
      },
      // No ECS health check: Next.js standalone image (node:alpine) does not
      // include curl or wget. The ALB health check targets oauth2-proxy /ping,
      // and the container dependency (START) is sufficient for ordering.
    });

    // OAuth2 Proxy sidecar container
    const oauth2ProxyContainer = taskDefinition.addContainer('oauth2-proxy', {
      image: ecs.ContainerImage.fromRegistry('quay.io/oauth2-proxy/oauth2-proxy:v7.8.2'),
      portMappings: [{ containerPort: 4180 }],
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'oauth2-proxy',
        logGroup,
      }),
      environment: {
        OAUTH2_PROXY_HTTP_ADDRESS: '0.0.0.0:4180',
        OAUTH2_PROXY_UPSTREAMS: 'http://127.0.0.1:3000',
        OAUTH2_PROXY_PROVIDER: 'oidc',
        OAUTH2_PROXY_OIDC_ISSUER_URL: `https://cognito-idp.${this.region}.amazonaws.com/${userPool.userPoolId}`,
        OAUTH2_PROXY_CLIENT_ID: appClient.ref,
        OAUTH2_PROXY_OIDC_EXTRA_AUDIENCES: appClient.ref,
        OAUTH2_PROXY_REDIRECT_URL: `https://${distribution.distributionDomainName}/oauth2/callback`,
        OAUTH2_PROXY_EMAIL_DOMAINS: '*',
        OAUTH2_PROXY_PASS_USER_HEADERS: 'true',
        OAUTH2_PROXY_PASS_ACCESS_TOKEN: 'true',
        OAUTH2_PROXY_PASS_AUTHORIZATION_HEADER: 'true',
        OAUTH2_PROXY_SET_AUTHORIZATION_HEADER: 'true',
        OAUTH2_PROXY_SKIP_AUTH_STRIP_HEADERS: 'true',
        OAUTH2_PROXY_REVERSE_PROXY: 'true',
        OAUTH2_PROXY_COOKIE_SECURE: 'true',
        OAUTH2_PROXY_COOKIE_NAME: '_oauth2_proxy',
        OAUTH2_PROXY_SKIP_PROVIDER_BUTTON: 'true',
        OAUTH2_PROXY_CODE_CHALLENGE_METHOD: 'S256',
      },
      secrets: {
        OAUTH2_PROXY_CLIENT_SECRET: ecs.Secret.fromSecretsManager(cognitoClientSecret),
        OAUTH2_PROXY_COOKIE_SECRET: ecs.Secret.fromSecretsManager(cookieSecret),
      },
    });

    oauth2ProxyContainer.addContainerDependencies({
      container: appContainer,
      condition: ecs.ContainerDependencyCondition.START,
    });

    // -------------------------------------------------------------------------
    // ECS Fargate Service
    // -------------------------------------------------------------------------
    const service = new ecs.FargateService(this, 'Service', {
      cluster,
      taskDefinition,
      desiredCount: 1,
      assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      securityGroups: [ecsSg],
      circuitBreaker: { rollback: true },
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
    });

    listener.addTargets('OAuthProxyTargets', {
      port: 4180,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [
        service.loadBalancerTarget({
          containerName: 'oauth2-proxy',
          containerPort: 4180,
        }),
      ],
      healthCheck: {
        path: '/ping',
        healthyHttpCodes: '200',
        interval: cdk.Duration.seconds(30),
        timeout: cdk.Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
      deregistrationDelay: cdk.Duration.seconds(30),
    });
  }
}
