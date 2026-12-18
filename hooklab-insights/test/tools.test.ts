process.env.LOG_SOURCES = '{"a":"/x"}';
import { mask, buildPattern } from '../lambda/lib/tools';
describe('mask', () => {
  it('masks the last IPv4 octet', () => expect(mask('from 203.0.113.77 ok')).toBe('from 203.0.113.x ok'));
  it('redacts JWTs, signing secrets and auth headers', () => {
    expect(mask('t eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk end')).toContain('[jwt-redacted]');
    expect(mask('whsec_0123456789abcdef0123')).toBe('whsec_[redacted]');
    expect(mask('authorization: Bearer abc.def')).not.toContain('abc.def');
  });
});
describe('buildPattern', () => {
  it('quotes each term and strips quotes/backslashes', () => expect(buildPattern('error "x" \\ timeout')).toBe('"error" "x" "timeout"'));
  it('returns undefined for empty', () => expect(buildPattern('  ')).toBeUndefined());
});
