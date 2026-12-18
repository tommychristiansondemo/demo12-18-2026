'use strict';
// Mirror of agent/scoring.py (the server decides; the browser uses this for the live slider preview).
(function (root) {
  const blended = (m) => (3 * m.priceIn + m.priceOut) / 4;
  const inv = (x, lo, hi) => (hi <= lo ? 100 : 100 * (Math.log(hi) - Math.log(x)) / (Math.log(hi) - Math.log(lo)));
  const r2 = (n) => Math.round(n * 100) / 100;
  function scoreModels(models, w, lat) {
    const quals = models.map((m) => m.quality), prices = models.map(blended), lats = models.map((m) => lat[m.id]);
    const out = models.map((m) => {
      const q = Math.max(...quals) <= Math.min(...quals) ? 100 : 100 * (m.quality - Math.min(...quals)) / (Math.max(...quals) - Math.min(...quals)), c = inv(blended(m), Math.min(...prices), Math.max(...prices)), l = inv(lat[m.id], Math.min(...lats), Math.max(...lats));
      return { id: m.id, quality: r2(q), cost: r2(c), latency: r2(l), score: r2((w.quality * q + w.cost * c + w.latency * l) / 100) };
    });
    out.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    out.forEach((r, i) => (r.rank = i + 1));
    return out;
  }
  root.scoreModels = scoreModels;
  if (typeof module !== 'undefined') module.exports = { scoreModels };
})(typeof window !== 'undefined' ? window : globalThis);
