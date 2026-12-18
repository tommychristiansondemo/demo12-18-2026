import type { APIGatewayProxyEventV2WithJWTAuthorizer, APIGatewayProxyResultV2 } from 'aws-lambda';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand, BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { randomBytes } from 'crypto';
import { ddb, TABLE, TTL_SECONDS, ID_RE } from './lib/db';
import { sign, SIG_HEADER } from './lib/signing';
import { EVENT_TYPES, buildEvent, EventType } from './lib/simulator';
import { cleanHeaders, sendRequest } from './lib/http';
import { log } from './lib/log';

const MAX_ENDPOINTS = 20;
const OUTBOUND_PER_MIN = 30;
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

class HttpError extends Error { constructor(public status: number, msg: string) { super(msg); } }
const res = (statusCode: number, o: unknown): APIGatewayProxyResultV2 => ({ statusCode, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify(o) });

async function ownedEndpoint(sub: string, id: string) {
  if (!ID_RE.test(id)) throw new HttpError(404, 'not found');
  const own = await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: `USER#${sub}`, sk: `EP#${id}` } }));
  if (!own.Item) throw new HttpError(404, 'not found'); // also hides other users' endpoints
  const meta = await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: `EP#${id}`, sk: 'META' } }));
  if (!meta.Item) throw new HttpError(404, 'not found');
  return meta.Item;
}

async function outboundAllowed(sub: string) {
  const minute = Math.floor(Date.now() / 60000);
  const r = await ddb.send(new UpdateCommand({
    TableName: TABLE, Key: { pk: `USER#${sub}`, sk: `RL#${minute}` },
    UpdateExpression: 'ADD n :one SET #t = :ttl', ExpressionAttributeNames: { '#t': 'ttl' },
    ExpressionAttributeValues: { ':one': 1, ':ttl': Math.floor(Date.now() / 1000) + 300 }, ReturnValues: 'UPDATED_NEW',
  }));
  if ((r.Attributes?.n as number) > OUTBOUND_PER_MIN) throw new HttpError(429, `limit of ${OUTBOUND_PER_MIN} outbound requests per minute reached`);
}

function parseBody(event: APIGatewayProxyEventV2WithJWTAuthorizer): any {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString() : event.body;
  if (raw.length > 300 * 1024) throw new HttpError(413, 'request too large');
  try { const v = JSON.parse(raw); if (v === null || typeof v !== 'object' || Array.isArray(v)) throw 0; return v; } catch { throw new HttpError(400, 'body must be a JSON object'); }
}

const publicEvent = (i: any) => ({ eventId: i.eventId, ts: i.ts, method: i.method, path: i.path, query: i.query, headers: i.headers, body: i.body, bodyEncoding: i.bodyEncoding, size: i.size, sourceIp: i.sourceIp, signature: i.signature, signatureStale: i.signatureStale });

export const handler = async (event: APIGatewayProxyEventV2WithJWTAuthorizer): Promise<APIGatewayProxyResultV2> => {
  const sub = event.requestContext.authorizer.jwt.claims.sub as string;
  const method = event.requestContext.http.method;
  const path = event.rawPath.replace(/^\/api/, '').replace(/\/$/, '');
  try {
    // GET /endpoints
    if (method === 'GET' && path === '/endpoints') {
      const r = await ddb.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)', ExpressionAttributeValues: { ':p': `USER#${sub}`, ':s': 'EP#' } }));
      return res(200, { endpoints: (r.Items ?? []).map((i) => ({ id: i.id, name: i.name, createdAt: i.createdAt })) });
    }
    // POST /endpoints
    if (method === 'POST' && path === '/endpoints') {
      const b = parseBody(event);
      const name = typeof b.name === 'string' ? b.name.trim() : '';
      if (!/^[\w .\-]{1,60}$/.test(name)) throw new HttpError(400, 'name must be 1-60 chars: letters, digits, space, _ . -');
      const existing = await ddb.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)', ExpressionAttributeValues: { ':p': `USER#${sub}`, ':s': 'EP#' }, Select: 'COUNT' }));
      if ((existing.Count ?? 0) >= MAX_ENDPOINTS) throw new HttpError(409, `limit of ${MAX_ENDPOINTS} endpoints reached`);
      const id = randomBytes(12).toString('hex');
      const secret = `whsec_${randomBytes(24).toString('hex')}`;
      const createdAt = new Date().toISOString();
      await ddb.send(new PutCommand({ TableName: TABLE, Item: { pk: `EP#${id}`, sk: 'META', id, owner: sub, name, secret, createdAt } }));
      await ddb.send(new PutCommand({ TableName: TABLE, Item: { pk: `USER#${sub}`, sk: `EP#${id}`, id, name, createdAt } }));
      log('info', 'endpoint created', { endpointId: id });
      return res(201, { id, name, createdAt, secret });
    }

    const m = path.match(/^\/endpoints\/([^/]+)(?:\/(events|simulate)(?:\/([^/]+)\/(replay))?)?$/);
    if (!m) throw new HttpError(404, 'not found');
    const [, id, sub1, eventId] = m;
    const ep = await ownedEndpoint(sub, id);

    // GET /endpoints/{id}
    if (method === 'GET' && !sub1) return res(200, { id, name: ep.name, createdAt: ep.createdAt, secret: ep.secret });
    // DELETE /endpoints/{id}
    if (method === 'DELETE' && !sub1) {
      const ev = await ddb.send(new QueryCommand({ TableName: TABLE, KeyConditionExpression: 'pk = :p', ExpressionAttributeValues: { ':p': `EP#${id}` }, ProjectionExpression: 'pk, sk', Limit: 500 }));
      const keys = (ev.Items ?? []).map((i) => ({ pk: i.pk, sk: i.sk }));
      keys.push({ pk: `USER#${sub}`, sk: `EP#${id}` });
      for (let i = 0; i < keys.length; i += 25) {
        await ddb.send(new BatchWriteCommand({ RequestItems: { [TABLE]: keys.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } })) } }));
      }
      return res(200, { deleted: true });
    }
    // GET /endpoints/{id}/events?after=<eventId>
    if (method === 'GET' && sub1 === 'events' && !eventId) {
      const after = event.queryStringParameters?.after;
      const q: any = { TableName: TABLE, ScanIndexForward: false, Limit: 100 };
      if (after && /^\d{13}_[0-9a-f]{6}$/.test(after)) {
        q.KeyConditionExpression = 'pk = :p AND sk > :a'; q.ExpressionAttributeValues = { ':p': `EP#${id}`, ':a': `EV#${after}` };
      } else {
        q.KeyConditionExpression = 'pk = :p AND begins_with(sk, :s)'; q.ExpressionAttributeValues = { ':p': `EP#${id}`, ':s': 'EV#' };
      }
      const r = await ddb.send(new QueryCommand(q));
      return res(200, { events: (r.Items ?? []).map(publicEvent) });
    }
    // POST /endpoints/{id}/events/{eventId}/replay
    if (method === 'POST' && sub1 === 'events' && eventId) {
      if (!/^\d{13}_[0-9a-f]{6}$/.test(eventId)) throw new HttpError(400, 'bad event id');
      const orig = await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: `EP#${id}`, sk: `EV#${eventId}` } }));
      if (!orig.Item) throw new HttpError(404, 'event not found (it may have expired)');
      const b = parseBody(event);
      const m2 = String(b.method ?? orig.Item.method).toUpperCase();
      if (!METHODS.includes(m2)) throw new HttpError(400, 'method not allowed');
      let body = typeof b.body === 'string' ? b.body : (orig.Item.bodyEncoding === 'utf8' ? orig.Item.body : '');
      if (body.length > 200 * 1024) throw new HttpError(413, 'body too large');
      const headers = cleanHeaders(b.headers && typeof b.headers === 'object' ? b.headers : orig.Item.headers);
      delete headers[SIG_HEADER];
      if (b.resign === true) headers[SIG_HEADER] = sign(ep.secret as string, body);
      else if (typeof (b.headers?.[SIG_HEADER] ?? orig.Item.headers?.[SIG_HEADER]) === 'string') headers[SIG_HEADER] = (b.headers?.[SIG_HEADER] ?? orig.Item.headers[SIG_HEADER]);
      await outboundAllowed(sub);
      const out = await sendRequest(m2, b.url, headers, body);
      log('info', 'replayed', { endpointId: id, status: out.status, ms: out.ms });
      return res(200, { response: out });
    }
    // POST /endpoints/{id}/simulate
    if (method === 'POST' && sub1 === 'simulate') {
      const b = parseBody(event);
      if (!EVENT_TYPES.includes(b.type)) throw new HttpError(400, `type must be one of ${EVENT_TYPES.join(', ')}`);
      const payload = JSON.stringify(buildEvent(b.type as EventType));
      const headers = { 'content-type': 'application/json', 'x-hooklab-event': b.type, [SIG_HEADER]: sign(ep.secret as string, payload) };
      await outboundAllowed(sub);
      const out = await sendRequest('POST', b.url, headers, payload);
      log('info', 'simulated', { endpointId: id, type: b.type, status: out.status, ms: out.ms });
      return res(200, { sent: JSON.parse(payload), response: out });
    }
    throw new HttpError(404, 'not found');
  } catch (e: any) {
    if (e instanceof HttpError) return res(e.status, { error: e.message });
    // Errors from the outbound request (bad URL, blocked address, timeout) are user-facing 400s.
    if (/url|address|host|timed out|ENOTFOUND|ECONNREFUSED|ECONNRESET|certificate/i.test(String(e?.message))) {
      log('warn', 'outbound failed', { reason: String(e.message).slice(0, 120) });
      return res(400, { error: `request failed: ${String(e.message).slice(0, 160)}` });
    }
    log('error', 'unhandled', { err: String(e?.message).slice(0, 200) });
    return res(500, { error: 'internal error' });
  }
};
