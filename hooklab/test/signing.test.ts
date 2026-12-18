import { sign, verify } from '../lambda/lib/signing';
describe('signing', () => {
  const secret = 'whsec_test';
  it('accepts a correct signature', () => expect(verify(secret, '{"a":1}', sign(secret, '{"a":1}')).result).toBe('valid'));
  it('rejects tampered body', () => expect(verify(secret, '{"a":2}', sign(secret, '{"a":1}')).result).toBe('invalid'));
  it('rejects wrong secret', () => expect(verify('other', 'x', sign(secret, 'x')).result).toBe('invalid'));
  it('reports missing header', () => expect(verify(secret, 'x', undefined).result).toBe('missing'));
  it('rejects malformed header', () => { expect(verify(secret, 'x', 'garbage').result).toBe('invalid'); expect(verify(secret, 'x', 't=1,v1=zz').result).toBe('invalid'); });
  it('flags stale timestamps', () => { const v = verify(secret, 'x', sign(secret, 'x', 1000), Date.now()); expect(v).toEqual({ result: 'valid', stale: true }); });
});
