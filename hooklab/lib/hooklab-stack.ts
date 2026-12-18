import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cf from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as r53 from 'aws-cdk-lib/aws-route53';
import * as r53t from 'aws-cdk-lib/aws-route53-targets';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as integ from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as authz from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import * as cw from 'aws-cdk-lib/aws-cloudwatch';
import * as cwa from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subs from 'aws-cdk-lib/aws-sns-subscriptions';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as path from 'path';

export interface HookLabProps extends cdk.StackProps {
  domainName: string; zoneName: string; hostedZoneId: string; alertEmail?: string;
}

export class HookLabStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: HookLabProps) {
    super(scope, id, props);
    const region = this.region;

    // ---------- Data ----------
    const table = new ddb.Table(this, 'Table', {
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING },
      sortKey: { name: 'sk', type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl', // captured events + rate-limit counters expire (7 days for events)
      encryption: ddb.TableEncryption.AWS_MANAGED,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ---------- Auth (Cognito: self sign-up, no email/MFA/verification) ----------
    const preSignUp = new nodejs.NodejsFunction(this, 'PreSignUp', {
      entry: path.join(__dirname, '../lambda/presignup.ts'), runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(5), logGroup: this.logGroup('PreSignUpLogs'),
    });
    const pool = new cognito.UserPool(this, 'Pool', {
      userPoolName: 'hooklab-users',
      selfSignUpEnabled: true,
      signInAliases: { username: true },
      autoVerify: {},
      mfa: cognito.Mfa.OFF,
      passwordPolicy: { minLength: 6, requireDigits: false, requireLowercase: false, requireUppercase: false, requireSymbols: false },
      accountRecovery: cognito.AccountRecovery.NONE,
      lambdaTriggers: { preSignUp },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const client = pool.addClient('Web', {
      authFlows: { userPassword: true },
      generateSecret: false, preventUserExistenceErrors: true,
      idTokenValidity: cdk.Duration.hours(1), refreshTokenValidity: cdk.Duration.days(1),
    });

    // ---------- Lambdas ----------
    const common = { runtime: lambda.Runtime.NODEJS_22_X, tracing: lambda.Tracing.ACTIVE, environment: { TABLE_NAME: table.tableName, NODE_OPTIONS: '--enable-source-maps' }, bundling: { minify: true, sourceMap: true } };
    const captureFn = new nodejs.NodejsFunction(this, 'Capture', { ...common, entry: path.join(__dirname, '../lambda/capture.ts'), memorySize: 256, timeout: cdk.Duration.seconds(10), logGroup: this.logGroup('CaptureLogs') });
    const apiFn = new nodejs.NodejsFunction(this, 'Api', { ...common, entry: path.join(__dirname, '../lambda/api.ts'), memorySize: 256, timeout: cdk.Duration.seconds(20), logGroup: this.logGroup('ApiLogs') });
    // Least privilege: capture only reads endpoint META and writes events.
    captureFn.addToRolePolicy(new cdk.aws_iam.PolicyStatement({ actions: ['dynamodb:GetItem', 'dynamodb:PutItem'], resources: [table.tableArn] }));
    table.grantReadWriteData(apiFn);

    // ---------- HTTP API ----------
    const api = new apigw.HttpApi(this, 'HttpApi', { apiName: 'hooklab', createDefaultStage: false });
    const stage = new apigw.HttpStage(this, 'Stage', { httpApi: api, stageName: '$default', autoDeploy: true, throttle: { rateLimit: 100, burstLimit: 200 } });
    const accessLogs = this.logGroup('ApiAccessLogs');
    (stage.node.defaultChild as apigw.CfnStage).accessLogSettings = {
      destinationArn: accessLogs.logGroupArn,
      format: JSON.stringify({ requestId: '$context.requestId', ip: '$context.identity.sourceIp', method: '$context.httpMethod', path: '$context.path', status: '$context.status', latency: '$context.responseLatency', integrationError: '$context.integrationErrorMessage' }),
    };
    const authorizer = new authz.HttpJwtAuthorizer('Jwt', `https://cognito-idp.${region}.amazonaws.com/${pool.userPoolId}`, { jwtAudience: [client.userPoolClientId] });
    api.addRoutes({ path: '/api/{proxy+}', methods: [apigw.HttpMethod.ANY], integration: new integ.HttpLambdaIntegration('ApiInt', apiFn), authorizer });
    api.addRoutes({ path: '/h/{id}', methods: [apigw.HttpMethod.ANY], integration: new integ.HttpLambdaIntegration('CaptureInt', captureFn) });
    const apiDomain = cdk.Fn.select(2, cdk.Fn.split('/', api.apiEndpoint));

    // ---------- DNS + certificate ----------
    const zone = r53.HostedZone.fromHostedZoneAttributes(this, 'Zone', { hostedZoneId: props.hostedZoneId, zoneName: props.zoneName });
    const cert = new acm.Certificate(this, 'Cert', { domainName: props.domainName, validation: acm.CertificateValidation.fromDns(zone) });

    // ---------- WAF (CloudFront scope) ----------
    const metric = (n: string) => ({ cloudWatchMetricsEnabled: true, sampledRequestsEnabled: true, metricName: n });
    const webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      scope: 'CLOUDFRONT', defaultAction: { allow: {} }, visibilityConfig: metric('hooklab-waf'), name: 'hooklab-waf',
      rules: [
        { name: 'RateLimitPerIp', priority: 0, action: { block: {} }, visibilityConfig: metric('RateLimitPerIp'),
          statement: { rateBasedStatement: { limit: 10000, aggregateKeyType: 'IP', evaluationWindowSec: 300 } } },
        { name: 'CommonRules', priority: 1, overrideAction: { none: {} }, visibilityConfig: metric('CommonRules'),
          statement: { managedRuleGroupStatement: {
            vendorName: 'AWS', name: 'AWSManagedRulesCommonRuleSet',
            // /h/* captures arbitrary third-party payloads on purpose, so managed content rules skip it.
            scopeDownStatement: { notStatement: { statement: { byteMatchStatement: { searchString: '/h/', positionalConstraint: 'STARTS_WITH', fieldToMatch: { uriPath: {} }, textTransformations: [{ priority: 0, type: 'NONE' }] } } } },
            // Replay/simulate bodies are user-authored JSON and may be large or contain markup.
            ruleActionOverrides: [{ name: 'SizeRestrictions_BODY', actionToUse: { count: {} } }, { name: 'CrossSiteScripting_BODY', actionToUse: { count: {} } }],
          } } },
      ],
    });

    // ---------- Front end ----------
    const bucket = new s3.Bucket(this, 'Site', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true, encryption: s3.BucketEncryption.S3_MANAGED,
      removalPolicy: cdk.RemovalPolicy.DESTROY, autoDeleteObjects: true,
    });
    const headers = new cf.ResponseHeadersPolicy(this, 'SecHeaders', {
      securityHeadersBehavior: {
        contentSecurityPolicy: { override: true, contentSecurityPolicy: `default-src 'self'; connect-src 'self' https://cognito-idp.${region}.amazonaws.com; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'` },
        strictTransportSecurity: { override: true, accessControlMaxAge: cdk.Duration.days(365), includeSubdomains: true },
        contentTypeOptions: { override: true }, frameOptions: { override: true, frameOption: cf.HeadersFrameOption.DENY },
        referrerPolicy: { override: true, referrerPolicy: cf.HeadersReferrerPolicy.NO_REFERRER },
      },
    });
    const apiOrigin = new origins.HttpOrigin(apiDomain, { protocolPolicy: cf.OriginProtocolPolicy.HTTPS_ONLY });
    const apiBehavior: cf.BehaviorOptions = {
      origin: apiOrigin, viewerProtocolPolicy: cf.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cf.AllowedMethods.ALLOW_ALL, cachePolicy: cf.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cf.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
    };
    const dist = new cf.Distribution(this, 'Dist', {
      domainNames: [props.domainName], certificate: cert, defaultRootObject: 'index.html',
      minimumProtocolVersion: cf.SecurityPolicyProtocol.TLS_V1_2_2021, httpVersion: cf.HttpVersion.HTTP2_AND_3,
      priceClass: cf.PriceClass.PRICE_CLASS_100, webAclId: webAcl.attrArn,
      defaultBehavior: { origin: origins.S3BucketOrigin.withOriginAccessControl(bucket), viewerProtocolPolicy: cf.ViewerProtocolPolicy.REDIRECT_TO_HTTPS, responseHeadersPolicy: headers, compress: true },
      additionalBehaviors: { '/h/*': apiBehavior, '/api/*': apiBehavior },
    });
    new s3deploy.BucketDeployment(this, 'Deploy', {
      destinationBucket: bucket, distribution: dist, distributionPaths: ['/*'],
      sources: [s3deploy.Source.asset(path.join(__dirname, '../web')), s3deploy.Source.jsonData('config.json', { region, userPoolClientId: client.userPoolClientId })],
    });
    new r53.ARecord(this, 'WwwA', { zone, recordName: 'www', target: r53.RecordTarget.fromAlias(new r53t.CloudFrontTarget(dist)) });
    new r53.AaaaRecord(this, 'WwwAAAA', { zone, recordName: 'www', target: r53.RecordTarget.fromAlias(new r53t.CloudFrontTarget(dist)) });

    // ---------- Observability ----------
    const topic = new sns.Topic(this, 'Alerts', { displayName: 'HookLab alerts' });
    if (props.alertEmail) topic.addSubscription(new subs.EmailSubscription(props.alertEmail));
    const alarmAction = new cwa.SnsAction(topic);
    const mk = (name: string, metricObj: cw.IMetric, threshold: number, desc: string) => {
      const a = new cw.Alarm(this, name, { metric: metricObj, threshold, evaluationPeriods: 1, comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD, treatMissingData: cw.TreatMissingData.NOT_BREACHING, alarmDescription: desc });
      a.addAlarmAction(alarmAction); return a;
    };
    const p5 = cdk.Duration.minutes(5);
    mk('ApiFnErrors', apiFn.metricErrors({ period: p5 }), 5, 'Management API Lambda errors');
    mk('CaptureFnErrors', captureFn.metricErrors({ period: p5 }), 5, 'Capture Lambda errors');
    mk('ApiFnThrottles', apiFn.metricThrottles({ period: p5 }), 1, 'Management API Lambda throttled');
    mk('CaptureFnThrottles', captureFn.metricThrottles({ period: p5 }), 1, 'Capture Lambda throttled');
    const apiMetric = (m: string, stat: string) => new cw.Metric({ namespace: 'AWS/ApiGateway', metricName: m, dimensionsMap: { ApiId: api.apiId }, statistic: stat, period: p5 });
    mk('Api5xx', apiMetric('5xx', 'Sum'), 5, 'HTTP API 5xx responses');
    mk('ApiLatencyP99', apiMetric('Latency', 'p99'), 5000, 'HTTP API p99 latency >= 5s');
    const waf = (m: string) => new cw.Metric({ namespace: 'AWS/WAFV2', metricName: m, dimensionsMap: { WebACL: 'hooklab-waf', Rule: 'ALL', Region: 'Global' }, statistic: 'Sum', period: p5 });
    mk('WafBlocks', waf('BlockedRequests'), 500, 'WAF is blocking many requests (rate limit / attack?)');

    const dash = new cw.Dashboard(this, 'Dash', { dashboardName: 'HookLab' });
    dash.addWidgets(
      new cw.GraphWidget({ title: 'Lambda invocations', width: 8, left: [apiFn.metricInvocations(), captureFn.metricInvocations()] }),
      new cw.GraphWidget({ title: 'Lambda errors & throttles', width: 8, left: [apiFn.metricErrors(), captureFn.metricErrors(), apiFn.metricThrottles(), captureFn.metricThrottles()] }),
      new cw.GraphWidget({ title: 'Lambda duration p99 (ms)', width: 8, left: [apiFn.metricDuration({ statistic: 'p99' }), captureFn.metricDuration({ statistic: 'p99' })] }),
    );
    dash.addWidgets(
      new cw.GraphWidget({ title: 'HTTP API requests / 4xx / 5xx', width: 8, left: [apiMetric('Count', 'Sum'), apiMetric('4xx', 'Sum'), apiMetric('5xx', 'Sum')] }),
      new cw.GraphWidget({ title: 'HTTP API latency p50 / p99 (ms)', width: 8, left: [apiMetric('Latency', 'p50'), apiMetric('Latency', 'p99')] }),
      new cw.GraphWidget({ title: 'WAF allowed vs blocked', width: 8, left: [waf('AllowedRequests'), waf('BlockedRequests')] }),
    );
    dash.addWidgets(
      new cw.GraphWidget({ title: 'DynamoDB consumed capacity', width: 12, left: [table.metricConsumedReadCapacityUnits(), table.metricConsumedWriteCapacityUnits()] }),
      new cw.AlarmStatusWidget({ title: 'Alarms', width: 12, alarms: this.node.findAll().filter((c): c is cw.Alarm => c instanceof cw.Alarm) }),
    );

    // ---------- Cost control ----------
    new budgets.CfnBudget(this, 'Budget', {
      budget: { budgetName: 'hooklab-monthly', budgetType: 'COST', timeUnit: 'MONTHLY', budgetLimit: { amount: 25, unit: 'USD' } },
      notificationsWithSubscribers: props.alertEmail ? [
        { notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold: 80, thresholdType: 'PERCENTAGE' }, subscribers: [{ subscriptionType: 'EMAIL', address: props.alertEmail }] },
        { notification: { notificationType: 'FORECASTED', comparisonOperator: 'GREATER_THAN', threshold: 100, thresholdType: 'PERCENTAGE' }, subscribers: [{ subscriptionType: 'EMAIL', address: props.alertEmail }] },
      ] : undefined,
    });

    // Consumed by the separate Insights app (read-only log access + knowledge generation).
    for (const n of ['CaptureLogs', 'ApiLogs', 'ApiAccessLogs', 'PreSignUpLogs']) {
      new cdk.CfnOutput(this, n + 'Name', { value: (this.node.findChild(n) as logs.LogGroup).logGroupName });
    }
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'Url', { value: `https://${props.domainName}` });
    new cdk.CfnOutput(this, 'UserPoolId', { value: pool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: client.userPoolClientId });
    new cdk.CfnOutput(this, 'DashboardUrl', { value: `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#dashboards:name=HookLab` });
  }

  private logGroup(id: string) {
    return new logs.LogGroup(this, id, { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: cdk.RemovalPolicy.DESTROY });
  }
}
