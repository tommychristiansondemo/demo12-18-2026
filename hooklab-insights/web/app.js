'use strict';
const $ = (id) => document.getElementById(id);
function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) { if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e[k] = v; }
  for (const k of kids) if (k != null && k !== false) e.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return e;
}

// ---- token handoff from HookLab (URL fragment; never sent to any server) ----
let tok = sessionStorage.getItem('ins_tok');
const m = location.hash.match(/handoff=([^&]+)/);
if (m) { tok = decodeURIComponent(m[1]); sessionStorage.setItem('ins_tok', tok); history.replaceState(null, '', location.pathname); }
const claims = () => { try { return JSON.parse(atob(tok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); } catch { return null; } };
function gate(msg) { sessionStorage.removeItem('ins_tok'); $('app').hidden = true; $('gate').hidden = false; $('gate-msg').textContent = msg; }
async function api(method, path, body) {
  const r = await fetch('/api' + path, { method, headers: { authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (r.status === 401) { gate('Your session expired (sign-in tokens last 1 hour).'); throw new Error('session expired'); }
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || j.message || 'HTTP ' + r.status); return j;
}

// ---- minimal safe markdown -> DOM (never uses innerHTML) ----
function inline(text, parent) {
  const re = /(`[^`]+`|\*\*[^*]+\*\*)/g; let last = 0, x;
  while ((x = re.exec(text))) { parent.append(text.slice(last, x.index)); const t = x[0];
    parent.append(t[0] === '`' ? el('code', {}, t.slice(1, -1)) : el('b', {}, t.slice(2, -2))); last = x.index + t.length; }
  parent.append(text.slice(last));
}
function md(src) {
  const root = el('div'); const lines = src.split('\n'); let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.startsWith('```')) { const buf = []; i++; while (i < lines.length && !lines[i].startsWith('```')) buf.push(lines[i++]); i++; root.append(el('pre', {}, buf.join('\n'))); continue; }
    if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) {
      const rows = []; while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++]);
      const cells = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const t = el('table'); cells(rows[0]).length && t.append(el('tr', {}, ...cells(rows[0]).map((c) => { const h = el('th'); inline(c, h); return h; })));
      rows.slice(2).forEach((r) => t.append(el('tr', {}, ...cells(r).map((c) => { const d = el('td'); inline(c, d); return d; })))); root.append(t); continue; }
    const h = l.match(/^(#{1,4})\s+(.*)/); if (h) { const e = el('h' + h[1].length); inline(h[2], e); root.append(e); i++; continue; }
    if (/^\s*[-*]\s+/.test(l)) { const ul = el('ul'); while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) { const li = el('li'); inline(lines[i++].replace(/^\s*[-*]\s+/, ''), li); ul.append(li); } root.append(ul); continue; }
    if (!l.trim()) { i++; continue; }
    const p = el('p'); const buf = []; while (i < lines.length && lines[i].trim() && !/^(```|#{1,4}\s|\s*[-*]\s|\s*\|)/.test(lines[i])) buf.push(lines[i++]); inline(buf.join(' '), p); root.append(p);
  }
  return root;
}

// ---- tabs ----
document.querySelectorAll('nav button').forEach((b) => b.onclick = () => {
  document.querySelectorAll('nav button').forEach((x) => x.classList.toggle('on', x === b));
  document.querySelectorAll('.tab').forEach((t) => t.hidden = t.id !== 'tab-' + b.dataset.tab);
  if (b.dataset.tab === 'lab') loadLab(); if (b.dataset.tab === 'llm') loadLlm(); if (b.dataset.tab === 'kb') loadKb();
});

// ---- chat ----
const chatHistory = [];
function bubble(cls) { const d = el('div', { class: 'msg ' + cls }); $('chat').append(d); $('chat').scrollTop = 1e9; return d; }
$('chat-form').onsubmit = async (e) => {
  e.preventDefault(); const q = $('q').value.trim(); if (!q) return; $('q').value = ''; $('send').disabled = true;
  chatHistory.push({ role: 'user', content: q }); bubble('u').textContent = q;
  const out = bubble('a'); out.textContent = 'Thinking...';
  try {
    const { jobId } = await api('POST', '/chat', { messages: chatHistory.slice(-10) });
    for (let n = 0; n < 100; n++) {
      await new Promise((r) => setTimeout(r, 1500)); const j = await api('GET', '/chat/' + jobId);
      if (j.status === 'pending') { out.textContent = 'Thinking... ' + (n * 1.5).toFixed(0) + 's'; continue; }
      if (j.status === 'error') throw new Error(j.error);
      out.replaceChildren(md(j.answer)); if (j.modelName) out.append(el('div', { class: 'badge' }, `answered by ${j.modelName} (${j.modelVendor}) in ${(j.ms / 1000).toFixed(1)}s`)); chatHistory.push({ role: 'assistant', content: j.answer });
      if (j.steps?.length) out.append(el('details', {}, el('summary', {}, `Tools used (${j.steps.length})`), ...j.steps.map((s) => el('div', { class: 'ev' }, el('b', {}, s.tool), ' ' + JSON.stringify(s.input) + ' -> ' + (s.ok ? 'ok' : 'error')))));
      if (j.reasoning) out.append(el('details', {}, el('summary', {}, 'Model reasoning (also in the LLM log tab)'), el('pre', {}, j.reasoning)));
      break;
    }
  } catch (err) { out.textContent = 'Error: ' + err.message; out.classList.add('err'); chatHistory.pop(); }
  $('send').disabled = false; $('chat').scrollTop = 1e9;
};

// ---- Model Lab ----
const KEYS = ['quality', 'cost', 'latency'];
let lab = null, labInit = false; // lab = { catalog, selection }
const W = () => Object.fromEntries(KEYS.map((k) => [k, +$('w-' + k).value]));
function setW(w) { KEYS.forEach((k) => { $('w-' + k).value = w[k]; $('o-' + k).textContent = w[k]; }); $('lab-total').textContent = 'Total: ' + KEYS.reduce((a, k) => a + w[k], 0) + '%'; renderLab(); }
// Moving one slider rescales the other two proportionally so the total is always exactly 100.
KEYS.forEach((k) => $('w-' + k).addEventListener('input', () => {
  const prev = Object.fromEntries(KEYS.map((x) => [x, +$('o-' + x).textContent])), v = +$('w-' + k).value, others = KEYS.filter((x) => x !== k), rest = 100 - v;
  const so = others.reduce((a, x) => a + prev[x], 0), w = { [k]: v };
  others.forEach((x) => (w[x] = so === 0 ? Math.floor(rest / 2) : Math.round((prev[x] * rest) / so)));
  w[others[0]] += rest - others.reduce((a, x) => a + w[x], 0); // absorb rounding
  if (w[others[0]] < 0) { w[others[1]] += w[others[0]]; w[others[0]] = 0; }
  setW(w);
}));
$('lab-reset').onclick = () => setW({ quality: 50, cost: 25, latency: 25 });
const latencies = () => Object.fromEntries(lab.catalog.models.map((m) => { const p = lab.selection.probes?.[m.id]; return [m.id, p && p.ok && p.latencyMs ? p.latencyMs : m.typicalLatencyMs]; }));
function renderLab() {
  if (!lab) return; const { catalog, selection } = lab, lat = latencies(), by = Object.fromEntries(catalog.models.map((m) => [m.id, m]));
  const applied = scoreModels(catalog.models, selection.weights, lat), preview = scoreModels(catalog.models, W(), lat), pv = Object.fromEntries(preview.map((r) => [r.id, r]));
  const act = by[selection.activeModelId]; $('lab-active').textContent = act ? `${act.name} (${act.vendor})` : selection.activeModelId;
  const w = selection.weights, le = selection.lastEvaluation;
  $('lab-applied').textContent = `Applied preferences: quality ${w.quality}% / cost ${w.cost}% / latency ${w.latency}%.` + (le ? ` Last evaluated ${new Date(le.at).toLocaleString()} by ${le.by}: ${le.reason}` : ' No evaluation yet (starting configuration).');
  const t = $('lab-table'); t.replaceChildren(el('tr', {}, ...['#', 'Model', 'Quality', 'Cost $/1M (in/out)', 'Latency', 'Applied score', 'Preview #', 'Preview score'].map((h) => el('th', {}, h))));
  for (const r of applied) { const m = by[r.id], p = selection.probes?.[r.id], dead = p && !p.ok, pr = pv[r.id], d = pr.rank - r.rank;
    t.append(el('tr', {}, el('td', {}, r.rank),
      el('td', {}, el('span', { class: dead ? 'dead' : '' }, m.name), r.id === selection.activeModelId ? el('span', { class: 'live' }, 'LIVE') : '', el('div', { class: 'muted' }, m.vendor), el('div', { class: 'sm' }, m.strengths), dead ? el('div', { class: 'err sm' }, 'probe failed: ' + (p.error || '')) : ''),
      el('td', {}, `${r.quality}`), el('td', {}, `${m.priceIn} / ${m.priceOut}`), el('td', {}, `${lat[r.id]} ms` + (p && p.ok ? ' (measured)' : ' (typical)')),
      el('td', {}, el('span', { class: 'bar', style: `width:${Math.round(r.score)}px` }), r.score.toFixed(1)),
      el('td', {}, pr.rank, d !== 0 ? el('span', { class: d < 0 ? 'up' : 'down' }, d < 0 ? ` \u25B2${-d}` : ` \u25BC${d}`) : ''), el('td', {}, pr.score.toFixed(1)))); }
  $('lab-history').replaceChildren(...(selection.history || []).map((h) => el('div', { class: 'ev' }, el('b', {}, new Date(h.at).toLocaleString()), `  ${h.by}: ${h.weights.quality}/${h.weights.cost}/${h.weights.latency} -> ${h.switched ? 'switched ' + h.previous + ' \u2192 ' + h.active : 'kept ' + h.active}`)));
  if (!(selection.history || []).length) $('lab-history').append(el('p', { class: 'muted' }, 'None yet.'));
}
async function loadLab(first) { try { lab = await api('GET', '/modellab'); if (!labInit) { labInit = true; setW(lab.selection.weights); } else renderLab(); } catch (err) { $('lab-status').textContent = 'Error: ' + err.message; } }
$('lab-go').onclick = async () => {
  const w = W(); $('lab-go').disabled = true; const st = $('lab-status'); st.className = 'muted'; st.textContent = 'Starting evaluation...';
  try {
    const { jobId } = await api('POST', '/modellab/evaluate', { weights: w }); const t0 = Date.now();
    for (let n = 0; n < 80; n++) {
      await new Promise((r) => setTimeout(r, 1500)); const j = await api('GET', '/chat/' + jobId);
      if (j.status === 'pending') { st.textContent = `Probing all 8 models and ranking them... ${Math.round((Date.now() - t0) / 1000)}s`; continue; }
      if (j.status === 'error') throw new Error(j.error);
      lab = { ...lab, selection: j.result.selection }; const le = j.result.selection.lastEvaluation;
      st.textContent = (le.switched ? 'MODEL SWITCHED. ' : 'No switch. ') + le.reason + (j.result.deployment === 'COMPLETE' ? ' The AppConfig deployment is complete: the chatbot now uses the live model.' : ' (AppConfig deployment state: ' + j.result.deployment + ')'); renderLab(); break;
    }
  } catch (err) { st.className = 'err'; st.textContent = 'Error: ' + err.message; }
  $('lab-go').disabled = false;
};

// ---- LLM log ----
async function loadLlm() {
  const out = $('llm-out'); out.textContent = 'Loading...';
  try {
    const { calls } = await api('GET', `/llm?minutes=${$('llm-min').value}&limit=15&filter=${encodeURIComponent($('llm-filter').value)}`);
    out.replaceChildren(); if (!calls.length) out.append(el('p', { class: 'muted' }, 'No LLM calls logged in this window yet. Ask the chatbot something!'));
    for (const c of calls) out.append(el('details', {}, el('summary', {}, `${c.ts}  user=${c.user}  iter ${c.iteration}  ${c.latencyMs} ms  in/out tokens ${c.usage?.inputTokens}/${c.usage?.outputTokens}  stop=${c.stopReason}`),
      el('h4', {}, 'Prompt'), el('pre', {}, c.prompt), c.reasoning ? el('h4', {}, 'Model reasoning') : '', c.reasoning ? el('pre', {}, c.reasoning) : '',
      c.toolCalls?.length ? el('h4', {}, 'Tool calls') : '', c.toolCalls?.length ? el('pre', {}, JSON.stringify(c.toolCalls, null, 2)) : '',
      c.response ? el('h4', {}, 'Response') : '', c.response ? el('pre', {}, c.response) : '',
      el('p', { class: 'muted' }, `model ${c.model}, thinking budget ${c.thinkingBudget}, system prompt ${c.systemPromptChars} chars (sha ${c.systemPromptSha}), knowledge modified ${c.knowledgeModified}`)));
  } catch (err) { out.textContent = 'Error: ' + err.message; }
}
$('llm-go').onclick = loadLlm;

// ---- AWS logs ----
$('log-go').onclick = async () => {
  const out = $('log-out'); out.textContent = 'Loading...';
  try { const r = await api('GET', `/logs?source=${$('log-src').value}&minutes=${$('log-min').value}&filter=${encodeURIComponent($('log-filter').value)}&limit=50`);
    $('log-meta').textContent = `${r.logGroup}: ${r.matched} matching events, showing newest ${r.returned}. IP addresses are masked.`;
    out.replaceChildren(...r.events.map((e) => el('div', { class: 'ev' }, el('b', {}, e.time), '  ' + e.message)));
    if (!r.events.length) out.append(el('p', { class: 'muted' }, 'No events in this window. Widen the window, clear the filter, pick another source, or generate traffic first (e.g. create an endpoint in HookLab and curl its capture URL).'));
  } catch (err) { out.textContent = 'Error: ' + err.message; }
};
async function loadKb() { try { const k = await api('GET', '/knowledge'); $('kb-out').textContent = k.markdown; $('kb-meta').textContent = 'Last updated ' + k.modified; } catch (err) { $('kb-out').textContent = err.message; } }

// ---- boot ----
(async () => {
  const c = tok && claims();
  if (!c) return gate(tok ? 'That sign-in token was not valid.' : 'You are not signed in.');
  if (c.exp * 1000 < Date.now()) return gate('Your session expired (sign-in tokens last 1 hour).');
  $('app').hidden = false; $('who').textContent = 'signed in as ' + c['cognito:username'];
  loadLab(true); try { const { sources } = await api('GET', '/sources'); $('log-src').replaceChildren(...sources.map((s) => el('option', {}, s))); } catch {}
})();
