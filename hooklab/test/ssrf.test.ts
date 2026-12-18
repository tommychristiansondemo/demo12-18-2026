import { isBlockedIp, validateTargetUrl } from '../lambda/lib/ssrf';
describe('ssrf', () => {
  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])('blocks %s', (ip) => expect(isBlockedIp(ip)).toBe(true));
  it.each(['8.8.8.8', '52.1.2.3', '2606:4700::1111'])('allows %s', (ip) => expect(isBlockedIp(ip)).toBe(false));
  it('accepts https urls', () => expect(validateTargetUrl('https://example.com/hook').hostname).toBe('example.com'));
  it.each(['ftp://x.com', 'http://localhost/x', 'http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest', 'https://u:p@example.com', 'nope', 42])('rejects %s', (u) => expect(() => validateTargetUrl(u)).toThrow());
});
