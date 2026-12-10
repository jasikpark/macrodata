/**
 * Access overlay (step 2 of the access-data design) — an append-only event log
 * that records when a memory is accessed, folded into per-key stats:
 *   - lastAccessed = max ts over REFRESH-kind events (the recency clock)
 *   - firstSeen    = min ts over all events (overlay-owned anchor, ≈ Porrima's
 *                    created_at once an item has been seen)
 *   - count        = total events ("access_count" — tracked free by summing rows;
 *                    Porrima stores but doesn't rank with it, so neither do we yet)
 *
 * Append-only so concurrent processes (hook fires + worker) never clobber; the
 * fold is a cheap one-pass read. The overlay never touches the shared vectra
 * index. Keys are the content sha for BOTH entities and journal entries (content
 * = identity, Caleb 2026-06-24): an edit yields a new key by design. This also
 * sidesteps the positional-id reshuffle entirely — the index id can churn; the
 * access key depends only on content.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { createHash } from "crypto";
import { getAccessLog, getRecallDir } from "./config.ts";
import { entityCorpusPath } from "./reindex-request.ts";
import { projectEntityFile } from "../corpus.ts";

// Resolved per call, not memoized at import: the state root is configurable at
// runtime and a long-lived worker must not pin the value it saw at startup.
const LOG = () => getAccessLog();

// Which event kinds advance last_accessed. Resolved per call so env overrides
// take effect without restarting the worker.
//   - surfaced: injected by ambient recall
//   - read:     entity file read directly via the Read tool
//   - edited:   new or content-changed entity chunk committed by the indexer
function refreshKinds(): Set<string> {
  return new Set(
    (process.env.MACRODATA_RECALL_REFRESH_KINDS ?? "surfaced,read,edited")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

export function memKey(r: { content: string }): string {
  // Content IS the identity, uniformly (Caleb 2026-06-24): entities key by the same
  // content sha as journals, so an edited section is a genuinely NEW memory (fresh
  // recency/access clock) instead of inheriting the old version's stats through a
  // stable source§section key. Content changed → new unit, by design. (Prefix kept
  // `j:` so existing journal access history still matches — it's an opaque namespace
  // now, not a type tag.)
  return `j:${createHash("sha1").update(r.content).digest("hex").slice(0, 16)}`;
}

export function recordAccessEntries(
  entries: ReadonlyArray<{ key: string; kind: string; ts: string }>,
): void {
  if (entries.length === 0) return;
  try {
    // The recall dir is created on demand: a fresh state root has no .recall/
    // until something writes, and an append to a missing dir would throw.
    mkdirSync(getRecallDir(), { recursive: true });
    appendFileSync(
      LOG(),
      entries.map(({ ts, key, kind }) => JSON.stringify({ ts, key, kind })).join("\n") + "\n",
    );
  } catch {}
}

export function recordAccess(keys: string[], kind: string, ts: string): void {
  if (keys.length === 0) return;
  recordAccessEntries(keys.map((key) => ({ key, kind, ts })));
}

/**
 * Record an access event for every indexed chunk in an entity file (e.g. when
 * the agent directly Reads it). Returns the number of chunks recorded, or 0
 * when `filePath` is not an indexed entity markdown file.
 */
export function recordEntityTouch(
  filePath: string,
  kind: "read" | "edited",
  ts = new Date().toISOString(),
): number {
  const entityPath = entityCorpusPath(filePath);
  if (!entityPath) return 0;
  const snap = projectEntityFile(entityPath);
  if (snap.items.length === 0) return 0;
  recordAccess(snap.items.map(memKey), kind, ts);
  return snap.items.length;
}

export interface AccessStat {
  firstSeen: string;
  lastAccessed?: string;
  count: number;
}

export function loadAccessOverlay(): Map<string, AccessStat> {
  const m = new Map<string, AccessStat & { firstSeenMs: number; lastAccessedMs?: number }>();
  const log = LOG();
  if (!existsSync(log)) return new Map();
  const refresh = refreshKinds();
  let malformed = 0;
  try {
    for (const line of readFileSync(log, "utf-8").split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        malformed++; // log loudly, don't silently swallow (cf. indexer fix #28)
        continue;
      }
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        malformed++;
        continue;
      }
      const e = parsed as { ts?: unknown; key?: unknown; kind?: unknown };
      if (typeof e.key !== "string" || !e.key || typeof e.ts !== "string" || !e.ts) continue;
      const ms = Date.parse(e.ts);
      if (Number.isNaN(ms)) {
        malformed++;
        continue;
      }
      const s = m.get(e.key) ?? { firstSeen: e.ts, firstSeenMs: ms, count: 0 };
      s.count++;
      if (ms < s.firstSeenMs) {
        s.firstSeen = e.ts;
        s.firstSeenMs = ms;
      }
      if (
        typeof e.kind === "string" &&
        refresh.has(e.kind) &&
        (s.lastAccessedMs === undefined || ms > s.lastAccessedMs)
      ) {
        s.lastAccessed = e.ts;
        s.lastAccessedMs = ms;
      }
      m.set(e.key, s);
    }
  } catch {}
  if (malformed > 0) console.warn(`[Access] skipped ${malformed} malformed event line(s) in ${log}`);
  const out = new Map<string, AccessStat>();
  for (const [k, { firstSeen, lastAccessed, count }] of m) {
    out.set(k, lastAccessed !== undefined ? { firstSeen, lastAccessed, count } : { firstSeen, count });
  }
  return out;
}
