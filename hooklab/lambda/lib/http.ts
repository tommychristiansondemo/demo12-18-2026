import * as http from 'http';
import * as https from 'https';
import { safeLookup, validateTargetUrl } from './ssrf';

export interface OutResult { status: number; headers: Record<string, string>; body: string; truncated: boolean; ms: number }

const DROP = /^(host|content-length|connection|transfer-encoding|upgrade|expect|te|trailer|proxy-.*|x-forwarded-.*|cloudfront-.*|x-amz-.*|x-amzn-.*|via|forwarded)$/i;
export const MAX_RESP = 64 * 1024;

export function cleanHeaders(h: Record<string, unknown> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (typeof v !== 'string' || DROP.test(k) || !/^[A-Za-z0-9-]{1,64}$/.test(k) || v.length > 2000 || /[\r\n]/.test(v)) continue;
    out[k.toLowerCase()] = v;
  }
  return out;
}

export function sendRequest(method: string, rawUrl: string, headers: Record<string, string>, body: string): Promise<OutResult> {
  const url = validateTargetUrl(rawUrl);
  const lib = url.protocol === 'https:' ? https : http;
  const start = Date.now();
  const payload = ['GET', 'HEAD'].includes(method) ? '' : body;
  return new Promise((resolve, reject) => {
    const req = lib.request(url, {
      method, timeout: 8000, lookup: safeLookup as any,
      headers: { ...headers, 'content-length': Buffer.byteLength(payload), 'user-agent': 'HookLab/1.0' },
    }, (res) => {
      const chunks: Buffer[] = []; let size = 0; let truncated = false;
      res.on('data', (c: Buffer) => {
        if (size >= MAX_RESP) { truncated = true; return; }
        chunks.push(c.subarray(0, MAX_RESP - size)); size += c.length;
        if (size > MAX_RESP) truncated = true;
      });
      res.on('end', () => {
        const h: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) h[k] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
        resolve({ status: res.statusCode ?? 0, headers: h, body: Buffer.concat(chunks).toString('utf8'), truncated, ms: Date.now() - start });
      });
    });
    req.on('timeout', () => req.destroy(new Error('target timed out after 8s')));
    req.on('error', reject);
    req.end(payload);
  });
}
