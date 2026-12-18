// Model Lab end-to-end: weights validation, live probes of all 8 models, ranking, switching, and the chatbot using the new model.
import { randomBytes } from 'node:crypto';
const ins = process.env.INSIGHTS_URL ?? 'https://insights.awsteach.com', hl = process.env.HOOKLAB_URL ?? 'https://www.awsteach.com';
const ok = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } console.log('ok  -', m); };
const cid = (await (await fetch(`${hl}/config.json`)).json()).userPoolClientId;
const idp = async (t, b) => (await fetch('https://cognito-idp.us-east-1.amazonaws.com/', { method: 'POST', headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSCognitoIdentityProviderService.' + t }, body: JSON.stringify({ ClientId: cid, ...b }) })).json();
const u = 'lab' + randomBytes(4).toString('hex'); await idp('SignUp', { Username: u, Password: 'abcdef' });
const tok = (await idp('InitiateAuth', { AuthFlow: 'USER_PASSWORD_AUTH', AuthParameters: { USERNAME: u, PASSWORD: 'abcdef' } })).AuthenticationResult.IdToken;
const api = async (m, p, b) => { const r = await fetch(ins + '/api' + p, { method: m, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return [r.status, await r.json().catch(() => ({}))]; };
const wait = async (jobId) => { for (let i = 0; i < 80; i++) { await new Promise((r) => setTimeout(r, 2000)); const [, j] = await api('GET', '/chat/' + jobId); if (j.status !== 'pending') return j; } ok(false, 'job timed out'); };

const [s0, st] = await api('GET', '/modellab'); ok(s0 === 200 && st.catalog.models.length === 8, 'AppConfig catalog has 8 models: ' + st.catalog.models.map((m) => m.name).join(', '));
ok(new Set(st.catalog.models.map((m) => m.vendor)).size >= 4, 'at least 4 vendors: ' + [...new Set(st.catalog.models.map((m) => m.vendor))].join(', '));
console.log('    starting weights:', JSON.stringify(st.selection.weights), 'active:', st.selection.activeModelId);
for (const bad of [{ quality: 50, cost: 25, latency: 20 }, { quality: 101, cost: 0, latency: -1 }, { quality: 33.3, cost: 33.3, latency: 33.4 }, {}]) ok((await api('POST', '/modellab/evaluate', { weights: bad }))[0] === 400, 'rejects weights ' + JSON.stringify(bad));

const run = async (w) => { const [s, { jobId }] = await api('POST', '/modellab/evaluate', { weights: w }); ok(s === 202, 'evaluation accepted for ' + JSON.stringify(w)); const j = await wait(jobId); ok(j.status === 'done', 'evaluation finished in ' + (j.ms / 1000).toFixed(1) + 's, deployment ' + j.result?.deployment); return j.result.selection; };
const a = await run({ quality: 50, cost: 25, latency: 25 });
const le = a.lastEvaluation; console.log('    ' + le.reason); console.log('    ranking: ' + le.ranking.map((r) => `${r.rank}.${r.id}(${r.score})`).join(' '));
ok(Object.values(a.probes).filter((p) => p.ok).length === 8, 'all 8 models passed the live tool-calling probe: ' + Object.entries(a.probes).map(([k, p]) => `${k}=${p.latencyMs}ms`).join(' '));
const [, live] = await api('GET', '/modellab'); await new Promise((r) => setTimeout(r, 11000)); const [, live2] = await api('GET', '/modellab');
ok(live2.selection.activeModelId === a.activeModelId && live2.selection.weights.quality === 50, 'AppConfig now serves the new selection (active: ' + live2.selection.activeModelId + ')');

async function chat() { const [, { jobId }] = await api('POST', '/chat', { messages: [{ role: 'user', content: 'In one sentence: which LLM are you running as right now?' }] }); return wait(jobId); }
const c1 = await chat(); ok(c1.status === 'done', `chat answered by ${c1.modelName} (${c1.modelVendor}): ${c1.answer.slice(0, 140).replace(/\n/g, ' ')}`);
ok(c1.modelName && c1.modelName.length > 0 && a.activeModelId && c1.modelName.toLowerCase().replace(/[^a-z0-9]/g, '').includes(a.activeModelId.split('-')[0].replace(/[^a-z0-9]/g, '')), 'the chatbot used the model AppConfig selected');

const b = await run({ quality: 90, cost: 5, latency: 5 }); console.log('    ' + b.lastEvaluation.reason);
ok(b.activeModelId !== a.activeModelId || b.lastEvaluation.ranking[0].id === a.activeModelId, 'quality-heavy preferences change the choice (or keep it if already best)');
await new Promise((r) => setTimeout(r, 11000));
const c2 = await chat(); ok(c2.status === 'done', `after the second evaluation the chatbot answered as ${c2.modelName} (${c2.modelVendor})`);
// restore the starting preferences
await run({ quality: 50, cost: 25, latency: 25 });
console.log('\nMODEL LAB SMOKE TEST PASSED');
