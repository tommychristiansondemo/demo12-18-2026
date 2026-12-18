import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { randomBytes } from 'crypto';
import { ddb, TABLE, TTL_SECONDS, ID_RE } from './lib/db';
import { SIG_HEADER, verify } from './lib/signing';
import { log } from './lib/log';

const MAX_BODY = 200 * 1024;
const json = (statusCode: number, o: unknown): APIGatewayProxyResultV2 => ({ statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(o) });

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  const id = event.pathParameters?.id ?? '';
  if (!ID_RE.test(id)) return json(404, { error: 'unknown endpoint' });

  const raw = event.body ?? '';
  const buf = event.isBase64Encoded ? Buffer.from(raw, 'base64') : Buffer.from(raw, 'utf8');
  if (buf.length > MAX_BODY) return json(413, { error: `body exceeds ${MAX_BODY} bytes` });

  const meta = await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: `EP#${id}`, sk: 'META' } }));
  if (!meta.Item) return json(404, { error: 'unknown endpoint' });

  const text = buf.toString('utf8');
  const isText = Buffer.from(text, 'utf8').equals(buf);
  const headers = event.headers ?? {};
  const sig = verify(meta.Item.secret as string, isText ? text : buf.toString('latin1'), headers[SIG_HEADER]);
  // CloudFront appends the real client IP as the LAST x-forwarded-for entry.
  const xff = (headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const sourceIp = xff[xff.length - 1] ?? event.requestContext.http.sourceIp;

  const now = Date.now();
  const eventId = `${String(now).padStart(13, '0')}_${randomBytes(3).toString('hex')}`;
  await ddb.send(new PutCommand({
    TableName: TABLE,
    Item: {
      pk: `EP#${id}`, sk: `EV#${eventId}`, eventId, ts: new Date(now).toISOString(),
      method: event.requestContext.http.method, path: event.rawPath, query: event.rawQueryString,
      headers, body: isText ? text : buf.toString('base64'), bodyEncoding: isText ? 'utf8' : 'base64',
      size: buf.length, sourceIp, signature: sig.result, signatureStale: sig.stale ?? false,
      ttl: Math.floor(now / 1000) + TTL_SECONDS,
    },
  }));
  log('info', 'captured', { endpointId: id, size: buf.length, signature: sig.result, method: event.requestContext.http.method });
  return json(200, { ok: true, eventId });
};
