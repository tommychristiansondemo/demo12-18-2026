"""Model Lab scoring (mirrored in web/score.js; test/scoring.test.ts checks both agree)."""
import math

W_KEYS = ("quality", "cost", "latency")


def blended_price(m):
    return (3 * m["priceIn"] + m["priceOut"]) / 4


def _inv_log(x, lo, hi):
    """100 at the minimum, 0 at the maximum, log scale (lower raw value is better)."""
    if hi <= lo:
        return 100.0
    return 100.0 * (math.log(hi) - math.log(x)) / (math.log(hi) - math.log(lo))


def score_models(models, weights, latencies):
    """models: catalog list; weights: {quality,cost,latency} ints summing to 100; latencies: {id: ms}.
    Returns list of dicts sorted best-first with component scores 0-100 and the weighted composite."""
    quals = [float(m["quality"]) for m in models]
    prices = [blended_price(m) for m in models]
    lats = [latencies[m["id"]] for m in models]
    out = []
    for m in models:
        q = 100.0 if max(quals) <= min(quals) else 100.0 * (float(m["quality"]) - min(quals)) / (max(quals) - min(quals))
        c = _inv_log(blended_price(m), min(prices), max(prices))
        l = _inv_log(latencies[m["id"]], min(lats), max(lats))
        score = (weights["quality"] * q + weights["cost"] * c + weights["latency"] * l) / 100.0
        out.append({"id": m["id"], "quality": round(q, 2), "cost": round(c, 2), "latency": round(l, 2), "score": round(score, 2)})
    out.sort(key=lambda r: (-r["score"], r["id"]))
    for i, r in enumerate(out, 1):
        r["rank"] = i
    return out
