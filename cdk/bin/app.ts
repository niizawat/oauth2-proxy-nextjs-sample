#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { Oauth2ProxyBaseStack } from '../lib/base-stack';
import { Oauth2ProxyServiceStack } from '../lib/service-stack';

const app = new cdk.App();

const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

const baseStack = new Oauth2ProxyBaseStack(app, 'Oauth2ProxyBaseStack', {
  env,
  description: 'OAuth2 Proxy test: base infrastructure (VPC / Cognito / ALB / CloudFront)',
});

const serviceStack = new Oauth2ProxyServiceStack(app, 'Oauth2ProxyServiceStack', {
  env,
  description: 'OAuth2 Proxy test: ECS Fargate service (app + oauth2-proxy sidecar)',
  vpc: baseStack.vpc,
  listener: baseStack.listener,
  ecsSg: baseStack.ecsSg,
  distribution: baseStack.distribution,
  userPool: baseStack.userPool,
  appClient: baseStack.appClient,
  cognitoClientSecret: baseStack.cognitoClientSecret,
  cookieSecret: baseStack.cookieSecret,
});

serviceStack.addDependency(baseStack);
