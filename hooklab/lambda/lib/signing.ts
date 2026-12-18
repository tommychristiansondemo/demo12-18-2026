import { createHmac, timingSafeEqual } from 'crypto';

export const SIG_HEADER = 'x-hooklab-signature';
export const TOLERANCE_SECONDS = 300;

/** Signature format (Stripe-like): `t=<unix seconds>,v1=<hex hmac-sha256 of "<t>.<body>">` */
export function sign(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

export type SigResult = 'valid' | 'invalid' | 'missing';

export function verify(secret: string, body: string, header: string | undefined, now = Date.now()): { result: SigResult; stale?: boolean } {
  if (!header) return { result: 'missing' };
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const i = p.indexOf('=');
      return i < 0 ? [p.trim(), ''] : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !/^[0-9a-f]{64}$/i.test(parts.v1 ?? '')) return { result: 'invalid' };
  const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest();
  const given = Buffer.from(parts.v1, 'hex');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { result: 'invalid' };
  return { result: 'valid', stale: Math.abs(now / 1000 - t) > TOLERANCE_SECONDS };
}
