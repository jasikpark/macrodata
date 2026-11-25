/**
 * Contract tests for mmrSelect — the MMR pool-selection stage. Pure function,
 * no index/models needed; synthetic candidates only.
 */
import fc from "fast-check";
import { describe, expect, test } from "bun:test";
import { finalizeHits, mmrSelect, type PoolCandidate } from "../src/recall/fts.ts";

function cand(content: string, w: number): PoolCandidate {
  return {
    item: { content, source: "test", type: "journal", score: 0 },
    rrf: w,
    rec: 1,
    w,
  };
}

/** Slates arrive sorted by w descending, as pipelineSearch guarantees. */
function slate(...cands: PoolCandidate[]): PoolCandidate[] {
  return [...cands].sort((a, b) => b.w - a.w);
}

describe("mmrSelect", () => {
  test("lambda >= 1 degenerates to plain top-k", () => {
    const s = slate(
      cand("alpha beta gamma", 0.03),
      cand("alpha beta gamma delta", 0.02),
      cand("epsilon zeta eta", 0.01),
    );
    const picked = mmrSelect(s, 2, 1);
    expect(picked.map((c) => c.w)).toEqual([0.03, 0.02]);
  });

  test("slate smaller than k returns everything", () => {
    const s = slate(cand("alpha beta", 0.02), cand("gamma delta", 0.01));
    expect(mmrSelect(s, 20, 0.55)).toHaveLength(2);
  });

  test("near-duplicate loses its slot to a distinct lower-scored candidate", () => {
    // dup restates the top pick almost verbatim (adjacent-journal-days shape);
    // fresh covers different ground at a lower score. MMR must pick fresh.
    // junk exists so fresh is not the slate min — min-max normalization pins
    // the min to relevance 0, where no candidate can win on relevance at all.
    const top = cand("webclient punycode decoder tooltip ariakit hostname", 0.030);
    const dup = cand("webclient punycode decoder tooltip ariakit hostname component", 0.028);
    const fresh = cand("dnclient reconnect poll adaptive backoff rpc deadline", 0.012);
    const junk = cand("webclient punycode tooltip", 0.005);
    const picked = mmrSelect(slate(top, dup, fresh, junk), 2, 0.55);
    expect(picked[0].item.content).toBe(top.item.content);
    expect(picked[1].item.content).toBe(fresh.item.content);
  });

  test("with vectors, similarity is semantic — a paraphrase with zero token overlap is demoted", () => {
    // para shares NO tokens with top (Jaccard would score it 0 = maximally
    // novel) but its vector is identical: the same fact reworded. The cosine
    // path must demote it in favor of fresh, which is genuinely elsewhere.
    const top = { ...cand("webclient host rename fails on save", 0.03), vector: [1, 0, 0] };
    const para = { ...cand("renaming a machine breaks when you submit", 0.028), vector: [1, 0, 0] };
    const fresh = { ...cand("dnclient reconnect poll adaptive backoff", 0.02), vector: [0, 1, 0] };
    const junk = { ...cand("webclient host save", 0.005), vector: [0.9, 0.44, 0] };
    const picked = mmrSelect(slate(top, para, fresh, junk), 2, 0.55);
    expect(picked[0].item.content).toBe(top.item.content);
    expect(picked[1].item.content).toBe(fresh.item.content);
  });

  test("first pick is always the highest-w candidate", () => {
    const s = slate(
      cand("alpha beta gamma", 0.03),
      cand("delta epsilon zeta", 0.02),
      cand("eta theta iota", 0.01),
    );
    expect(mmrSelect(s, 2, 0.55)[0].w).toBe(0.03);
  });

  test("uniform-w slate survives normalization (no NaN) and returns k items", () => {
    const s = slate(
      cand("alpha beta", 0.02),
      cand("gamma delta", 0.02),
      cand("epsilon zeta", 0.02),
    );
    const picked = mmrSelect(s, 2, 0.55);
    expect(picked).toHaveLength(2);
    // A zero range makes relevance degenerate; a NaN there would poison the
    // greedy score and surface as a non-finite stamped penalty.
    for (const c of picked) expect(Number.isFinite(c.mmr!.maxSim)).toBe(true);
  });

  test("empty slate and k=0 both return empty", () => {
    expect(mmrSelect([], 5, 0.55)).toEqual([]);
    expect(mmrSelect(slate(cand("alpha beta", 0.02), cand("gamma delta", 0.01)), 0, 0.55)).toEqual([]);
  });

  test("unsorted input: first pick is still the highest-w candidate", () => {
    const unsorted = [
      cand("eta theta iota", 0.01),
      cand("alpha beta gamma", 0.03),
      cand("delta epsilon zeta", 0.02),
    ];
    expect(mmrSelect(unsorted, 2, 0.55)[0].w).toBe(0.03);
    expect(mmrSelect(unsorted, 2, 1)[0].w).toBe(0.03);
  });

  test("negative or NaN lambda clamps to pure diversity, never inverts", () => {
    // Inverted scoring (negative lambda taken literally) would PREFER the
    // near-duplicate over the novel candidate; the clamp must prevent that.
    const top = cand("webclient punycode decoder tooltip ariakit hostname", 0.03);
    const dup = cand("webclient punycode decoder tooltip ariakit hostname component", 0.028);
    const fresh = cand("dnclient reconnect poll adaptive backoff rpc deadline", 0.012);
    for (const lambda of [-1, Number.NaN]) {
      const picked = mmrSelect(slate(top, dup, fresh), 2, lambda);
      expect(picked[0].item.content).toBe(top.item.content);
      expect(picked[1].item.content).toBe(fresh.item.content);
    }
  });

  test("greedy picks are stamped with pick order and maxSim; bypass path stamps nothing", () => {
    const top = { ...cand("webclient host rename fails on save", 0.03), vector: [1, 0, 0] };
    const dup = { ...cand("webclient host rename fails on submit", 0.028), vector: [1, 0, 0] };
    const fresh = { ...cand("dnclient reconnect poll backoff", 0.02), vector: [0, 1, 0] };
    const junk = { ...cand("webclient host save", 0.005), vector: [0.9, 0.44, 0] };
    const picked = mmrSelect(slate(top, dup, fresh, junk), 2, 0.55);
    expect(picked[0].mmr).toEqual({ pick: 1, maxSim: 0 });
    expect(picked[1].mmr?.pick).toBe(2);
    // fresh's vector is orthogonal to top's — its recorded penalty is ~0.
    expect(picked[1].mmr?.maxSim).toBeCloseTo(0, 5);
    // Selection must not mutate the caller's candidates (sim keys a map by identity).
    expect(top.mmr).toBeUndefined();
    // Bypass paths (slate <= k, lambda >= 1) return unstamped slices.
    for (const c of mmrSelect(slate(top, fresh), 5, 0.55)) expect(c.mmr).toBeUndefined();
  });

  test("wRank rides through selection and marks the displaced-in slot", () => {
    // pipelineSearch stamps wRank on the sorted slate before mmrSelect; the
    // greedy path's stamped copies must carry it. The novel-but-weak candidate
    // that MMR admits shows wRank > k — the "MMR created this slot" signature
    // the calibration A/B keys on.
    const top = cand("webclient punycode decoder tooltip ariakit hostname", 0.030);
    const dup = cand("webclient punycode decoder tooltip ariakit hostname component", 0.028);
    const fresh = cand("dnclient reconnect poll adaptive backoff rpc deadline", 0.012);
    const junk = cand("webclient punycode tooltip", 0.005);
    const s = slate(top, dup, fresh, junk);
    s.forEach((c, i) => { c.wRank = i + 1; });
    const picked = mmrSelect(s, 2, 0.55);
    expect(picked[0].wRank).toBe(1);
    expect(picked[1].item.content).toBe(fresh.item.content);
    expect(picked[1].wRank).toBe(3); // > k=2: plain top-2 would have cut it
  });

  test("selection order is preserved (not re-sorted by w afterwards)", () => {
    // With aggressive diversity, a low-w-but-novel candidate can be picked
    // second; the returned order must reflect pick order so downstream
    // diagnostics see what MMR actually did.
    const top = cand("alpha beta gamma delta", 0.030);
    const dup = cand("alpha beta gamma delta epsilon", 0.029);
    const fresh = cand("zeta eta theta iota", 0.005);
    const noise = cand("alpha beta gamma epsilon", 0.028);
    const picked = mmrSelect(slate(top, dup, fresh, noise), 3, 0.3);
    expect(picked[0].item.content).toBe(top.item.content);
    expect(picked[1].item.content).toBe(fresh.item.content);
    expect(picked.map((c) => c.item.content)).not.toEqual(
      slate(top, dup, fresh, noise).slice(0, 3).map((c) => c.item.content),
    );
  });

  test("empty vectors [] degrade to Jaccard instead of scoring cosine 0", () => {
    // Empty arrays satisfy `a.vector.length === b.vector.length` (0 === 0), so
    // an unguarded cosine([], []) returns 0 (maximally novel) and lets dup keep
    // its slot instead of falling back to token overlap like buildCorpus does.
    const top = { ...cand("webclient punycode decoder tooltip ariakit hostname", 0.030), vector: [] };
    const dup = { ...cand("webclient punycode decoder tooltip ariakit hostname component", 0.028), vector: [] };
    const fresh = { ...cand("dnclient reconnect poll adaptive backoff rpc deadline", 0.012), vector: [] };
    const junk = { ...cand("webclient punycode tooltip", 0.005), vector: [] };
    const picked = mmrSelect(slate(top, dup, fresh, junk), 2, 0.55);
    expect(picked[0].item.content).toBe(top.item.content);
    expect(picked[1].item.content).toBe(fresh.item.content);
  });

  test("unsorted small slates (slate.length <= k) still return candidates ordered by w", () => {
    const unsorted = [
      cand("eta theta iota", 0.01),
      cand("alpha beta gamma", 0.03),
      cand("delta epsilon zeta", 0.02),
    ];
    expect(mmrSelect(unsorted, 3, 0.55).map((c) => c.w)).toEqual([0.03, 0.02, 0.01]);
    expect(mmrSelect(unsorted, 5, 0.55).map((c) => c.w)).toEqual([0.03, 0.02, 0.01]);
    expect(mmrSelect(unsorted, 3, 1).map((c) => c.w)).toEqual([0.03, 0.02, 0.01]);
  });

  test("negative or NaN k returns empty across bypass and greedy paths", () => {
    const s = slate(
      cand("alpha beta gamma", 0.03),
      cand("delta epsilon zeta", 0.02),
      cand("eta theta iota", 0.01),
    );
    for (const k of [-1, -5, Number.NaN, 0.5]) {
      expect(mmrSelect(s, k, 0.55)).toEqual([]);
      expect(mmrSelect(s, k, 1)).toEqual([]);
    }
  });
});

describe("finalizeHits", () => {
  test("drops hits below floor, sorts descending by score, and caps at limit", () => {
    const hits = [
      { id: "low", score: 0.2 },
      { id: "mid", score: 0.6 },
      { id: "top", score: 0.9 },
      { id: "cut", score: 0.5 },
    ];
    expect(finalizeHits(hits, { floor: 0.4, limit: 2 }).map((h) => h.id)).toEqual(["top", "mid"]);
  });

  test("non-positive or NaN limit returns empty instead of slicing from the end", () => {
    const hits = [
      { id: "a", score: 0.9 },
      { id: "b", score: 0.8 },
    ];
    for (const limit of [0, -1, -2, Number.NaN, 0.5]) {
      expect(finalizeHits(hits, { floor: 0.4, limit })).toEqual([]);
    }
  });
});

describe("mmrSelect & finalizeHits (property)", () => {
  const vocab = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota"];
  const contentArb = fc
    .array(fc.constantFrom(...vocab), { minLength: 1, maxLength: 5 })
    .map((ws) => ws.join(" "));

  const vectorArb: fc.Arbitrary<number[] | undefined> = fc.oneof(
    fc.constant(undefined),
    fc.constant<number[]>([]),
    fc.constant<number[]>([0, 0, 0]),
    fc.constant<number[]>([1, 1, 1]),
    fc.array(fc.double({ min: -1, max: 1, noNaN: true }), { minLength: 3, maxLength: 3 }),
    fc.array(fc.double({ min: -1, max: 1, noNaN: true }), { minLength: 2, maxLength: 2 }),
    fc.constant<number[]>([1, Number.NaN, 0]),
  );

  const candArb: fc.Arbitrary<PoolCandidate> = fc
    .record({
      content: contentArb,
      w: fc.double({ min: 0, max: 1, noNaN: true }),
      vector: vectorArb,
    })
    .map(({ content, w, vector }) => ({ ...cand(content, w), ...(vector ? { vector: [...vector] } : {}) }));

  test("bounds, non-mutation, valid diagnostics, and first-pick max-w across arbitrary k, lambda, and vectors", () => {
    const kArb = fc.oneof(
      fc.integer({ min: -3, max: 10 }),
      fc.constantFrom(0.5, 1.9, Number.NaN, Infinity),
    );
    const lambdaArb = fc.oneof(
      fc.double({ min: -1, max: 2, noNaN: true }),
      fc.constantFrom(Number.NaN, Infinity, -Infinity),
    );

    fc.assert(
      fc.property(
        fc.array(candArb, { minLength: 0, maxLength: 8 }),
        kArb,
        lambdaArb,
        (input, k, lambda) => {
          const snapshot = input.map((c) => ({ ...c }));
          const out = mmrSelect(input, k, lambda);

          // Caller's array and objects must never be mutated.
          expect(input).toEqual(snapshot);

          const cap = Math.floor(k);
          const expectedLen = cap > 0 ? Math.min(input.length, cap) : 0;
          expect(out).toHaveLength(expectedLen);

          if (expectedLen === 0) return;

          // First pick always has the maximum w in the slate.
          const maxW = Math.max(...input.map((c) => c.w));
          expect(out[0].w).toBe(maxW);

          const isBypass = input.length <= cap || lambda >= 1;
          if (isBypass) {
            for (let i = 0; i < out.length; i++) {
              expect(out[i].mmr).toBeUndefined();
              if (i > 0) expect(out[i - 1].w).toBeGreaterThanOrEqual(out[i].w);
            }
          } else {
            for (let i = 0; i < out.length; i++) {
              expect(out[i].mmr).toBeDefined();
              expect(out[i].mmr!.pick).toBe(i + 1);
              expect(Number.isFinite(out[i].mmr!.maxSim)).toBe(true);
              expect(out[i].mmr!.maxSim).toBeGreaterThanOrEqual(0);
              expect(out[i].mmr!.maxSim).toBeLessThanOrEqual(1);
            }
            expect(out[0].mmr!.maxSim).toBe(0);
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  test("empty [] and zero-norm [0,0,0] vectors degrade identically to undefined vectors", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            content: contentArb,
            w: fc.double({ min: 0.001, max: 1, noNaN: true }),
          }),
          { minLength: 3, maxLength: 7 },
        ),
        fc.integer({ min: 1, max: 5 }),
        fc.double({ min: 0, max: 0.99, noNaN: true }),
        fc.constantFrom<number[]>([], [0, 0, 0]),
        (raw, k, lambda, degenerate) => {
          const withoutVec = raw.map((r) => cand(r.content, r.w));
          const withDegenerate = raw.map((r) => ({ ...cand(r.content, r.w), vector: degenerate }));

          const a = mmrSelect(withoutVec, k, lambda);
          const b = mmrSelect(withDegenerate, k, lambda);
          expect(b.map((c) => c.item.content)).toEqual(a.map((c) => c.item.content));
          expect(b.map((c) => c.mmr)).toEqual(a.map((c) => c.mmr));
        },
      ),
      { numRuns: 300 },
    );
  });

  test("permutation invariance on distinct-weight slates across small/bypass and greedy paths", () => {
    fc.assert(
      fc.property(
        fc
          .uniqueArray(fc.integer({ min: 1, max: 1000 }), { minLength: 2, maxLength: 6 })
          .chain((ws) =>
            fc.tuple(
              fc.constant(ws),
              fc.array(contentArb, { minLength: ws.length, maxLength: ws.length }),
              fc.integer({ min: 1, max: 8 }),
              fc.constantFrom(0.55, 1),
            ),
          ),
        ([ws, contents, k, lambda]) => {
          // Ensure every candidate has a distinct w so ties cannot depend on index order.
          const forward = ws.map((w, i) => cand(`${contents[i]} tok${i}`, w / 1000));
          const reversed = [...forward].reverse();
          const a = mmrSelect(forward, k, lambda);
          const b = mmrSelect(reversed, k, lambda);
          expect(b.map((c) => c.w)).toEqual(a.map((c) => c.w));
        },
      ),
      { numRuns: 300 },
    );
  });

  test("NaN weights never beat finite weights for first pick", () => {
    const s = [
      cand("alpha beta", Number.NaN),
      cand("gamma delta", 0.5),
      cand("epsilon zeta", 0.2),
    ];
    expect(mmrSelect(s, 2, 0.55)[0].w).toBe(0.5);
    expect(mmrSelect(s, 2, 1)[0].w).toBe(0.5);
  });

  test("finalizeHits respects floor, descending order, limit bounds, and non-mutation", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({ id: fc.integer({ min: 0, max: 99 }), score: fc.double({ min: -1, max: 2, noNaN: true }) }),
          { minLength: 0, maxLength: 15 },
        ),
        fc.double({ min: -1, max: 2, noNaN: true }),
        fc.oneof(fc.integer({ min: -3, max: 15 }), fc.constantFrom(0.5, Number.NaN, Infinity)),
        (hits, floor, limit) => {
          const snapshot = hits.map((h) => ({ ...h }));
          const out = finalizeHits(hits, { floor, limit });

          expect(hits).toEqual(snapshot);

          const cap = Math.floor(limit);
          const passing = hits.filter((h) => h.score >= floor);
          const expectedLen = cap > 0 ? Math.min(passing.length, cap) : 0;
          expect(out).toHaveLength(expectedLen);

          for (let i = 0; i < out.length; i++) {
            expect(out[i].score).toBeGreaterThanOrEqual(floor);
            if (i > 0) expect(out[i - 1].score).toBeGreaterThanOrEqual(out[i].score);
          }
        },
      ),
      { numRuns: 400 },
    );
  });
});
