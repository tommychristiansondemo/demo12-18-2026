import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, DeleteCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { randomBytes } from 'crypto';
import { SOURCES, loadKnowledge, queryLogs, llmCallRecords } from './lib/tools';
import { getConfig } from './lib/appconfig';
import { log } from './lib/log';

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const agent = new BedrockAgentCoreClient({});
const TABLE = process.env.TABLE_NAME!;
const CHATS_PER_MIN = 6;
class HttpError extends Error { constructor(public status: number, m: string) { super(m); } }
const res = (statusCode: number, o: unknown): APIGatewayProxyResultV2 => ({ statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(o) });

async function rateLimit(sub: string, prefix: string) {
  const minute = Math.floor(Date.now() / 60000);
  const rl = await ddb.send(new UpdateCommand({ TableName: TABLE, Key: { pk: `${prefix}${sub}`, sk: String(minute) }, UpdateExpression: 'ADD n :one SET #t = :ttl', ExpressionAttributeNames: { '#t': 'ttl' }, ExpressionAttributeValues: { ':one': 1, ':ttl': Math.floor(Date.now() / 1000) + 300 }, ReturnValues: 'UPDATED_NEW' }));
  if ((rl.Attributes?.n as number) > CHATS_PER_MIN) throw new HttpError(429, `limit of ${CHATS_PER_MIN} requests per minute reached; wait a moment`);
}
/** The AgentCore agent acknowledges immediately and finishes the job in the background (the browser polls GET /chat/{jobId}). */
async function invokeAgent(payload: object) {
  const jobId = (payload as any).jobId as string;
  const r = await agent.send(new InvokeAgentRuntimeCommand({ agentRuntimeArn: process.env.AGENT_RUNTIME_ARN!, runtimeSessionId: `hooklab-chat-${jobId}`, contentType: 'application/json', accept: 'application/json', payload: Buffer.from(JSON.stringify(payload)) }));
  const ack = JSON.parse((await r.response?.transformToString()) || '{}');
  if (!ack.accepted) throw new Error(ack.error ?? 'agent rejected the job');
}
async function failJob(jobId: string, msg: string, e: any) {
  log('error', 'agent invoke failed', { jobId, err: String(e?.message).slice(0, 200) });
  await ddb.send(new UpdateCommand({ TableName: TABLE, Key: { pk: `JOB#${jobId}`, sk: 'JOB' }, UpdateExpression: 'SET #s = :s, #e = :e', ExpressionAttributeNames: { '#s': 'status', '#e': 'error' }, ExpressionAttributeValues: { ':s': 'error', ':e': msg } }));
}

export const handler = async (event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> => {
  const claims = event.requestContext.authorizer.jwt.claims;
  const sub = String(claims.sub); const username = String(claims['cognito:username'] ?? 'user').slice(0, 64);
  const method = event.requestContext.http.method; const path = event.rawPath.replace(/^\/api/, '').replace(/\/$/, '');
  const q = event.queryStringParameters ?? {};
  try {
    if (method === 'GET' && path === '/sources') return res(200, { sources: Object.keys(SOURCES) });
    if (method === 'GET' && path === '/knowledge') { const k = await loadKnowledge(); return res(200, { markdown: k.text, modified: k.modified }); }
    if (method === 'GET' && path === '/logs') return res(200, await queryLogs(String(q.source ?? ''), Number(q.minutes) || 60, q.filter, Number(q.limit) || 25));
    if (method === 'GET' && path === '/llm') return res(200, { calls: await llmCallRecords(Number(q.minutes) || 1440, Number(q.limit) || 10, q.filter) });

    if (method === 'GET' && path === '/modellab') {
      const [catalog, selection] = await Promise.all([getConfig('model-catalog'), getConfig('model-selection')]);
      return res(200, { catalog, selection });
    }
    if (method === 'POST' && path === '/modellab/evaluate') {
      let body: any; try { body = JSON.parse(event.body ?? ''); } catch { throw new HttpError(400, 'invalid JSON'); }
      const w = body?.weights; const keys = ['quality', 'cost', 'latency'];
      if (!w || typeof w !== 'object' || keys.some((k) => !Number.isInteger(w[k]) || w[k] < 0 || w[k] > 100) || keys.reduce((a, k) => a + w[k], 0) !== 100) throw new HttpError(400, 'weights must be integers 0-100 for quality, cost and latency that add up to exactly 100');
      await rateLimit(sub, 'RL#');
      // One evaluation at a time (each one probes all 8 models and publishes a new AppConfig version).
      const now = Math.floor(Date.now() / 1000);
      try { await ddb.send(new PutCommand({ TableName: TABLE, Item: { pk: 'LOCK#eval', sk: 'LOCK', until: now + 120, owner: username, ttl: now + 300 }, ConditionExpression: 'attribute_not_exists(pk) OR #u < :now', ExpressionAttributeNames: { '#u': 'until' }, ExpressionAttributeValues: { ':now': now } })); }
      catch (e: any) { if (e?.name === 'ConditionalCheckFailedException') throw new HttpError(409, 'Another student\'s model evaluation is in progress. Try again in a few seconds.'); throw e; }
      const jobId = randomBytes(12).toString('hex');
      await ddb.send(new PutCommand({ TableName: TABLE, Item: { pk: `JOB#${jobId}`, sk: 'JOB', owner: sub, status: 'pending', kind: 'eval', createdAt: new Date().toISOString(), ttl: now + 86400 } }));
      try { await invokeAgent({ action: 'eval', jobId, username, weights: { quality: w.quality, cost: w.cost, latency: w.latency } }); }
      catch (e: any) { await failJob(jobId, 'The model evaluation service is unavailable right now. Please try again.', e); await ddb.send(new DeleteCommand({ TableName: TABLE, Key: { pk: 'LOCK#eval', sk: 'LOCK' } })); }
      log('info', 'model eval accepted', { jobId, user: username, weights: w });
      return res(202, { jobId });
    }

    if (method === 'POST' && path === '/chat') {
      let body: any; try { body = JSON.parse(event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString() : event.body ?? ''); } catch { throw new HttpError(400, 'invalid JSON'); }
      const msgs = body?.messages;
      if (!Array.isArray(msgs) || msgs.length < 1 || msgs.length > 12) throw new HttpError(400, 'messages must be 1-12 items');
      const clean = msgs.map((m: any) => {
        if (!['user', 'assistant'].includes(m?.role) || typeof m?.content !== 'string' || !m.content.trim() || m.content.length > 4000) throw new HttpError(400, 'each message needs role user|assistant and 1-4000 chars of content');
        return { role: m.role, content: m.content };
      });
      if (clean[0].role !== 'user' || clean[clean.length - 1].role !== 'user') throw new HttpError(400, 'conversation must start and end with a user message');
      for (let i = 1; i < clean.length; i++) if (clean[i].role === clean[i - 1].role) throw new HttpError(400, 'roles must alternate');
      await rateLimit(sub, 'RL#');
      const jobId = randomBytes(12).toString('hex');
      await ddb.send(new PutCommand({ TableName: TABLE, Item: { pk: `JOB#${jobId}`, sk: 'JOB', owner: sub, status: 'pending', createdAt: new Date().toISOString(), ttl: Math.floor(Date.now() / 1000) + 86400 } }));
      try { await invokeAgent({ jobId, sub, username, messages: clean }); }
      catch (e: any) { await failJob(jobId, 'The assistant is unavailable right now. Please try again.', e); }
      log('info', 'chat accepted', { jobId, user: username, runtime: 'agentcore' });
      return res(202, { jobId });
    }
    const m = path.match(/^\/chat\/([0-9a-f]{24})$/);
    if (method === 'GET' && m) {
      const r = await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: `JOB#${m[1]}`, sk: 'JOB' } }));
      if (!r.Item || r.Item.owner !== sub) throw new HttpError(404, 'not found');
      const { status, answer, steps, reasoning, error, ms, result, modelName, modelVendor } = r.Item; return res(200, { status, answer, steps, reasoning, error, ms, result, modelName, modelVendor });
    }
    throw new HttpError(404, 'not found');
  } catch (e: any) {
    if (e instanceof HttpError) return res(e.status, { error: e.message });
    if (/unknown source/.test(String(e?.message))) return res(400, { error: e.message });
    log('error', 'unhandled', { err: String(e?.message).slice(0, 200) });
    return res(500, { error: 'internal error' });
  }
};
