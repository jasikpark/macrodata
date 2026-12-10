---
"macrodata": patch
---

Fix `mmrSelect` and `finalizeHits` edge cases: degrade empty `[]` and zero-norm vectors to Jaccard similarity (clamping cosine to `[-1, 1]`), preserve `w`-descending order on small slates (`slate.length <= k`) without letting `NaN` weights outrank finite ones, and return `[]` for non-positive or `NaN` `k` / `limit`.
