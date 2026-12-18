// End-to-end smoke test for HookLab Insights (uses a throwaway HookLab user; no stored credentials).
import { randomBytes } from 'node:crypto';
const ins = process.env.INSIGHTS_URL ?? 'https://insights.awsteach.com';
const hl = process.env.HOOKLAB_URL ?? 'https://www.awsteach.com';
const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } console.log('ok  -', m); };
const cid = (await (await fetch(`${hl}/config.json`)).json()).userPoolClientId;
const idp = async (t, b) => (await fetch('https://cognito-idp.us-east-1.amazonaws.com/', { method: 'POST', headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSCognitoIdentityProviderService.' + t }, body: JSON.stringify({ ClientId: cid, ...b }) })).json();

ok((await fetch(ins)).status === 200, 'insights front end loads');
ok((await fetch(ins.replace('https', 'http'), { redirect: 'manual' })).status === 301, 'HTTP redirects to HTTPS');
ok((await fetch(`${ins}/api/knowledge`)).status === 401, 'API rejects unauthenticated calls');
ok((await (await fetch(hl)).text()).includes('insights.awsteach.com'), 'HookLab main page links to Insights');

const u = 'smoke' + randomBytes(4).toString('hex'), p = 'pw' + randomBytes(3).toString('hex');
await idp('SignUp', { Username: u, Password: p });
const tok = (await idp('InitiateAuth', { AuthFlow: 'USER_PASSWORD_AUTH', AuthParameters: { USERNAME: u, PASSWORD: p } })).AuthenticationResult.IdToken;
const api = async (m, path, b) => { const r = await fetch(ins + '/api' + path, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return [r.status, await r.json().catch(() => ({}))]; };

const [ks, k] = await api('GET', '/knowledge'); ok(ks === 200 && k.markdown.includes('Live inventory'), 'projectknowledge.md served (with live inventory)');
const [ls, lg] = await api('GET', '/logs?source=hooklab-capture&minutes=1440&limit=5'); ok(ls === 200 && Array.isArray(lg.events), `AWS logs query works (${lg.matched} matches)`);
ok((await api('GET', '/logs?source=nope'))[0] === 400, 'unknown log source rejected');
ok((await api('POST', '/chat', { messages: [] }))[0] === 400, 'chat validates input');

async function ask(q) {
  const [s, { jobId }] = await api('POST', '/chat', { messages: [{ role: 'user', content: q }] }); ok(s === 202, 'chat accepted: ' + q);
  for (let i = 0; i < 80; i++) { await new Promise((r) => setTimeout(r, 2000)); const [, j] = await api('GET', '/chat/' + jobId); if (j.status !== 'pending') return j; }
  ok(false, 'chat timed out');
}
const a = await ask('How many distinct AWS resource types are in use across both stacks, and does HookLab itself use an LLM? Be brief.');
ok(a.status === 'done' && a.answer.length > 50, 'chatbot answered');
console.log('\n--- answer ---\n' + a.answer + '\n--- tools: ' + (a.steps ?? []).map((s) => s.tool).join(', ') + ' ---\n');
const b = await ask('Using the logs, what was the most recent request captured by HookLab? Just summarize what the log says.');
ok(b.status === 'done', 'chatbot answered a log question; tools: ' + (b.steps ?? []).map((s) => s.tool).join(', '));
console.log(b.answer.slice(0, 600) + '\n');
await new Promise((r) => setTimeout(r, 5000));
const [, llm] = await api('GET', `/llm?minutes=60&limit=5&filter=${u}`);
ok(llm.calls.length > 0 && llm.calls[0].prompt && 'reasoning' in llm.calls[0], 'prompt + reasoning appear in the LLM log');
console.log('\nSMOKE TEST PASSED');
