import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { CloudFormationClient, ListStackResourcesCommand } from '@aws-sdk/client-cloudformation';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';

/** source name -> CloudWatch log group (allow-list; the only groups these Lambdas may read). */
export const SOURCES: Record<string, string> = JSON.parse(process.env.LOG_SOURCES ?? '{}');
export const STACKS = (process.env.STACK_NAMES ?? 'HookLab,HookLabInsights').split(',');
const logs = new CloudWatchLogsClient({});
const cfn = new CloudFormationClient({});
const s3 = new S3Client({});

/** Defence in depth: logs should hold no secrets, but mask IPs and token-like strings anyway. */
export function mask(s: string): string {
  return s
    .replace(/\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\b/g, '$1.x')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g, '[jwt-redacted]')
    .replace(/whsec_[0-9a-f]{8,}/g, 'whsec_[redacted]')
    .replace(/(authorization["']?\s*[:=]\s*["']?)[^"',}\s]+(\s[^"',}\s]+)?/gi, '$1[redacted]');
}

/** Each whitespace-separated term becomes a quoted CloudWatch term (AND semantics). */
export function buildPattern(filter?: string): string | undefined {
  const terms = (filter ?? '').replace(/["\\]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 6);
  return terms.length ? terms.map((t) => `"${t}"`).join(' ') : undefined;
}

export async function queryLogs(source: string, minutes: number, filter?: string, limit = 25) {
  const group = SOURCES[source];
  if (!group) throw new Error(`unknown source '${source}'. Valid: ${Object.keys(SOURCES).join(', ')}`);
  minutes = Math.min(Math.max(Math.floor(minutes) || 60, 1), 10080);
  limit = Math.min(Math.max(Math.floor(limit) || 25, 1), 50);
  const startTime = Date.now() - minutes * 60000;
  const all: { time: string; message: string }[] = [];
  let nextToken: string | undefined;
  for (let page = 0; page < 6; page++) {
    const r = await logs.send(new FilterLogEventsCommand({ logGroupName: group, startTime, filterPattern: buildPattern(filter), nextToken, limit: 100 }));
    for (const e of r.events ?? []) all.push({ time: new Date(e.timestamp ?? 0).toISOString(), message: e.message ?? '' });
    nextToken = r.nextToken; if (!nextToken) break;
  }
  const recent = all.slice(-limit).reverse(); // newest first
  return { source, logGroup: group, windowMinutes: minutes, matched: all.length, returned: recent.length, events: recent.map((e) => ({ time: e.time, message: mask(e.message.trim()).slice(0, 1500) })) };
}

/** Parsed LLM call records (prompt, tool calls, reasoning, response, token usage) written by the chat worker. */
export async function llmCallRecords(minutes: number, limit = 10, filter?: string) {
  const group = SOURCES['insights-chat-agent']; if (!group) throw new Error('no chat log group');
  minutes = Math.min(Math.max(Math.floor(minutes) || 60, 1), 10080); limit = Math.min(Math.max(Math.floor(limit) || 10, 1), 30);
  const startTime = Date.now() - minutes * 60000; const out: any[] = []; let nextToken: string | undefined;
  for (let page = 0; page < 8; page++) {
    const r = await logs.send(new FilterLogEventsCommand({ logGroupName: group, startTime, filterPattern: buildPattern(`llm_call ${filter ?? ''}`), nextToken, limit: 100 }));
    for (const e of r.events ?? []) {
      const m = e.message ?? ''; const i = m.indexOf('{'); if (i < 0) continue;
      try { const j = JSON.parse(m.slice(i)); if (j.type === 'llm_call') out.push(JSON.parse(mask(JSON.stringify(j)))); } catch { /* skip truncated line */ }
    }
    nextToken = r.nextToken; if (!nextToken) break;
  }
  return out.slice(-limit).reverse();
}

export async function stackResources(stack?: string) {
  const names = stack ? STACKS.filter((s) => s === stack) : STACKS;
  if (!names.length) throw new Error(`unknown stack. Valid: ${STACKS.join(', ')}`);
  const result: any = { stacks: {} as Record<string, any>, totals: {} };
  const typeCount: Record<string, number> = {}; let total = 0;
  for (const name of names) {
    const items: any[] = []; let next: string | undefined;
    do { const r = await cfn.send(new ListStackResourcesCommand({ StackName: name, NextToken: next })); items.push(...(r.StackResourceSummaries ?? [])); next = r.NextToken; } while (next);
    const byType: Record<string, number> = {};
    for (const it of items) { if (it.ResourceStatus === 'DELETE_COMPLETE') continue; byType[it.ResourceType] = (byType[it.ResourceType] ?? 0) + 1; typeCount[it.ResourceType] = (typeCount[it.ResourceType] ?? 0) + 1; total++; }
    result.stacks[name] = { resources: Object.values(byType).reduce((a, b) => a + b, 0), byType };
  }
  result.totals = { resources: total, distinctResourceTypes: Object.keys(typeCount).length, byType: typeCount };
  return result;
}

let cache: { at: number; text: string; modified?: string } | undefined;
export async function loadKnowledge(): Promise<{ text: string; modified?: string }> {
  if (cache && Date.now() - cache.at < 30000) return cache;
  const r = await s3.send(new GetObjectCommand({ Bucket: process.env.KNOWLEDGE_BUCKET!, Key: 'projectknowledge.md' }));
  cache = { at: Date.now(), text: await r.Body!.transformToString(), modified: r.LastModified?.toISOString() };
  return cache;
}
