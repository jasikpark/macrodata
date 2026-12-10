/**
 * Tests for recall recency flooring, entity direct-touch access tracking, and
 * fresh clocks on new/edited entity chunks (fixing the edit-inversion and
 * entity-starvation bugs).
 */

import fc from "fast-check";
import { mock, describe, test, expect, beforeEach, afterEach } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { createTestContext, addEntityFile, addJournalEntry, type TestContext } from "./helpers";
import { getAccessLog } from "../src/recall/config.ts";
import { loadAccessOverlay, memKey, recordAccess, recordEntityTouch } from "../src/recall/access.ts";
import { effectiveLastAccessed, recencyMultiplier } from "../src/recall/fts.ts";
import { projectEntityFile } from "../src/corpus.ts";

void mock.module("../src/recall/embeddings.ts", () => ({
  EMBED_MODEL: "test-embed-model",
  embedDocuments: async (texts: string[]) => texts.map(() => [1, 0, 0, 0]),
  embedQuery: async () => [1, 0, 0, 0],
}));

const recallIndexer = await import("../src/recall/indexer.ts");

const HOOK_BIN = join(import.meta.dir, "..", "bin", "recall-hook.ts");

describe("recencyMultiplier", () => {
  const NOW = Date.parse("2026-12-09T12:00:00.000Z");
  const DAY = 86_400_000;

  test("floors exponential decay so old evergreen entities never starve toward 0", () => {
    const daysAgo = (d: number) => new Date(NOW - d * DAY).toISOString();
    expect(recencyMultiplier(daysAgo(0), NOW, 30, 0.2)).toBeCloseTo(1, 6);
    expect(recencyMultiplier(daysAgo(30), NOW, 30, 0.2)).toBeCloseTo(0.6, 6);
    expect(recencyMultiplier(daysAgo(180), NOW, 30, 0.2)).toBeGreaterThan(0.2);
    expect(recencyMultiplier(daysAgo(3650), NOW, 30, 0.2)).toBeCloseTo(0.2, 6);
  });

  test("handles missing, invalid, future timestamps, and Infinity half-life", () => {
    expect(recencyMultiplier(undefined, NOW, 30, 0.2)).toBe(1);
    expect(recencyMultiplier("not-a-date", NOW, 30, 0.2)).toBe(1);
    expect(recencyMultiplier(new Date(NOW + 5 * DAY).toISOString(), NOW, 30, 0.2)).toBe(1);
    expect(recencyMultiplier(new Date(NOW - 365 * DAY).toISOString(), NOW, Infinity, 0.2)).toBe(1);
  });

  test("property: bounded in [clampedFloor, 1] and monotonically non-increasing with age", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 5000, noNaN: true }),
        fc.double({ min: 0, max: 5000, noNaN: true }),
        fc.oneof(
          fc.double({ min: 0.1, max: 365, noNaN: true }),
          fc.constant(Infinity),
          fc.constant(0),
          fc.constant(-5),
        ),
        fc.oneof(
          fc.double({ min: -1, max: 2, noNaN: true }),
          fc.constant(Number.NaN),
        ),
        (ageA, ageB, halfLife, rawFloor) => {
          const older = Math.max(ageA, ageB);
          const younger = Math.min(ageA, ageB);
          const tsOlder = new Date(NOW - older * DAY).toISOString();
          const tsYounger = new Date(NOW - younger * DAY).toISOString();
          const f = Number.isFinite(rawFloor) ? Math.min(1, Math.max(0, rawFloor)) : 0;

          const rOlder = recencyMultiplier(tsOlder, NOW, halfLife, rawFloor);
          const rYounger = recencyMultiplier(tsYounger, NOW, halfLife, rawFloor);

          expect(Number.isFinite(rOlder)).toBe(true);
          expect(Number.isFinite(rYounger)).toBe(true);
          expect(rOlder).toBeGreaterThanOrEqual(f - 1e-12);
          expect(rOlder).toBeLessThanOrEqual(1 + 1e-12);
          expect(rYounger).toBeGreaterThanOrEqual(f - 1e-12);
          expect(rYounger).toBeLessThanOrEqual(1 + 1e-12);
          expect(rOlder).toBeLessThanOrEqual(rYounger + 1e-12);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("access overlay & entity direct-touch tracking", () => {
  let ctx: TestContext;
  const savedRefresh = process.env.MACRODATA_RECALL_REFRESH_KINDS;

  beforeEach(() => {
    ctx = createTestContext("macrodata-access-test-");
    delete process.env.MACRODATA_RECALL_REFRESH_KINDS;
    recallIndexer.resetIndexCache();
  });

  afterEach(() => {
    if (savedRefresh === undefined) delete process.env.MACRODATA_RECALL_REFRESH_KINDS;
    else process.env.MACRODATA_RECALL_REFRESH_KINDS = savedRefresh;
    recallIndexer.resetIndexCache();
    ctx.cleanup();
  });

  test("recordEntityTouch records read events for every entity section and ignores non-entity files", () => {
    addEntityFile(
      ctx,
      "projects",
      "macrodata",
      "# Macrodata\n\nPreamble.\n\n## Architecture\n\nFile-based memory.\n\n## Goals\n\nMulti-harness.\n",
    );
    const entityPath = join(ctx.entitiesDir, "projects", "macrodata.md");
    const ts = "2026-12-09T18:00:00.000Z";

    expect(recordEntityTouch(entityPath, "read", ts)).toBe(3);

    const overlay = loadAccessOverlay();
    const snap = projectEntityFile(entityPath);
    for (const item of snap.items) {
      expect(overlay.get(memKey(item))?.lastAccessed).toBe(ts);
    }

    // Journal files, dotfiles, symlinks, relative paths, and outside files are ignored.
    addJournalEntry(ctx, "note", "some journal entry", new Date(ts));
    const journalPath = join(ctx.journalDir, "2026-12-09.jsonl");
    const dotPath = join(ctx.entitiesDir, "projects", ".hidden.md");
    writeFileSync(dotPath, "# Hidden\n\n## Sec\n\nSecret.\n");
    const outsidePath = join(ctx.root, "outside.md");
    writeFileSync(outsidePath, "# Outside\n\n## Sec\n\nNope.\n");
    const linkPath = join(ctx.entitiesDir, "projects", "link.md");
    symlinkSync(outsidePath, linkPath);

    expect(recordEntityTouch(journalPath, "read", ts)).toBe(0);
    expect(recordEntityTouch(dotPath, "read", ts)).toBe(0);
    expect(recordEntityTouch(outsidePath, "read", ts)).toBe(0);
    expect(recordEntityTouch(linkPath, "read", ts)).toBe(0);
    expect(recordEntityTouch("entities/projects/macrodata.md", "read", ts)).toBe(0);
  });

  test("MACRODATA_RECALL_REFRESH_KINDS controls which event kinds advance lastAccessed dynamically", () => {
    recordAccess(["j:k1"], "surfaced", "2026-12-01T00:00:00.000Z");
    recordAccess(["j:k1"], "read", "2026-12-05T00:00:00.000Z");
    recordAccess(["j:k1"], "edited", "2026-12-09T00:00:00.000Z");

    // Default includes surfaced, read, edited.
    expect(loadAccessOverlay().get("j:k1")?.lastAccessed).toBe("2026-12-09T00:00:00.000Z");

    // Narrowing at runtime takes effect without reloading the module.
    process.env.MACRODATA_RECALL_REFRESH_KINDS = "surfaced,read";
    expect(loadAccessOverlay().get("j:k1")?.lastAccessed).toBe("2026-12-05T00:00:00.000Z");

    process.env.MACRODATA_RECALL_REFRESH_KINDS = "surfaced";
    expect(loadAccessOverlay().get("j:k1")?.lastAccessed).toBe("2026-12-01T00:00:00.000Z");
  });

  test("reconcileCorpus skips edited events on cold build and --full, but stamps new/edited sections incrementally", async () => {
    addEntityFile(
      ctx,
      "projects",
      "alpha",
      "# Alpha\n\n## Overview\n\nOriginal overview.\n\n## Status\n\nOriginal status.\n",
    );
    const alphaPath = join(ctx.entitiesDir, "projects", "alpha.md");

    // Cold first build: must NOT stamp existing old entities as edited today.
    await recallIndexer.reconcileCorpus();
    expect(existsSync(getAccessLog())).toBe(false);

    // Full rebuild (--full): must NOT stamp untouched entities as edited today.
    await recallIndexer.reconcileCorpus({ force: true });
    expect(existsSync(getAccessLog())).toBe(false);

    // Edit ONE section of alpha.md and reconcile via reconcileSource.
    const untouchedKey = memKey({ content: "## Overview\n\nOriginal overview." });
    const editedContent = "## Status\n\nUpdated status with new details.";
    const editedKey = memKey({ content: editedContent });
    writeFileSync(
      alphaPath,
      `# Alpha\n\n## Overview\n\nOriginal overview.\n\n${editedContent}\n`,
    );

    await recallIndexer.reconcileSource(alphaPath);

    const overlay = loadAccessOverlay();
    expect(overlay.get(editedKey)?.lastAccessed).toBeDefined();
    expect(overlay.get(untouchedKey)).toBeUndefined();

    // A second reconcile with no content change records no additional events.
    const linesBefore = readFileSync(getAccessLog(), "utf-8").trim().split("\n").length;
    await recallIndexer.reconcileSource(alphaPath);
    const linesAfter = readFileSync(getAccessLog(), "utf-8").trim().split("\n").length;
    expect(linesAfter).toBe(linesBefore);

    // An external edit picked up by a warm reconcileCorpus also stamps ONLY the new section.
    const addedContent = "## Decisions\n\nChose SQLite WAL.";
    const addedKey = memKey({ content: addedContent });
    appendFileSync(alphaPath, `\n${addedContent}\n`);
    await recallIndexer.reconcileCorpus();

    const afterCorpus = loadAccessOverlay();
    expect(afterCorpus.get(addedKey)?.lastAccessed).toBeDefined();
    expect(afterCorpus.get(untouchedKey)).toBeUndefined();
  });

  test("reconcileSource on a journal file never writes entity edited events", async () => {
    addEntityFile(ctx, "projects", "seed", "# Seed\n\n## Info\n\nSeed entity.\n");
    await recallIndexer.reconcileCorpus();

    addJournalEntry(ctx, "work", "Logged something new", new Date("2026-12-09T12:00:00.000Z"));
    const journalPath = join(ctx.journalDir, "2026-12-09.jsonl");
    await recallIndexer.reconcileSource(journalPath);

    expect(existsSync(getAccessLog())).toBe(false);
  });

  test("PostToolUse Read hook records read access for entity files even on short queries", () => {
    addEntityFile(ctx, "people", "ada", "# Ada\n\n## Role\n\nSystems architect.\n");
    const adaPath = join(ctx.entitiesDir, "people", "ada.md");

    const res = spawnSync("bun", ["run", HOOK_BIN], {
      input: JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Read",
        tool_input: { file_path: adaPath },
        session_id: "sess-read-test",
      }),
      env: { ...process.env, MACRODATA_ROOT: ctx.root, MACRODATA_RECALL_DISABLE: "" },
      encoding: "utf-8",
    });
    expect(res.status).toBe(0);

    const overlay = loadAccessOverlay();
    const snap = projectEntityFile(adaPath);
    expect(snap.items.length).toBeGreaterThan(0);
    for (const item of snap.items) {
      expect(overlay.get(memKey(item))?.lastAccessed).toBeDefined();
    }
  });

  test("property: overlay folds arbitrary access event streams with malformed lines accurately", () => {
    const kindArb = fc.constantFrom("surfaced", "read", "edited", "ignored");
    const eventArb = fc.oneof(
      fc.record({
        valid: fc.constant(true as const),
        key: fc.constantFrom("j:a", "j:b", "j:c"),
        kind: kindArb,
        day: fc.integer({ min: 1, max: 28 }),
      }),
      fc.record({
        valid: fc.constant(false as const),
        raw: fc.constantFrom("{badjson", '{"key":123,"ts":"2026-01-01T00:00:00.000Z"}', "null", ""),
      }),
    );

    fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 40 }), (events) => {
        const run = createTestContext("macrodata-access-prop-");
        try {
          mkdirSync(join(run.root, ".recall"), { recursive: true });
          const model = new Map<string, { firstSeen: string; lastAccessed?: string; count: number }>();
          const lines: string[] = [];
          const refresh = new Set(["surfaced", "read", "edited"]);

          for (const ev of events) {
            if (!ev.valid) {
              lines.push(ev.raw);
              continue;
            }
            const ts = `2026-06-${String(ev.day).padStart(2, "0")}T12:00:00.000Z`;
            lines.push(JSON.stringify({ ts, key: ev.key, kind: ev.kind }));
            const cur = model.get(ev.key) ?? { firstSeen: ts, count: 0 };
            cur.count++;
            if (ts < cur.firstSeen) cur.firstSeen = ts;
            if (refresh.has(ev.kind) && (!cur.lastAccessed || ts > cur.lastAccessed)) {
              cur.lastAccessed = ts;
            }
            model.set(ev.key, cur);
          }

          writeFileSync(getAccessLog(), lines.join("\n") + "\n");
          const got = loadAccessOverlay();
          expect(got.size).toBe(model.size);
          for (const [k, exp] of model) {
            expect(got.get(k)).toEqual(exp);
          }
        } finally {
          run.cleanup();
        }
      }),
      { numRuns: 150 },
    );
  });

  test("reconcileSource before first reconcileCorpus does not stamp untouched old entities as edited today", async () => {
    addEntityFile(ctx, "projects", "ancient", "# Ancient\n\n## Notes\n\nOld untouched doc.\n");
    addEntityFile(ctx, "projects", "active", "# Active\n\n## Notes\n\nJust created.\n");
    const ancientPath = join(ctx.entitiesDir, "projects", "ancient.md");
    const activePath = join(ctx.entitiesDir, "projects", "active.md");
    const sixMonthsAgo = new Date(Date.now() - 180 * 86_400_000);
    utimesSync(ancientPath, sixMonthsAgo, sixMonthsAgo);

    // reconcileSource runs on active.md BEFORE the first reconcileCorpus.
    await recallIndexer.reconcileSource(activePath);
    await recallIndexer.reconcileCorpus();

    const ancientKey = memKey({ content: "## Notes\n\nOld untouched doc." });
    const stat = loadAccessOverlay().get(ancientKey);
    expect(stat).toBeUndefined();
  });

  test("loadAccessOverlay compares timestamps chronologically and skips unparseable ts", () => {
    recordAccess(["j:tz"], "read", "2026-06-15T10:00:00Z");
    recordAccess(["j:tz"], "read", "2026-06-15T10:00:00.500Z");
    recordAccess(["j:tz"], "read", "not-a-timestamp");

    const stat = loadAccessOverlay().get("j:tz");
    expect(stat?.firstSeen).toBe("2026-06-15T10:00:00Z");
    expect(stat?.lastAccessed).toBe("2026-06-15T10:00:00.500Z");
    expect(stat?.count).toBe(2);
  });

  test("property: effectiveLastAccessed picks the chronologically newer valid timestamp across ISO formats", () => {
    const isoVariantArb = fc.oneof(
      fc.constant(undefined),
      fc.constant("not-a-date"),
      fc
        .tuple(
          fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }),
          fc.constantFrom<"z-ms" | "z-sec" | "offset-plus" | "offset-minus">(
            "z-ms",
            "z-sec",
            "offset-plus",
            "offset-minus",
          ),
        )
        .map(([ms, fmt]) => {
          if (fmt === "z-ms") return new Date(ms).toISOString();
          if (fmt === "z-sec") return new Date(ms - (ms % 1000)).toISOString().replace(".000Z", "Z");
          const shift = fmt === "offset-plus" ? 5 * 3_600_000 : -7 * 3_600_000;
          const suffix = fmt === "offset-plus" ? "+05:00" : "-07:00";
          return new Date(ms + shift).toISOString().replace("Z", suffix);
        }),
    );

    fc.assert(
      fc.property(isoVariantArb, isoVariantArb, (seedTs, overlayTs) => {
        const picked = effectiveLastAccessed(seedTs, overlayTs);
        const sMs = seedTs ? Date.parse(seedTs) : Number.NaN;
        const oMs = overlayTs ? Date.parse(overlayTs) : Number.NaN;
        const sOk = !Number.isNaN(sMs);
        const oOk = !Number.isNaN(oMs);

        if (!sOk && !oOk) {
          expect(picked).toBeUndefined();
        } else if (sOk && oOk) {
          expect(Date.parse(picked!)).toBe(Math.max(sMs, oMs));
        } else {
          expect(picked).toBe(oOk ? overlayTs : seedTs);
        }
      }),
      { numRuns: 300 },
    );
  });

  test("property (stateful): arbitrary edit/read/reconcile histories never stamp untouched old entities or journals", async () => {
    type Op =
      | { kind: "edit"; file: 0 | 1; section: 0 | 1; rev: number }
      | { kind: "read"; file: 0 | 1 }
      | { kind: "reconcileSource"; file: 0 | 1 }
      | { kind: "reconcileCorpus"; force: boolean }
      | { kind: "journal"; rev: number };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("edit" as const),
        file: fc.constantFrom<0 | 1>(0, 1),
        section: fc.constantFrom<0 | 1>(0, 1),
        rev: fc.integer({ min: 1, max: 1000 }),
      }),
      fc.record({ kind: fc.constant("read" as const), file: fc.constantFrom<0 | 1>(0, 1) }),
      fc.record({
        kind: fc.constant("reconcileSource" as const),
        file: fc.constantFrom<0 | 1>(0, 1),
      }),
      fc.record({ kind: fc.constant("reconcileCorpus" as const), force: fc.boolean() }),
      fc.record({ kind: fc.constant("journal" as const), rev: fc.integer({ min: 1, max: 1000 }) }),
    );

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 14 }), async (ops) => {
        const run = createTestContext("macrodata-rec-stateful-");
        recallIndexer.resetIndexCache();
        try {
          const names = ["ancient", "beta"] as const;
          const sections: [string, string][] = [
            ["Ancient sec 0", "Ancient sec 1"],
            ["Beta sec 0", "Beta sec 1"],
          ];
          const paths = names.map((n) => join(run.entitiesDir, "projects", `${n}.md`));
          const writeEntity = (fi: 0 | 1) => {
            writeFileSync(
              paths[fi],
              `# ${names[fi]}\n\n## One\n\n${sections[fi][0]}\n\n## Two\n\n${sections[fi][1]}\n`,
            );
          };

          // Both files start as untouched 180-day-old files on disk.
          const old = new Date(Date.now() - 180 * 86_400_000);
          for (const fi of [0, 1] as const) {
            writeEntity(fi);
            utimesSync(paths[fi], old, old);
          }

          // Track which keys have already been committed to the index, which files
          // were ever modified, and which chunks were read or edited.
          const indexedKeys = new Set<string>();
          const fileModified: [boolean, boolean] = [false, false];
          const untouchedAfterIndexKeys = new Set<string>();
          const unmodifiedFileKeys: [Set<string>, Set<string>] = [
            new Set([
              memKey({ content: `## One\n\n${sections[0][0]}` }),
              memKey({ content: `## Two\n\n${sections[0][1]}` }),
            ]),
            new Set([
              memKey({ content: `## One\n\n${sections[1][0]}` }),
              memKey({ content: `## Two\n\n${sections[1][1]}` }),
            ]),
          ];
          const journalKeys = new Set<string>();
          const pendingEditedKeys: [Set<string>, Set<string>] = [new Set(), new Set()];
          const committedEditedOrReadKeys = new Set<string>();

          const recordFileIndexed = (fi: 0 | 1) => {
            for (const item of projectEntityFile(paths[fi]).items) {
              const k = memKey(item);
              indexedKeys.add(k);
              if (pendingEditedKeys[fi].has(k)) {
                pendingEditedKeys[fi].delete(k);
                committedEditedOrReadKeys.add(k);
              } else if (!fileModified[fi] && !committedEditedOrReadKeys.has(k)) {
                untouchedAfterIndexKeys.add(k);
              }
            }
          };

          for (const op of ops) {
            if (op.kind === "edit") {
              const body = `Edited f${op.file} s${op.section} r${op.rev}`;
              sections[op.file][op.section] = body;
              writeEntity(op.file);
              fileModified[op.file] = true;
              const heading = op.section === 0 ? "One" : "Two";
              const k = memKey({ content: `## ${heading}\n\n${body}` });
              untouchedAfterIndexKeys.delete(k);
              if (!indexedKeys.has(k)) pendingEditedKeys[op.file].add(k);
            } else if (op.kind === "read") {
              recordEntityTouch(paths[op.file], "read");
              for (const item of projectEntityFile(paths[op.file]).items) {
                const k = memKey(item);
                untouchedAfterIndexKeys.delete(k);
                unmodifiedFileKeys[op.file].delete(k);
                committedEditedOrReadKeys.add(k);
              }
            } else if (op.kind === "reconcileSource") {
              await recallIndexer.reconcileSource(paths[op.file]);
              recordFileIndexed(op.file);
            } else if (op.kind === "reconcileCorpus") {
              const wasWarm = indexedKeys.size > 0;
              await recallIndexer.reconcileCorpus({ force: op.force });
              for (const fi of [0, 1] as const) {
                for (const item of projectEntityFile(paths[fi]).items) {
                  const k = memKey(item);
                  indexedKeys.add(k);
                  if (pendingEditedKeys[fi].has(k)) {
                    pendingEditedKeys[fi].delete(k);
                    if (!op.force && wasWarm) committedEditedOrReadKeys.add(k);
                  } else if (!fileModified[fi] && !committedEditedOrReadKeys.has(k)) {
                    untouchedAfterIndexKeys.add(k);
                  }
                }
              }
            } else if (op.kind === "journal") {
              const content = `Journal entry r${op.rev}`;
              addJournalEntry(run, "work", content, new Date("2026-12-09T12:00:00.000Z"));
              journalKeys.add(memKey({ content: `[work] ${content}` }));
              await recallIndexer.reconcileSource(join(run.journalDir, "2026-12-09.jsonl"));
            }

            const overlay = loadAccessOverlay();
            // Invariant 1a: an unmodified, unread 180d-old file is NEVER stamped.
            for (const fi of [0, 1] as const) {
              if (!fileModified[fi]) {
                for (const k of unmodifiedFileKeys[fi]) {
                  expect(overlay.get(k)).toBeUndefined();
                }
              }
            }
            // Invariant 1b: a section already indexed before another section was edited is NEVER stamped.
            for (const k of untouchedAfterIndexKeys) {
              expect(overlay.get(k)).toBeUndefined();
            }
            // Invariant 2: journal entries NEVER receive edited/read events.
            for (const k of journalKeys) {
              expect(overlay.get(k)).toBeUndefined();
            }
            // Invariant 3: every read or incrementally reconciled edited chunk has lastAccessed.
            for (const k of committedEditedOrReadKeys) {
              expect(overlay.get(k)?.lastAccessed).toBeDefined();
            }
          }
        } finally {
          recallIndexer.resetIndexCache();
          run.cleanup();
        }
      }),
      { numRuns: Number(process.env.PROP_RUNS ?? 60) },
    );
  });
});
