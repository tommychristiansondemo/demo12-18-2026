#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { HookLabStack } from '../lib/hooklab-stack';

const app = new cdk.App();
new HookLabStack(app, 'HookLab', {
  env: { region: 'us-east-1', account: process.env.CDK_DEFAULT_ACCOUNT },
  domainName: 'www.awsteach.com',
  zoneName: 'awsteach.com',
  synthesizer: new cdk.DefaultStackSynthesizer({ qualifier: 'hooklab' }),
  hostedZoneId: process.env.HOSTED_ZONE_ID ?? 'Z02882605B7GUS0L3VHX',
  alertEmail: process.env.ALERT_EMAIL, // operator address for budget + alarm notifications
});
cdk.Tags.of(app).add('project', 'hooklab');
