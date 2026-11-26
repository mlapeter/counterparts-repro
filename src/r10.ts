#!/usr/bin/env bun
/**
 * LoCoMo session-level Recall@K, ATERNA's definition (ATERNA-AI/cortex `benchmarks/locomo/run-retrieval.ts` and
 * `benchmarks/lib/scorer.ts`):
 * - questions: categories 1-4 of locomo10.json (category 5 dropped);
 * - expected sessions: N of each evidence id `D<N>:<turn>`; a question with none is skipped (and counted);
 * - one search per question with the bare question text; the top 10 items, each mapped to its source session,
 *   deduped in order; R@k hits when an expected session ranks k or better; MRR uses the first such rank.
 *
 * The search is Counterparts' own `recall` tool, `{question, mode: "facts"}`, first page (10 items), called in
 * process as an assistant would call it. No LLM, no network. The clock is the day after the conversation's last
 * session. Each question runs on a fresh copy of the store, because recall writes bookkeeping.
 *
 *   bun src/r10.ts --run mine [--convs conv-30] [--compare submitted.json]
 */
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { McpServer, ROOT, assertRunDir, backfillVectors, embedder, openStore, packageVersion } from "./counterparts.ts";
import { CATEGORY, loadConvs, questionClock } from "./locomo.ts";

const { values } = parseArgs({
  options: {
    data: { type: "string", default: join(ROOT, "data", "locomo10.json") },
    run: { type: "string", default: "repro" },
    convs: { type: "string" },
    compare: { type: "string" },
  },
});

const runDir = join(ROOT, "runs", String(values.run));
const storesDir = join(runDir, "stores");
const work = join(runDir, "r10-work");
assertRunDir(work);
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

interface Row { sample_id: string; idx: number; category: number; category_name?: string; question?: string; expectedSessions?: string[]; retrievedIds?: string[]; retrievedSessions?: (string | null)[]; rank?: number | null; hit10?: boolean; skipped?: string }
const rows: Row[] = [];

for (const conv of loadConvs(String(values.data), values.convs)) {
  const src = join(storesDir, conv.sample_id, "store");
  if (!existsSync(join(src, "counterparts.sqlite"))) throw new Error(`no store for ${conv.sample_id} under runs/${values.run}/stores (run ingest first)`);
  const now = questionClock(conv);
  // One prepared base per conversation: opened once at the question clock (a store built by another version
  // migrates here, not per question) and checked fully embedded, so no question's recall runs on keywords alone.
  const base = join(work, conv.sample_id, "base", "store"); // the <base>/store layout: a migration snapshots beside it
  cpSync(src, base, { recursive: true });
  const prep = openStore(base, () => now);
  try {
    await backfillVectors({ counterpart: prep, embedder: embedder(), limit: 1_000_000 });
    if (prep.store.unembeddedCount() > 0) throw new Error(`${conv.sample_id}: store has unembedded memories`);
  } finally {
    prep.close();
  }
  // Provenance: each item's source session, read once from the base copy (recall writes no memories).
  const db = new Database(join(base, "counterparts.sqlite"));
  const origin = new Map((db.query("select id, coalesce(origin_session, '') as o from memories").all() as { id: string; o: string }[]).map((r) => [r.id, r.o]));
  db.close();
  const sessionOf = (id: string): string | null => /-s(\d+)$/.exec(origin.get(id) ?? "")?.[1] ?? null;

  const qs = conv.qa.filter((q) => q.category !== 5);
  for (let idx = 0; idx < qs.length; idx++) {
    const qa = qs[idx]!;
    const expected = [...new Set((qa.evidence ?? []).map((e) => /^D(\d+)/.exec(String(e).trim())?.[1]).filter((x): x is string => x !== undefined))];
    if (expected.length === 0) {
      rows.push({ sample_id: conv.sample_id, idx, category: qa.category, skipped: "no-D-evidence" });
      continue;
    }
    const dir = join(work, conv.sample_id, "q", "store");
    rmSync(dir, { recursive: true, force: true });
    cpSync(base, dir, { recursive: true });
    const cp = openStore(dir, () => now);
    let ids: string[] = [];
    try {
      const server = new McpServer({ counterpart: cp, embedder: embedder(), scope: dir, registryDir: dir, scopesFile: join(dir, "..", "scopes.json"), now: () => now });
      const r = await server.call("recall", { question: qa.question, mode: "facts" });
      const payload = (r.structuredContent ?? JSON.parse(r.content[0].text)) as { ids?: string[] };
      ids = (payload.ids ?? []).slice(0, 10);
    } finally {
      cp.close();
    }
    const sessions = ids.map(sessionOf);
    const unique: string[] = [];
    for (const s of sessions) if (s !== null && !unique.includes(s)) unique.push(s);
    const at = unique.findIndex((s) => expected.includes(s));
    const rank = at < 0 ? null : at + 1;
    rows.push({ sample_id: conv.sample_id, idx, category: qa.category, category_name: CATEGORY[qa.category], question: qa.question, expectedSessions: expected, retrievedIds: ids, retrievedSessions: sessions, rank, hit10: rank !== null });
  }
  console.log(`${conv.sample_id}: ${qs.length} questions`);
}
rmSync(work, { recursive: true, force: true });

// ── the scores ──
type Scored = Row & { rank: number | null };
const scored = rows.filter((r): r is Scored => r.skipped === undefined);
const pct = (x: number, n: number): string => (n === 0 ? "-" : `${((100 * x) / n).toFixed(1)}%`);
function summary(rs: Scored[]): Record<string, string | number> {
  const at = (k: number): number => rs.filter((r) => r.rank !== null && r.rank <= k).length;
  const mrr = rs.reduce((s, r) => s + (r.rank === null ? 0 : 1 / r.rank), 0);
  return { n: rs.length, "R@1": pct(at(1), rs.length), "R@3": pct(at(3), rs.length), "R@5": pct(at(5), rs.length), "R@10": pct(at(10), rs.length), hits10: at(10), MRR: pct(mrr, rs.length) };
}
const byCategory = Object.fromEntries([4, 1, 2, 3].map((c) => [CATEGORY[c]!, summary(scored.filter((r) => r.category === c))]));
const noSession = scored.reduce((s, r) => s + (r.retrievedSessions ?? []).filter((x) => x === null).length, 0);
const result = { counterparts: packageVersion(), overall: summary(scored), byCategory, skippedNoSessionEvidence: rows.length - scored.length, itemsWithoutSession: noSession };
writeFileSync(join(runDir, "r10.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
writeFileSync(join(runDir, "r10-summary.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));

// ── optional: side by side with a submitted per-question file (`questions: [{sample_id, idx, rank, retrievedIds}]`) ──
if (values.compare !== undefined) {
  const sub = (await Bun.file(values.compare).json()) as { questions: Scored[] };
  const theirs = new Map(sub.questions.filter((q) => q.skipped === undefined).map((q) => [`${q.sample_id}#${q.idx}`, q]));
  let n = 0, bothHit = 0, onlyOurs = 0, onlyTheirs = 0, sameRank = 0, sameIds = 0, theirHits = 0;
  for (const r of scored) {
    const t = theirs.get(`${r.sample_id}#${r.idx}`);
    if (t === undefined) continue;
    n++;
    const a = r.rank !== null, b = t.rank !== null;
    if (b) theirHits++;
    if (a && b) bothHit++;
    else if (a) onlyOurs++;
    else if (b) onlyTheirs++;
    if (r.rank === t.rank) sameRank++;
    if (JSON.stringify(r.retrievedIds) === JSON.stringify(t.retrievedIds)) sameIds++;
  }
  console.log(JSON.stringify({ compared: n, submittedR10: pct(theirHits, n), thisRunR10: pct(bothHit + onlyOurs, n), bothHit, hitOnlyHere: onlyOurs, hitOnlySubmitted: onlyTheirs, sameRank, identicalTop10Ids: sameIds }, null, 2));
}
