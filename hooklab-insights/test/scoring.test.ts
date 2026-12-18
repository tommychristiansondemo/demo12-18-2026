import { execFileSync } from 'child_process';
import * as path from 'path';
const { scoreModels } = require('../web/score.js');
const catalog = require('../config/model-catalog.json');
const lat = Object.fromEntries(catalog.models.map((m: any) => [m.id, m.typicalLatencyMs]));
const py = (w: any, l: any) => JSON.parse(execFileSync('python3', ['-c', `import sys,json;sys.path.insert(0,'agent');from scoring import score_models;d=json.load(sys.stdin);print(json.dumps(score_models(d['m'],d['w'],d['l'])))`], { input: JSON.stringify({ m: catalog.models, w, l }), cwd: path.join(__dirname, '..') }).toString());

describe('Model Lab scoring', () => {
  it('has 8 models from >= 4 vendors', () => { expect(catalog.models).toHaveLength(8); expect(new Set(catalog.models.map((m: any) => m.vendor)).size).toBeGreaterThanOrEqual(4); });
  it.each([[{ quality: 50, cost: 25, latency: 25 }], [{ quality: 100, cost: 0, latency: 0 }], [{ quality: 0, cost: 100, latency: 0 }], [{ quality: 0, cost: 0, latency: 100 }], [{ quality: 34, cost: 33, latency: 33 }]])('JS and Python agree for %j', (w) => {
    expect(scoreModels(catalog.models, w, lat)).toEqual(py(w, lat));
  });
  it('quality-only favours Opus; cost-only favours gpt-oss; latency-only favours the fastest', () => {
    expect(scoreModels(catalog.models, { quality: 100, cost: 0, latency: 0 }, lat)[0].id).toBe('claude-opus-4-6');
    expect(scoreModels(catalog.models, { quality: 0, cost: 100, latency: 0 }, lat)[0].id).toBe('gpt-oss-120b');
    expect(scoreModels(catalog.models, { quality: 0, cost: 0, latency: 100 }, lat)[0].id).toBe('mistral-large-3');
  });
});
