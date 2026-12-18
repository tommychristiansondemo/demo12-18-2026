'use strict';
const $ = (id) => document.getElementById(id);
const store = window.localStorage;
let cfg, mode = 'login', tokens = JSON.parse(store.getItem('hl_tokens') || 'null'), current = null, lastId = null, poller = null;

// Build DOM safely: all dynamic text goes through textContent (no innerHTML with user data).
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e[k] = v; }
  for (const k of kids) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
}
const idp = async (target, body) => {
  const r = await fetch(`https://cognito-idp.${cfg.region}.amazonaws.com/`, { method: 'POST', headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSCognitoIdentityProviderService.' + target }, body: JSON.stringify({ ClientId: cfg.userPoolClientId, ...body }) });
  const j = await r.json(); if (!r.ok) throw new Error(j.message || j.__type || 'request failed'); return j;
};
const saveTokens = (a, keepRefresh) => { tokens = { id: a.IdToken, refresh: a.RefreshToken || keepRefresh, exp: Date.now() + (a.ExpiresIn - 60) * 1000 }; store.setItem('hl_tokens', JSON.stringify(tokens)); };
async function token() {
  if (!tokens) throw new Error('not signed in');
  if (Date.now() > tokens.exp) { const r = await idp('InitiateAuth', { AuthFlow: 'REFRESH_TOKEN_AUTH', AuthParameters: { REFRESH_TOKEN: tokens.refresh } }); saveTokens(r.AuthenticationResult, tokens.refresh); }
  return tokens.id;
}
const claims = () => JSON.parse(atob(tokens.id.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
async function api(method, path, body) {
  const r = await fetch('/api' + path, { method, headers: { authorization: 'Bearer ' + await token(), 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || j.message || `HTTP ${r.status}`); return j;
}

// ---- auth ----
$('toggle').onclick = (e) => { e.preventDefault(); mode = mode === 'login' ? 'register' : 'login'; const reg = mode === 'register';
  $('auth-title').textContent = reg ? 'Register' : 'Sign in'; $('auth-submit').textContent = reg ? 'Register & sign in' : 'Sign in';
  $('toggle').textContent = reg ? 'Have an account? Sign in' : 'Need an account? Register'; $('p').autocomplete = reg ? 'new-password' : 'current-password'; };
$('auth-form').onsubmit = async (e) => { e.preventDefault(); $('auth-err').textContent = '';
  const Username = $('u').value.trim(), Password = $('p').value;
  try {
    if (mode === 'register') await idp('SignUp', { Username, Password });
    const r = await idp('InitiateAuth', { AuthFlow: 'USER_PASSWORD_AUTH', AuthParameters: { USERNAME: Username, PASSWORD: Password } });
    saveTokens(r.AuthenticationResult); start();
  } catch (err) { $('auth-err').textContent = err.message; } };
$('logout').onclick = () => { store.removeItem('hl_tokens'); tokens = null; clearInterval(poller); location.reload(); };

// ---- endpoints ----
async function loadEndpoints() {
  const { endpoints } = await api('GET', '/endpoints'); const ul = $('ep-list'); ul.replaceChildren();
  endpoints.sort((a, b) => a.createdAt < b.createdAt ? 1 : -1).forEach((ep) => ul.append(el('li', { class: current && current.id === ep.id ? 'sel' : '', onclick: () => select(ep.id) }, ep.name)));
}
$('new-ep').onsubmit = async (e) => { e.preventDefault(); $('ep-err').textContent = '';
  try { const ep = await api('POST', '/endpoints', { name: $('ep-name').value }); $('ep-name').value = ''; await loadEndpoints(); select(ep.id); } catch (err) { $('ep-err').textContent = err.message; } };
async function select(id) {
  current = await api('GET', '/endpoints/' + id); lastId = null; $('events').replaceChildren(); $('detail').hidden = false;
  const url = `${location.origin}/h/${current.id}`;
  $('ep-title').textContent = current.name; $('ep-url').textContent = url; $('ep-secret').textContent = current.secret;
  $('ep-curl').textContent = `curl -X POST ${url} -H 'content-type: application/json' -d '{"hello":"world"}'`;
  $('sim-url').placeholder = 'Target URL (blank = this endpoint: ' + url + ')';
  await loadEndpoints(); poll();
}
$('copy-url').onclick = () => navigator.clipboard.writeText($('ep-url').textContent);
$('copy-secret').onclick = () => navigator.clipboard.writeText(current.secret);
$('ep-del').onclick = async () => { if (!confirm('Delete this endpoint and its captured events?')) return;
  await api('DELETE', '/endpoints/' + current.id); current = null; $('detail').hidden = true; loadEndpoints(); };

// ---- events (polling) ----
async function poll() {
  if (!current || document.hidden) return; const id = current.id;
  try {
    const { events } = await api('GET', `/endpoints/${id}/events` + (lastId ? `?after=${encodeURIComponent(lastId)}` : ''));
    if (!current || current.id !== id) return;
    const ordered = events.slice().sort((a, b) => a.eventId < b.eventId ? -1 : 1);   // oldest first, prepend each
    for (const ev of ordered) { $('events').prepend(renderEvent(ev)); lastId = ev.eventId; }
    $('live').textContent = 'live \u25CF updated ' + new Date().toLocaleTimeString();
  } catch (err) { $('live').textContent = 'error: ' + err.message; }
}
function kv(obj) { const t = el('table'); for (const [k, v] of Object.entries(obj)) t.append(el('tr', {}, el('td', {}, k), el('td', {}, v))); return t; }
function renderEvent(ev) {
  const sig = el('span', { class: 'badge ' + ev.signature }, ev.signature === 'missing' ? 'no signature' : 'signature ' + ev.signature);
  const d = el('details', { class: 'ev' }, el('summary', {}, `${new Date(ev.ts).toLocaleTimeString()}  ${ev.method} `, el('code', {}, ev.path.replace(/^\/h\/[0-9a-f]+/, '') || '/'), `  ${ev.size} B  ${ev.sourceIp}`, sig, ev.signatureStale ? el('span', { class: 'badge stale' }, 'stale timestamp') : ''));
  let body = ev.bodyEncoding === 'base64' ? '(binary, base64) ' + ev.body : ev.body;
  try { if (ev.bodyEncoding === 'utf8') body = JSON.stringify(JSON.parse(ev.body), null, 2); } catch {}
  const replay = el('div', {}, el('h4', {}, 'Replay'));
  const url = el('input', { placeholder: 'https://target.example/webhook', style: 'width:100%' });
  const edit = el('textarea', { rows: 6 }); edit.value = ev.bodyEncoding === 'utf8' ? ev.body : '';
  const resign = el('input', { type: 'checkbox' }); const out = el('pre', { hidden: true });
  const go = el('button', { onclick: async () => { out.hidden = false; out.textContent = 'sending...';
    try { const r = await api('POST', `/endpoints/${current.id}/events/${ev.eventId}/replay`, { url: url.value, body: edit.value, resign: resign.checked });
      out.textContent = `HTTP ${r.response.status} (${r.response.ms} ms)\n` + JSON.stringify(r.response.headers, null, 2) + '\n\n' + r.response.body;
    } catch (err) { out.textContent = 'Error: ' + err.message; } } }, 'Replay');
  replay.append(url, el('p', { class: 'muted' }, 'Optionally edit the body below:'), edit, el('label', {}, resign, ' re-sign edited body with this endpoint\'s secret'), go, out);
  d.append(el('div', { class: 'body' }, el('h4', {}, 'Headers'), kv(ev.headers), el('h4', {}, 'Body'), el('pre', {}, body || '(empty)'), ev.query ? el('p', {}, 'Query: ', el('code', {}, ev.query)) : '', replay));
  return d;
}

// ---- simulator ----
$('sim-go').onclick = async () => { const out = $('sim-out'); out.hidden = false; out.textContent = 'sending...';
  try { const r = await api('POST', `/endpoints/${current.id}/simulate`, { type: $('sim-type').value, url: $('sim-url').value.trim() || $('ep-url').textContent });
    out.textContent = 'Sent:\n' + JSON.stringify(r.sent, null, 2) + `\n\nResponse: HTTP ${r.response.status} (${r.response.ms} ms)\n` + r.response.body; setTimeout(poll, 500);
  } catch (err) { out.textContent = 'Error: ' + err.message; } };

// ---- link to the Insights app: hands the (1h) id token over in the URL fragment, which is never sent to a server ----
$('insights').onclick = async (e) => { if (!tokens) return; e.preventDefault();
  try { location.href = 'https://insights.awsteach.com/#handoff=' + encodeURIComponent(await token()); } catch { location.href = 'https://insights.awsteach.com/'; } };

// ---- boot ----
function start() { $('auth').hidden = true; $('app').hidden = false; $('logout').hidden = false; $('who').textContent = claims()['cognito:username'];
  loadEndpoints().catch((e) => { $('ep-err').textContent = e.message; }); clearInterval(poller); poller = setInterval(poll, 2500); }
(async () => { cfg = await (await fetch('/config.json')).json(); if (tokens) { try { await token(); start(); } catch { store.removeItem('hl_tokens'); tokens = null; } } })();
