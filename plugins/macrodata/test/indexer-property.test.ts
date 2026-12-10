/**
 * Model-based stateful property tests for incremental journal indexing
 * (src/indexer.ts).
 *
 * Uses a mocked embedder so 200 multi-step histories run in under a second
 * and every embed call can be counted. Kept in its own file so mock.module
 * stays isolated from test/indexer.test.ts, which exercises the real
 * @huggingface/transformers pipeline.
 */

import fc from "fast-check";
import { mock, describe, test, expect, beforeEach, afterEach } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { LocalIndex } from "vectra";
import { createTestContext, type TestContext } from "./helpers";
import { getIndexDir } from "../src/config.ts";

const embedded: string[] = [];

void mock.module("../src/embeddings.ts", () => ({
  EMBEDDING_DIMENSIONS: 4,
  embed: async (text: string) => {
    embedded.push(text);
    return [1, 0, 0, 0];
  },
  embedBatch: async (texts: string[]) => {
    embedded.push(...texts);
    return texts.map(() => [1, 0, 0, 0]);
  },
  preloadModel: async () => {},
}));

const indexer = await import("../src/indexer.ts");

interface ExpectedItem {
  id: string;
  content: string;
  source: string;
  timestamp?: string;
}

/** Independent oracle for journal JSONL projection (does not import corpus.ts). */
function oracleProjectJournal(raw: string, filename: string): ExpectedItem[] {
  const lines = raw.trim().split("\n").filter(Boolean);
  const appendInFlight = !raw.endsWith("\n");
  const out: ExpectedItem[] = [];
  for (let i = 0; i < lines.length; i++) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      if (appendInFlight && i === lines.length - 1) continue;
      continue;
    }
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      Array.isArray(parsed) ||
      typeof (parsed as Record<string, unknown>).topic !== "string" ||
      typeof (parsed as Record<string, unknown>).content !== "string"
    ) {
      continue;
    }
    const r = parsed as { topic: string; content: string; timestamp?: unknown };
    out.push({
      id: `journal-${filename}-${i}`,
      content: `[${r.topic}] ${r.content}`,
      source: filename,
      timestamp: typeof r.timestamp === "string" && r.timestamp !== "" ? r.timestamp : undefined,
    });
  }
  return out;
}

type Op =
  | {
      kind: "appendValid";
      file: 0 | 1;
      topic: string;
      content: string;
      timestamp: string | undefined;
    }
  | { kind: "appendMalformed"; file: 0 | 1; variant: "badjson" | "null" | "array" | "wrongtypes" }
  | { kind: "appendBlank"; file: 0 | 1; spaces: boolean }
  | {
      kind: "rewriteLine";
      file: 0 | 1;
      index: number;
      content: string;
      timestamp: string | undefined;
    }
  | { kind: "indexFile"; file: 0 | 1 }
  | { kind: "rebuild" }
  | { kind: "externalUpsert"; id: string; content: string };

const FILES = ["2026-06-15.jsonl", "2026-06-16.jsonl"] as const;

const tsArb = fc.oneof(
  fc.constant(undefined),
  fc.constant(""),
  fc.constant("2026-06-15T10:00:00.000Z"),
  fc.constant("2026-06-16T12:00:00.000Z"),
  fc.constant("2025-01-01T00:00:00.000Z"),
);

const shortTextArb = fc.stringMatching(/^[a-zA-Z0-9 _:-]{0,24}$/);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("appendValid" as const),
      file: fc.constantFrom<0 | 1>(0, 1),
      topic: shortTextArb,
      content: shortTextArb,
      timestamp: tsArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("appendMalformed" as const),
      file: fc.constantFrom<0 | 1>(0, 1),
      variant: fc.constantFrom<"badjson" | "null" | "array" | "wrongtypes">(
        "badjson",
        "null",
        "array",
        "wrongtypes",
      ),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("appendBlank" as const),
      file: fc.constantFrom<0 | 1>(0, 1),
      spaces: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("rewriteLine" as const),
      file: fc.constantFrom<0 | 1>(0, 1),
      index: fc.integer({ min: 0, max: 5 }),
      content: shortTextArb,
      timestamp: tsArb,
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("indexFile" as const),
      file: fc.constantFrom<0 | 1>(0, 1),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "rebuild" as const }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("externalUpsert" as const),
      id: fc.constantFrom("people-ext-preamble", "journal-2026-06-15.jsonl-0"),
      content: shortTextArb.map((s) => `ext:${s}`),
    }),
  },
);

describe("indexer (property)", () => {
  let ctx: TestContext;

  beforeEach(() => {
    ctx = createTestContext("macrodata-prop-journal-");
    embedded.length = 0;
  });

  afterEach(() => {
    ctx.cleanup();
  });

  test("indexJournalFile, rebuildIndex, and external commits stay in exact parity without duplicate ids or redundant embeds", async () => {
    const stats = {
      appends: 0,
      externalWrites: 0,
      zeroEmbedSkips: 0,
    };

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 25 }), async (ops) => {
        const run = createTestContext("macrodata-prop-jrun-");
        try {
          const paths = FILES.map((f) => join(run.journalDir, f));
          const rawOnDisk = ["", ""];
          const modelIndex = new Map<string, ExpectedItem>();

          for (const op of ops) {
            if (op.kind === "appendValid") {
              stats.appends++;
              const rec: Record<string, unknown> = {
                topic: op.topic,
                content: op.content,
              };
              if (op.timestamp !== undefined) rec.timestamp = op.timestamp;
              const line = JSON.stringify(rec) + "\n";
              appendFileSync(paths[op.file], line);
              rawOnDisk[op.file] += line;
            } else if (op.kind === "appendMalformed") {
              const line =
                op.variant === "badjson"
                  ? "{broken\n"
                  : op.variant === "null"
                    ? "null\n"
                    : op.variant === "array"
                      ? "[1,2]\n"
                      : '{"topic":123,"content":"x"}\n';
              appendFileSync(paths[op.file], line);
              rawOnDisk[op.file] += line;
            } else if (op.kind === "appendBlank") {
              const line = op.spaces ? "   \n" : "\n";
              appendFileSync(paths[op.file], line);
              rawOnDisk[op.file] += line;
            } else if (op.kind === "rewriteLine") {
              const lines = rawOnDisk[op.file].split("\n");
              if (lines.length > 1) {
                const target = op.index % (lines.length - 1);
                const rec: Record<string, unknown> = {
                  topic: "rewritten",
                  content: op.content,
                };
                if (op.timestamp !== undefined) rec.timestamp = op.timestamp;
                lines[target] = JSON.stringify(rec);
                rawOnDisk[op.file] = lines.join("\n");
                writeFileSync(paths[op.file], rawOnDisk[op.file]);
              }
            } else if (op.kind === "externalUpsert") {
              stats.externalWrites++;
              const ext = new LocalIndex(join(getIndexDir(), "vectors"));
              if (!(await ext.isIndexCreated())) await ext.createIndex();
              const isJournal = op.id.startsWith("journal-");
              const source = isJournal ? "2026-06-15.jsonl" : "people/ext.md";
              await ext.upsertItem({
                id: op.id,
                vector: [1, 0, 0, 0],
                metadata: {
                  type: isJournal ? "journal" : "people",
                  content: op.content,
                  source,
                },
              });
              modelIndex.set(op.id, {
                id: op.id,
                content: op.content,
                source,
                timestamp: undefined,
              });
            } else if (op.kind === "indexFile") {
              if (!existsSync(paths[op.file])) {
                await indexer.indexJournalFile(paths[op.file]);
                continue;
              }
              const expectedForFile = oracleProjectJournal(rawOnDisk[op.file], FILES[op.file]);
              let expectedEmbeds = 0;
              for (const item of expectedForFile) {
                const prev = modelIndex.get(item.id);
                if (
                  !prev ||
                  prev.content !== item.content ||
                  prev.source !== item.source ||
                  prev.timestamp !== item.timestamp
                ) {
                  expectedEmbeds++;
                  modelIndex.set(item.id, item);
                }
              }

              embedded.length = 0;
              await indexer.indexJournalFile(paths[op.file]);
              expect(embedded.length).toBe(expectedEmbeds);
              if (expectedEmbeds === 0 && expectedForFile.length > 0) stats.zeroEmbedSkips++;

              // An immediate second pass over an unchanged file must embed nothing.
              embedded.length = 0;
              await indexer.indexJournalFile(paths[op.file]);
              expect(embedded.length).toBe(0);
            } else if (op.kind === "rebuild") {
              for (const fi of [0, 1] as const) {
                if (!existsSync(paths[fi])) continue;
                for (const item of oracleProjectJournal(rawOnDisk[fi], FILES[fi])) {
                  modelIndex.set(item.id, item);
                }
              }
              await indexer.rebuildIndex();
            }

            const reader = new LocalIndex(join(getIndexDir(), "vectors"));
            const items = (await reader.isIndexCreated()) ? await reader.listItems() : [];
            expect(items.length).toBe(modelIndex.size);
            const byId = new Map(
              items.map((it) => [it.id, it.metadata as Record<string, unknown>]),
            );
            for (const [id, exp] of modelIndex) {
              const got = byId.get(id);
              expect(got, `missing ${id}`).toBeDefined();
              expect(got!.content).toBe(exp.content);
              expect(got!.source).toBe(exp.source);
              expect(got!.timestamp).toBe(exp.timestamp);
            }
          }
        } finally {
          run.cleanup();
        }
      }),
      { numRuns: Number(process.env.PROP_RUNS ?? 200) },
    );

    expect(stats.appends).toBeGreaterThan(50);
    expect(stats.externalWrites).toBeGreaterThan(20);
    expect(stats.zeroEmbedSkips).toBeGreaterThan(10);
  });

  test("indexJournalFile refuses dotfiles, symlinks, paths outside journalDir, and missing files", async () => {
    const dotPath = join(ctx.journalDir, ".hidden.jsonl");
    writeFileSync(dotPath, JSON.stringify({ topic: "t", content: "c" }) + "\n");
    await indexer.indexJournalFile(dotPath);
    expect((await indexer.getIndexStats()).itemCount).toBe(0);

    const outside = join(ctx.root, "outside.jsonl");
    writeFileSync(outside, JSON.stringify({ topic: "t", content: "secret" }) + "\n");
    const linkPath = join(ctx.journalDir, "2026-06-15.jsonl");
    symlinkSync(outside, linkPath);
    await indexer.indexJournalFile(linkPath);
    expect((await indexer.getIndexStats()).itemCount).toBe(0);

    await indexer.indexJournalFile(outside);
    expect((await indexer.getIndexStats()).itemCount).toBe(0);

    mkdirSync(join(ctx.journalDir, "sub"), { recursive: true });
    await indexer.indexJournalFile(join(ctx.journalDir, "does-not-exist.jsonl"));
    expect((await indexer.getIndexStats()).itemCount).toBe(0);
  });
});
