import { EVENT_TYPES, buildEvent } from '../lambda/lib/simulator';
import { cleanHeaders } from '../lambda/lib/http';
describe('simulator', () => {
  it.each(EVENT_TYPES)('builds a synthetic %s event', (t) => {
    const e: any = buildEvent(t);
    expect(e.type).toBe(t); expect(e.synthetic).toBe(true); expect(e.livemode).toBe(false);
    expect(JSON.stringify(e)).not.toMatch(/\b\d{13,19}\b/); // no card-number-like digits
  });
});
describe('cleanHeaders', () => {
  it('drops hop-by-hop and infra headers and bad values', () => {
    const h = cleanHeaders({ Host: 'x', 'Content-Length': '1', 'x-amz-cf-id': 'a', 'X-Forwarded-For': '1', 'X-Custom': 'ok', Bad: 'a\r\nb', Authorization: 'Bearer t' });
    expect(h).toEqual({ 'x-custom': 'ok', authorization: 'Bearer t' });
  });
});
