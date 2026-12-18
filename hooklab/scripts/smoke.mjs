// End-to-end smoke test against a deployed HookLab.
// Usage: BASE_URL=https://www.awsteach.com CLIENT_ID=<userPoolClientId> node scripts/smoke.mjs
import { createHmac, randomBytes } from 'node:crypto';
const base = process.env.BASE_URL ?? 'https://www.awsteach.com';
const clientId = process.env.CLIENT_ID ?? (await (await fetch(`${base}/config.json`)).json()).userPoolClientId;
const region = 'us-east-1';
const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } console.log('ok  -', m); };
const idp = async (t, b) => { const r = await fetch(`https://cognito-idp.${region}.amazonaws.com/`, { method: 'POST', headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSCognitoIdentityProviderService.' + t }, body: JSON.stringify({ ClientId: clientId, ...b }) }); return [r.status, await r.json()]; };

const http = await fetch(base.replace('https', 'http'), { redirect: 'manual' });
ok(http.status >= 300 && http.status < 400 && http.headers.get('location')?.startsWith('https://'), 'HTTP redirects to HTTPS');
ok((await fetch(base)).status === 200, 'front end loads');
ok((await fetch(`${base}/api/endpoints`)).status === 401, 'API rejects unauthenticated calls');

const user = 'smoke' + randomBytes(4).toString('hex'), pw = 'pw' + randomBytes(3).toString('hex');
ok((await idp('SignUp', { Username: user, Password: pw }))[0] === 200, 'register (auto-confirmed, no email)');
const [, auth] = await idp('InitiateAuth', { AuthFlow: 'USER_PASSWORD_AUTH', AuthParameters: { USERNAME: user, PASSWORD: pw } });
const tok = auth.AuthenticationResult.IdToken; ok(!!tok, 'sign in');
const api = async (m, p, b) => { const r = await fetch(base + '/api' + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return [r.status, await r.json().catch(() => ({}))]; };

const [cs, ep] = await api('POST', '/endpoints', { name: 'smoke test' }); ok(cs === 201 && ep.secret, 'create endpoint');
const url = `${base}/h/${ep.id}`;
const body = JSON.stringify({ hello: 'world' }); const t = Math.floor(Date.now() / 1000);
const sig = `t=${t},v1=${createHmac('sha256', ep.secret).update(`${t}.${body}`).digest('hex')}`;
ok((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hooklab-signature': sig }, body })).status === 200, 'curl a signed request to the capture URL');
ok((await fetch(url, { method: 'POST', body: 'unsigned' })).status === 200, 'unsigned request accepted');
ok((await fetch(`${base}/h/${'0'.repeat(24)}`, { method: 'POST', body: 'x' })).status === 404, 'unknown endpoint -> 404');
ok((await fetch(url, { method: 'POST', body: 'x'.repeat(250 * 1024) })).status === 413, 'oversize body -> 413');

const [, list] = await api('GET', `/endpoints/${ep.id}/events`);
const sigs = list.events.map((e) => e.signature).sort();
ok(list.events.length === 2 && sigs[0] === 'missing' && sigs[1] === 'valid', 'both requests captured; signature valid / missing detected');

const [ss, sim] = await api('POST', `/endpoints/${ep.id}/simulate`, { type: 'payment.completed', url });
ok(ss === 200 && sim.response.status === 200, 'simulator sends event');
const [, list2] = await api('GET', `/endpoints/${ep.id}/events`);
ok(list2.events.some((e) => e.headers['x-hooklab-event'] === 'payment.completed' && e.signature === 'valid'), 'simulated event arrives with a valid signature');

const first = list.events.find((e) => e.signature === 'valid');
const [rs, rp] = await api('POST', `/endpoints/${ep.id}/events/${first.eventId}/replay`, { url, resign: true });
ok(rs === 200 && rp.response.status === 200, 'replay works');
ok([400, 403].includes((await api('POST', `/endpoints/${ep.id}/simulate`, { type: 'payment.completed', url: 'http://169.254.169.254/' }))[0]), 'SSRF metadata target blocked (WAF or Lambda)');
ok([400, 403].includes((await api('POST', `/endpoints/${ep.id}/simulate`, { type: 'payment.completed', url: 'http://localhost:9001/' }))[0]), 'SSRF localhost target blocked');
ok((await api('GET', '/endpoints/' + '0'.repeat(24)))[0] === 404, 'foreign/unknown endpoint -> 404');

ok((await api('DELETE', `/endpoints/${ep.id}`))[0] === 200, 'cleanup endpoint');
console.log('\nSMOKE TEST PASSED');
