import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import * as cf from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as r53 from 'aws-cdk-lib/aws-route53';
import * as r53t from 'aws-cdk-lib/aws-route53-targets';
import * as ddb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as integ from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as authz from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as assets from 'aws-cdk-lib/aws-s3-assets';
import * as appconfig from 'aws-cdk-lib/aws-appconfig';
import * as fs from 'fs';
import * as path from 'path';

export interface InsightsProps extends cdk.StackProps {
  domainName: string; zoneName: string; hostedZoneId: string;
  hooklab: { userPoolId: string; clientId: string; logGroups: Record<string, string> };
}

// Claude Sonnet 4.6 via the US cross-region inference profile (Bedrock Converse API).
export const MODEL_ID = 'us.anthropic.claude-sonnet-4-6';

export class InsightsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: InsightsProps) {
    super(scope, id, props);
    const region = this.region;
    const AGENT_LOGS = '/hooklab-insights/chat-agent', API_LOGS = '/hooklab-insights/api';

    // ---------- Storage ----------
    const knowledge = new s3.Bucket(this, 'Knowledge', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true, encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: true, removalPolicy: cdk.RemovalPolicy.DESTROY, autoDeleteObjects: true,
    });
    const jobs = new ddb.Table(this, 'Jobs', {
      partitionKey: { name: 'pk', type: ddb.AttributeType.STRING }, sortKey: { name: 'sk', type: ddb.AttributeType.STRING },
      billingMode: ddb.BillingMode.PAY_PER_REQUEST, timeToLiveAttribute: 'ttl', removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ---------- Lambdas ----------
    const logSources: Record<string, string> = { ...props.hooklab.logGroups, 'insights-chat-agent': AGENT_LOGS, 'insights-api': API_LOGS };
    const mkLogs = (id: string, name: string) => new logs.LogGroup(this, id, { logGroupName: name, retention: logs.RetentionDays.ONE_MONTH, removalPolicy: cdk.RemovalPolicy.DESTROY });
    const agentLogs = mkLogs('AgentLogs', AGENT_LOGS), apiLogs = mkLogs('ApiLogs', API_LOGS);
    const env = { TABLE_NAME: jobs.tableName, KNOWLEDGE_BUCKET: knowledge.bucketName, LOG_SOURCES: JSON.stringify(logSources), STACK_NAMES: 'HookLab,HookLabInsights', NODE_OPTIONS: '--enable-source-maps' };
    const base = { runtime: lambda.Runtime.NODEJS_22_X, tracing: lambda.Tracing.ACTIVE, bundling: { minify: true, sourceMap: true } };

    const logArns = Object.values(logSources).map((n) => `arn:${this.partition}:logs:${region}:${this.account}:log-group:${n}:*`);
    const readLogs = new iam.PolicyStatement({ actions: ['logs:FilterLogEvents'], resources: logArns });
    const readCfn = new iam.PolicyStatement({ actions: ['cloudformation:ListStackResources'], resources: ['HookLab', 'HookLabInsights'].map((s) => `arn:${this.partition}:cloudformation:${region}:${this.account}:stack/${s}/*`) });
    // ---------- Model Lab: AppConfig holds the model catalog + the live selection (weights, active model, rankings) ----------
    const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, '../config/model-catalog.json'), 'utf8'));
    const acApp = new appconfig.CfnApplication(this, 'ModelLabApp', { name: 'hooklab-insights' });
    const acEnv = new appconfig.CfnEnvironment(this, 'ModelLabEnv', { applicationId: acApp.ref, name: 'prod' });
    // Predefined AppConfig.AllAtOnce has a 10-minute bake time (blocks further deployments); this one is instant.
    const acStrategy = new appconfig.CfnDeploymentStrategy(this, 'InstantStrategy', { name: 'hooklab-instant', deploymentDurationInMinutes: 0, finalBakeTimeInMinutes: 0, growthFactor: 100, growthType: 'LINEAR', replicateTo: 'NONE' });
    const profile = (id: string, name: string, file: string) => {
      const p = new appconfig.CfnConfigurationProfile(this, id, { applicationId: acApp.ref, name, locationUri: 'hosted' });
      const v = new appconfig.CfnHostedConfigurationVersion(this, id + 'V1', { applicationId: acApp.ref, configurationProfileId: p.ref, contentType: 'application/json', content: fs.readFileSync(path.join(__dirname, '../config', file), 'utf8'), description: 'initial (50/25/25)' });
      const d = new appconfig.CfnDeployment(this, id + 'Deploy', { applicationId: acApp.ref, environmentId: acEnv.ref, configurationProfileId: p.ref, configurationVersion: v.ref, deploymentStrategyId: acStrategy.ref });
      return { p, v, d };
    };
    const acCatalog = profile('CatalogProfile', 'model-catalog', 'model-catalog.json');
    const acSelection = profile('SelectionProfile', 'model-selection', 'model-selection.json');
    acSelection.d.node.addDependency(acCatalog.d); // AppConfig allows one deployment at a time per environment
    const acEnvVars = { APPCONFIG_STRATEGY_ID: acStrategy.ref, APPCONFIG_APP_ID: acApp.ref, APPCONFIG_ENV_ID: acEnv.ref, PROFILE_CATALOG_ID: acCatalog.p.ref, PROFILE_SELECTION_ID: acSelection.p.ref };
    const acArn = (rest: string) => `arn:${this.partition}:appconfig:${region}:${this.account}:${rest}`;
    const acRead = new iam.PolicyStatement({ actions: ['appconfig:StartConfigurationSession', 'appconfig:GetLatestConfiguration'], resources: [acArn(`application/${acApp.ref}/environment/${acEnv.ref}/configuration/*`)] });
    const modelArns = (catalog.models as { modelId: string }[]).flatMap((m) => m.modelId.startsWith('us.')
      ? [`arn:${this.partition}:bedrock:${region}:${this.account}:inference-profile/${m.modelId}`, `arn:${this.partition}:bedrock:*::foundation-model/${m.modelId.slice(3)}`]
      : [`arn:${this.partition}:bedrock:*::foundation-model/${m.modelId}`]);

    // ---------- Chat agent: Amazon Bedrock AgentCore Runtime (replaces the former Worker Lambda) ----------
    const agentCode = new assets.Asset(this, 'AgentCode', { path: path.join(__dirname, '../agent/dist/agent.zip') }); // built by scripts/build-agent.sh
    const agentRole = new iam.Role(this, 'AgentRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', { conditions: {
        StringEquals: { 'aws:SourceAccount': this.account }, ArnLike: { 'aws:SourceArn': `arn:${this.partition}:bedrock-agentcore:${region}:${this.account}:*` } } }),
    });
    agentCode.grantRead(agentRole);
    knowledge.grantRead(agentRole, 'projectknowledge.md'); jobs.grantReadWriteData(agentRole);
    agentRole.addToPolicy(readLogs); agentRole.addToPolicy(readCfn);
    agentRole.addToPolicy(new iam.PolicyStatement({ actions: ['bedrock:InvokeModel'], resources: modelArns })); // only the 8 catalog models
    agentRole.addToPolicy(acRead);
    agentRole.addToPolicy(new iam.PolicyStatement({ actions: ['appconfig:CreateHostedConfigurationVersion', 'appconfig:ListHostedConfigurationVersions', 'appconfig:DeleteHostedConfigurationVersion', 'appconfig:StartDeployment', 'appconfig:GetDeployment'],
      resources: [acArn(`application/${acApp.ref}`), acArn(`application/${acApp.ref}/configurationprofile/${acSelection.p.ref}`), acArn(`application/${acApp.ref}/configurationprofile/${acSelection.p.ref}/hostedconfigurationversion/*`), acArn(`application/${acApp.ref}/environment/${acEnv.ref}`), acArn(`application/${acApp.ref}/environment/${acEnv.ref}/deployment/*`), acArn(`deploymentstrategy/${acStrategy.ref}`)] }));
    agentRole.addToPolicy(new iam.PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [`arn:${this.partition}:logs:${region}:${this.account}:log-group:${AGENT_LOGS}:*`] }));
    agentRole.addToPolicy(new iam.PolicyStatement({ actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'], resources: [`arn:${this.partition}:logs:${region}:${this.account}:log-group:/aws/bedrock-agentcore/runtimes/*`] }));
    agentRole.addToPolicy(new iam.PolicyStatement({ actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords'], resources: ['*'] }));
    agentRole.addToPolicy(new iam.PolicyStatement({ actions: ['cloudwatch:PutMetricData'], resources: ['*'], conditions: { StringEquals: { 'cloudwatch:namespace': 'bedrock-agentcore' } } }));
    const runtime = new agentcore.CfnRuntime(this, 'ChatAgent', {
      agentRuntimeName: 'hooklab_insights_agent', description: 'HookLab Insights chat agent (Claude Sonnet 4.6, tool use, reasoning logging)',
      roleArn: agentRole.roleArn,
      agentRuntimeArtifact: { codeConfiguration: { runtime: 'PYTHON_3_13', entryPoint: ['main.py'], code: { s3: { bucket: agentCode.s3BucketName, prefix: agentCode.s3ObjectKey } } } },
      networkConfiguration: { networkMode: 'PUBLIC' }, protocolConfiguration: 'HTTP',
      environmentVariables: { TABLE_NAME: jobs.tableName, KNOWLEDGE_BUCKET: knowledge.bucketName, LOG_SOURCES: JSON.stringify(logSources), STACK_NAMES: 'HookLab,HookLabInsights', MODEL_ID, CHAT_LOG_GROUP: AGENT_LOGS, ...acEnvVars },
    });
    runtime.node.addDependency(agentRole);
    runtime.node.addDependency(acSelection.d);

    const api = new nodejs.NodejsFunction(this, 'Api', { ...base, entry: path.join(__dirname, '../lambda/api.ts'), memorySize: 256, timeout: cdk.Duration.seconds(28), logGroup: apiLogs,
      bundling: { ...base.bundling, externalModules: [] }, // bundle the newer AgentCore SDK client
      environment: { ...env, ...acEnvVars, AGENT_RUNTIME_ARN: runtime.attrAgentRuntimeArn } });
    api.addToRolePolicy(acRead);
    api.addToRolePolicy(readLogs); api.addToRolePolicy(readCfn); knowledge.grantRead(api, 'projectknowledge.md'); jobs.grantReadWriteData(api);
    api.addToRolePolicy(new iam.PolicyStatement({ actions: ['bedrock-agentcore:InvokeAgentRuntime'], resources: [runtime.attrAgentRuntimeArn, `${runtime.attrAgentRuntimeArn}/*`] }));

    // ---------- HTTP API (JWT = the HookLab Cognito pool: any signed-in HookLab user may use Insights) ----------
    const httpApi = new apigw.HttpApi(this, 'HttpApi', { apiName: 'hooklab-insights', createDefaultStage: false });
    const stage = new apigw.HttpStage(this, 'Stage', { httpApi, stageName: '$default', autoDeploy: true, throttle: { rateLimit: 20, burstLimit: 40 } });
    (stage.node.defaultChild as apigw.CfnStage).routeSettings = { 'POST /api/{proxy+}': { ThrottlingRateLimit: 2, ThrottlingBurstLimit: 5 } };
    const authorizer = new authz.HttpJwtAuthorizer('Jwt', `https://cognito-idp.${region}.amazonaws.com/${props.hooklab.userPoolId}`, { jwtAudience: [props.hooklab.clientId] });
    const apiInt = new integ.HttpLambdaIntegration('ApiInt', api);
    const routes = httpApi.addRoutes({ path: '/api/{proxy+}', methods: [apigw.HttpMethod.GET, apigw.HttpMethod.POST], integration: apiInt, authorizer });
    routes.forEach((r) => stage.node.addDependency(r)); // route-level throttle settings require the routes to exist first
    const apiDomain = cdk.Fn.select(2, cdk.Fn.split('/', httpApi.apiEndpoint));

    // ---------- Static site (S3) behind CloudFront ----------
    const zone = r53.HostedZone.fromHostedZoneAttributes(this, 'Zone', { hostedZoneId: props.hostedZoneId, zoneName: props.zoneName });
    const cert = new acm.Certificate(this, 'Cert', { domainName: props.domainName, validation: acm.CertificateValidation.fromDns(zone) });
    const site = new s3.Bucket(this, 'Site', { blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, enforceSSL: true, encryption: s3.BucketEncryption.S3_MANAGED, removalPolicy: cdk.RemovalPolicy.DESTROY, autoDeleteObjects: true });
    const headers = new cf.ResponseHeadersPolicy(this, 'SecHeaders', { securityHeadersBehavior: {
      contentSecurityPolicy: { override: true, contentSecurityPolicy: "default-src 'self'; connect-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'" },
      strictTransportSecurity: { override: true, accessControlMaxAge: cdk.Duration.days(365), includeSubdomains: true },
      contentTypeOptions: { override: true }, frameOptions: { override: true, frameOption: cf.HeadersFrameOption.DENY },
      referrerPolicy: { override: true, referrerPolicy: cf.HeadersReferrerPolicy.NO_REFERRER },
    } });
    const dist = new cf.Distribution(this, 'Dist', {
      domainNames: [props.domainName], certificate: cert, defaultRootObject: 'index.html', priceClass: cf.PriceClass.PRICE_CLASS_100,
      minimumProtocolVersion: cf.SecurityPolicyProtocol.TLS_V1_2_2021,
      defaultBehavior: { origin: origins.S3BucketOrigin.withOriginAccessControl(site), viewerProtocolPolicy: cf.ViewerProtocolPolicy.REDIRECT_TO_HTTPS, responseHeadersPolicy: headers, compress: true },
      additionalBehaviors: { '/api/*': { origin: new origins.HttpOrigin(apiDomain, { protocolPolicy: cf.OriginProtocolPolicy.HTTPS_ONLY }), viewerProtocolPolicy: cf.ViewerProtocolPolicy.REDIRECT_TO_HTTPS, allowedMethods: cf.AllowedMethods.ALLOW_ALL, cachePolicy: cf.CachePolicy.CACHING_DISABLED, originRequestPolicy: cf.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER } },
    });
    new s3deploy.BucketDeployment(this, 'Deploy', { destinationBucket: site, distribution: dist, distributionPaths: ['/*'], sources: [s3deploy.Source.asset(path.join(__dirname, '../web'))] });
    new r53.ARecord(this, 'A', { zone, recordName: 'insights', target: r53.RecordTarget.fromAlias(new r53t.CloudFrontTarget(dist)) });
    new r53.AaaaRecord(this, 'AAAA', { zone, recordName: 'insights', target: r53.RecordTarget.fromAlias(new r53t.CloudFrontTarget(dist)) });

    new cdk.CfnOutput(this, 'Url', { value: `https://${props.domainName}` });
    new cdk.CfnOutput(this, 'AgentRuntimeArn', { value: runtime.attrAgentRuntimeArn });
    new cdk.CfnOutput(this, 'KnowledgeBucketName', { value: knowledge.bucketName });
  }
}
