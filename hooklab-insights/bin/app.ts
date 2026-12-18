#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { InsightsStack } from '../lib/insights-stack';

const need = (n: string) => { const v = process.env[n]; if (!v) throw new Error(`${n} is required (scripts/deploy.sh sets it from the HookLab stack outputs)`); return v; };
const app = new cdk.App();
new InsightsStack(app, 'HookLabInsights', {
  env: { region: 'us-east-1', account: process.env.CDK_DEFAULT_ACCOUNT },
  synthesizer: new cdk.DefaultStackSynthesizer({ qualifier: 'hlinsights' }),
  domainName: 'insights.awsteach.com',
  hostedZoneId: process.env.HOSTED_ZONE_ID ?? 'Z02882605B7GUS0L3VHX', zoneName: 'awsteach.com',
  hooklab: {
    userPoolId: need('HL_POOL_ID'), clientId: need('HL_CLIENT_ID'),
    logGroups: { 'hooklab-capture': need('HL_CAPTURE_LOGS'), 'hooklab-api': need('HL_API_LOGS'), 'hooklab-api-gateway-access': need('HL_ACCESS_LOGS'), 'hooklab-presignup': need('HL_PRESIGNUP_LOGS') },
  },
});
cdk.Tags.of(app).add('project', 'hooklab-insights');
