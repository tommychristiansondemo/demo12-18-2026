import { lookup } from 'dns';
import { isIP } from 'net';

/** True for loopback, private, link-local, CGNAT, multicast, reserved and metadata ranges. */
export function isBlockedIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (v === 6) {
    const l = ip.toLowerCase();
    if (l === '::' || l === '::1') return true;
    if (l.startsWith('::ffff:')) return isBlockedIp(l.slice(7));
    return /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || l.startsWith('ff');
  }
  return true;
}

/** Syntactic URL check (http/https only, no credentials, no literal blocked IPs). */
export function validateTargetUrl(raw: unknown): URL {
  if (typeof raw !== 'string' || raw.length > 2048) throw new Error('url must be a string up to 2048 chars');
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('url is not valid'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('url must be http or https');
  if (u.username || u.password) throw new Error('url must not contain credentials');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && isBlockedIp(host)) throw new Error('target address is not allowed');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal')) throw new Error('target host is not allowed');
  return u;
}

/** DNS lookup that refuses blocked addresses at connect time (defeats DNS rebinding). */
export const safeLookup: typeof lookup = ((hostname: string, options: any, cb: any) => {
  const callback = typeof options === 'function' ? options : cb;
  const opts = typeof options === 'function' ? {} : options;
  lookup(hostname, { ...opts, all: true }, (err, addrs: any) => {
    if (err) return callback(err);
    const list = addrs as { address: string; family: number }[];
    if (!list.length || list.some((a) => isBlockedIp(a.address))) return callback(new Error('target address is not allowed'));
    if (opts.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}) as any;
