// Builds projectknowledge.md = knowledge/narrative.md + a live inventory read from AWS, then uploads it to the knowledge bucket.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const aws = (...a) => JSON.parse(execFileSync('aws', [...a, '--output', 'json', '--region', 'us-east-1'], { encoding: 'utf8', maxBuffer: 64e6 }) || 'null');
const stacks = ['HookLab', 'HookLabInsights'];
const bucket = aws('cloudformation', 'describe-stacks', '--stack-name', 'HookLabInsights').Stacks[0].Outputs.find((o) => o.OutputKey === 'KnowledgeBucketName').OutputValue;

let md = readFileSync(join(root, 'knowledge/narrative.md'), 'utf8').trimEnd();
md += `\n\n---\n\n## Live inventory (generated ${new Date().toISOString()})\n`;
const all = {};
const res = aws('cloudformation', 'list-stack-resources', '--stack-name', 'HookLabInsights').StackResourceSummaries;
const appIds = { app: res.find((r) => r.ResourceType === 'AWS::AppConfig::Application').PhysicalResourceId, env: res.find((r) => r.ResourceType === 'AWS::AppConfig::Environment').PhysicalResourceId,
  cat: res.find((r) => r.ResourceType === 'AWS::AppConfig::ConfigurationProfile' && /Catalog/.test(r.LogicalResourceId)).PhysicalResourceId, sel: res.find((r) => r.ResourceType === 'AWS::AppConfig::ConfigurationProfile' && /Selection/.test(r.LogicalResourceId)).PhysicalResourceId };
for (const s of stacks) {
  const items = []; let token;
  do { const r = aws('cloudformation', 'list-stack-resources', '--stack-name', s, ...(token ? ['--starting-token', token] : [])); items.push(...r.StackResourceSummaries); token = r.NextToken; } while (token);
  const live = items.filter((i) => i.ResourceStatus !== 'DELETE_COMPLETE');
  const by = {}; for (const i of live) { by[i.ResourceType] = (by[i.ResourceType] ?? 0) + 1; all[i.ResourceType] = (all[i.ResourceType] ?? 0) + 1; }
  md += `\n### Stack \`${s}\`: ${live.length} resources, ${Object.keys(by).length} distinct types\n\n| CloudFormation resource type | Count |\n|---|---|\n`;
  md += Object.entries(by).sort().map(([t, n]) => `| ${t} | ${n} |`).join('\n') + '\n';
}
const nonMeta = Object.keys(all).filter((t) => t !== 'AWS::CDK::Metadata');
const services = new Set(nonMeta.map((t) => t.split('::')[1]));
md += `\n### Totals across both stacks\n- Resources: ${Object.values(all).reduce((a, b) => a + b, 0)}\n- Distinct resource types: ${Object.keys(all).length}\n- Distinct AWS services (the middle part of the type name): ${services.size}: ${[...services].sort().join(', ')}\n`;
md += `- Note: CDK helper constructs add IAM roles/policies, Lambda functions for custom resources (bucket deployment, auto-delete), and AWS::CDK::Metadata, so the counts are higher than the number of "things you would draw on a diagram".\n`;

const fns = aws('lambda', 'list-functions').Functions.filter((f) => /^HookLab(Insights)?-/.test(f.FunctionName));
md += `\n### Lambda functions (deployed configuration)\n\n| Function | Runtime | Memory MB | Timeout s |\n|---|---|---|---|\n` + fns.map((f) => `| ${f.FunctionName} | ${f.Runtime} | ${f.MemorySize} | ${f.Timeout} |`).join('\n') + '\n';
md += `\n### LLM in use (live)\n- Only the Insights chatbot agent (AgentCore Runtime \`hooklab_insights_agent\`, Python 3.13) calls an LLM, via Amazon Bedrock Converse in us-east-1. HookLab itself has no LLM.\n`;
try {
  const live = JSON.parse(execFileSync('python3', ['-c', `
import boto3,json,sys
d=boto3.client('appconfigdata',region_name='us-east-1'); ids=json.loads(sys.argv[1])
def get(p):
    t=d.start_configuration_session(ApplicationIdentifier=ids['app'],EnvironmentIdentifier=ids['env'],ConfigurationProfileIdentifier=ids[p])['InitialConfigurationToken']
    return json.loads(d.get_latest_configuration(ConfigurationToken=t)['Configuration'].read())
print(json.dumps({'cat':get('cat'),'sel':get('sel')}))`, JSON.stringify(appIds)], { encoding: 'utf8' }));
  const { cat, sel } = live; const by = Object.fromEntries(cat.models.map((m) => [m.id, m])); const act = by[sel.activeModelId];
  md += `- **Currently live model: ${act.name} (${act.vendor}), \`${act.modelId}\`.** Applied weights: quality ${sel.weights.quality}% / cost ${sel.weights.cost}% / latency ${sel.weights.latency}%.\n`;
  if (sel.lastEvaluation) md += `- Last Model Lab evaluation: ${sel.lastEvaluation.at} by ${sel.lastEvaluation.by}: ${sel.lastEvaluation.reason}\n`;
  md += `\n| Model | Vendor | Bedrock id | Quality index | Price in/out per 1M tokens (approx) |\n|---|---|---|---|---|\n` + cat.models.map((m) => `| ${m.name} | ${m.vendor} | ${m.modelId} | ${m.quality} | ${m.priceIn} / ${m.priceOut} |`).join('\n') + '\n';
  if (sel.lastEvaluation) md += `\nRanking at the last evaluation (${sel.lastEvaluation.weights.quality}/${sel.lastEvaluation.weights.cost}/${sel.lastEvaluation.weights.latency}): ` + sel.lastEvaluation.ranking.map((r) => `${r.rank}. ${by[r.id].name} (${r.score})`).join('; ') + '\n';
} catch (e) { md += `- (live model-selection lookup failed during publishing: ${String(e.message).slice(0, 100)})\n`; }

writeFileSync(join(root, 'projectknowledge.md'), md);
execFileSync('aws', ['s3', 'cp', join(root, 'projectknowledge.md'), `s3://${bucket}/projectknowledge.md`, '--content-type', 'text/markdown', '--region', 'us-east-1'], { stdio: 'inherit' });
console.log(`published projectknowledge.md (${md.length} chars) to s3://${bucket}`);
