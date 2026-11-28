#!/usr/bin/env bun
/**
 * Build one Counterparts store per LoCoMo conversation, through the LLM writer.
 *
 *   bun src/ingest.ts --run mine [--convs conv-30] [--concurrency 5] [--max-cost 3] [--transport claude-p|api]
 *
 * The writer runs through `claude -p` on your Claude subscription (the default, as the original build ran it;
 * see `claude-p.ts` for how each call is sealed off from your own Claude Code setup), or through the Messages
 * API with ANTHROPIC_API_KEY (`--transport api`).
 *
 * Per session, oldest first: the clock moves to the session's time and the store runs its keyless boundary; the
 * writer (Claude Haiku 5.5, thinking off) reads the session with the titles of the memories written so far and
 * replies with memories and one journal chapter; an hour later those go in through the product's own deposit
 * road (`submitSessionEnd`, `appendEpisode`), each memory recording its source session as
 * `locomo-<conv>-s<N>`; then the boundary runs again. At the end every memory is embedded by the package's
 * static embedder. Stores land in `runs/<run>/stores/<conv>/store`; a conversation whose `ingest.json` exists
 * is skipped, so a stopped run resumes.
 */
import Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { ABOUT_MARKS, ROOT, assertRunDir, backfillVectors, embedder, openStore, packageVersion, parseCalendarDate, readKind, saidByOf, statusOf } from "./counterparts.ts";
import { claudeP } from "./claude-p.ts";
import { loadConvs, sessionsOf, type LConv } from "./locomo.ts";
import { PROMPT_SHA, parseWriterReply, promptSha, renderSession, writerPrompt, type ChapterDraft, type MemoryDraft } from "./writer.ts";

const { values } = parseArgs({
  options: {
    data: { type: "string", default: join(ROOT, "data", "locomo10.json") },
    run: { type: "string", default: "repro" },
    convs: { type: "string" },
    model: { type: "string", default: "claude-haiku-5-5" },
    concurrency: { type: "string", default: "5" },
    "max-cost": { type: "string", default: "3" },
    "titles-cap": { type: "string", default: "150" },
    transport: { type: "string", default: "claude-p" },
  },
});

// Haiku 5.5 list prices, USD per million tokens (these prompts are far under its 100K-token price tier).
const PRICE = { input: 0.1, output: 0.5 };
const SCOPE = "longmemeval"; // the scope the submitted stores were written under
const MODEL = String(values.model);
const TITLES_CAP = Number(values["titles-cap"]);
const MAX_COST = Number(values["max-cost"]);

const TRANSPORT = String(values.transport);
if (TRANSPORT !== "claude-p" && TRANSPORT !== "api") throw new Error(`--transport claude-p|api, not ${TRANSPORT}`);
if (TRANSPORT === "claude-p" && Bun.which("claude") === null) {
  console.error("--transport claude-p needs the Claude Code CLI (`claude`) on your PATH, logged in to a Claude subscription. Install it, or use --transport api with ANTHROPIC_API_KEY.");
  process.exit(2);
}
let client: Anthropic | null = null;
if (TRANSPORT === "api") {
  const apiKey = process.env["ANTHROPIC_API_KEY"];
  if (apiKey === undefined || apiKey === "") {
    console.error("--transport api needs ANTHROPIC_API_KEY (or use the default, --transport claude-p, on a Claude subscription).");
    process.exit(2);
  }
  client = new Anthropic({ apiKey, maxRetries: 6 });
}
if (promptSha(writerPrompt("<A>", "<B>")) !== PROMPT_SHA) throw new Error("the writer prompt no longer matches the build's");

const storesDir = join(ROOT, "runs", String(values.run), "stores");
assertRunDir(storesDir);
mkdirSync(storesDir, { recursive: true });
const log = (s: string): void => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);

let usd = 0;
let stopped = false;

/** One writer call through the chosen transport; `usd` is the API's list price, or claude -p's own estimate. */
async function write(system: string, prompt: string, cwd: string): Promise<{ text: string; usd: number; inTok: number; outTok: number; stop: string | null }> {
  if (client === null) {
    const r = await claudeP(MODEL, system, prompt, cwd, (why) => log(`  claude -p: ${why}`));
    spent(r.usd);
    return r;
  }
  const r = await client.messages.create({
    model: MODEL,
    max_tokens: 16000,
    thinking: { type: "disabled" },
    system,
    messages: [{ role: "user", content: prompt }],
  });
  const cost = (r.usage.input_tokens * PRICE.input + r.usage.output_tokens * PRICE.output) / 1e6;
  spent(cost);
  const text = r.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  return { text, usd: cost, inTok: r.usage.input_tokens, outTok: r.usage.output_tokens, stop: r.stop_reason };
}

function spent(x: number): void {
  usd += x;
  if (usd > MAX_COST && !stopped) {
    stopped = true;
    log(`STOP: spend $${usd.toFixed(3)} passed --max-cost ${MAX_COST}`);
  }
}

type Store = ReturnType<typeof openStore>;
type Existing = { id: string; title: string; learnedOn: string };

/** Live memories, oldest first, as the writer sees them (the newest `TITLES_CAP`). */
function existingMemories(cp: Store): Existing[] {
  const s = cp.store;
  const out: Existing[] = [];
  for (const id of s.list({ type: "memory", archived: false }) as string[]) {
    const m = s.read(id);
    if (m.supersededBy !== null) continue;
    out.push({ id, title: m.doc.title ?? m.doc.body.slice(0, 80), learnedOn: m.doc.learnedOn });
  }
  out.sort((a, b) => (a.learnedOn < b.learnedOn ? -1 : a.learnedOn > b.learnedOn ? 1 : 0));
  return out.slice(-TITLES_CAP);
}

const aboutOf = (v: string | undefined): string | null => (v !== undefined && ABOUT_MARKS.includes(v) ? v : null);

/**
 * Each draft through the product's session-end deposit, as `session_end` passes it: `updates` and `how` as the
 * writer sent them (`how` only when it is one the product reads), the entry's earlier siblings, the three dated
 * fields read the way the MCP door reads them (an unreadable one dropped, the memory kept), the `kind` read as
 * `session_end` reads it (a synonym aliased, an unknown kind dropped, the memory kept), and the `about` mark.
 */
async function deposit(cp: Store, drafts: readonly MemoryDraft[], session: string, today: string): Promise<{ minted: number; refused: Record<string, number>; kinds: Record<string, number> }> {
  let minted = 0;
  const refused: Record<string, number> = {};
  const kinds: Record<string, number> = {};
  const siblings: string[] = [];
  for (const d of drafts) {
    const draft: Record<string, unknown> = { content: d.content };
    if (d.title !== undefined) draft["title"] = d.title;
    if (d.kind !== undefined) {
      // As session_end does: a synonym is read as its kind, an unknown kind is dropped and the memory kept.
      const k = await readKind(d.kind, today);
      if (k.kind !== null) draft["kind"] = k.kind;
      if (k.read !== "as-sent") {
        const key = `${k.read}:${d.kind}${k.kind !== null && k.read === "aliased" ? `->${k.kind}` : ""}`;
        kinds[key] = (kinds[key] ?? 0) + 1;
        log(`  ${session}: kind "${d.kind}" ${k.read}${k.read === "aliased" ? ` as ${k.kind}` : ""}`);
      }
    }
    if (d.updates !== undefined) {
      draft["updates"] = d.updates;
      if (d.howSent !== undefined && ["changed", "corrected", "open"].includes(d.howSent)) draft["how"] = d.howSent;
    }
    const facts: Record<string, string> = {};
    const day = d.occurredOn === undefined ? null : parseCalendarDate(d.occurredOn);
    if (day !== null) facts["occurredOn"] = day.text;
    const saidBy = d.saidBy === undefined ? null : saidByOf(d.saidBy);
    if (saidBy !== null) facts["saidBy"] = saidBy;
    const status = d.status === undefined ? null : statusOf(d.status);
    if (status !== null) facts["status"] = status;
    const about = aboutOf(d.about);
    try {
      const ctx = { session, scope: SCOPE, model: MODEL, siblings: [...siblings], ...(Object.keys(facts).length === 0 ? {} : { facts }), ...(about === null ? {} : { about }) };
      const r = await cp.submitSessionEnd(draft, ctx);
      if (r.memoryId !== null) siblings.push(r.memoryId);
      if (about !== null && r.deposited && r.memoryId !== null) cp.store.setAbout(r.memoryId, about, { by: "writer" });
      if (r.deposited) minted += 1;
      else refused[r.malformed ?? r.reason] = (refused[r.malformed ?? r.reason] ?? 0) + 1;
    } catch (err) {
      const k = `threw:${(err as Error).message.slice(0, 40)}`;
      refused[k] = (refused[k] ?? 0) + 1;
    }
  }
  return { minted, refused, kinds };
}

/** The keyless boundary, as the product's worker runs it: no sweep, the cycle on `date`. */
async function boundary(cp: Store, date: string): Promise<void> {
  await cp.sessionEnd({ date, at: date, sweep: { skipped: "not-opted-in" } });
}

async function ingest(conv: LConv): Promise<void> {
  const dir = join(storesDir, conv.sample_id);
  if (existsSync(join(dir, "ingest.json"))) return log(`${conv.sample_id}: already built, skipped`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "store"), { recursive: true });
  const system = writerPrompt(String(conv.conversation["speaker_a"]), String(conv.conversation["speaker_b"]));
  let now = 0;
  const cp = openStore(join(dir, "store"), () => now);
  const tally = { minted: 0, refused: {} as Record<string, number>, chapters: 0, usd: 0, inTok: 0, outTok: 0, repairs: 0, cutOff: 0, kinds: {} as Record<string, number> };
  try {
    for (const s of sessionsOf(conv)) {
      if (stopped) throw new Error("stopped by --max-cost");
      const day = new Date(s.at).toISOString().slice(0, 10);
      const session = `locomo-${conv.sample_id}-s${s.n}`;
      now = s.at;
      await boundary(cp, day);
      let reply: { drafts: MemoryDraft[]; chapters: ChapterDraft[] } | null = null;
      for (let attempt = 1; attempt <= 3 && reply === null; attempt++) {
        const r = await write(system, renderSession(s, existingMemories(cp)), dir);
        tally.usd += r.usd;
        tally.inTok += r.inTok;
        tally.outTok += r.outTok;
        if (r.stop === "max_tokens") {
          tally.cutOff += 1;
          log(`  ${session}: reply cut off at max_tokens (keeping what parses)`);
        }
        try {
          reply = parseWriterReply(r.text, (how) => {
            tally.repairs += 1;
            log(`  ${session}: writer JSON ${how}`);
          });
        } catch (err) {
          log(`  ${session}: unreadable reply (attempt ${attempt}): ${(err as Error).message.slice(0, 100)}`);
        }
      }
      if (reply === null) throw new Error(`writer gave no usable JSON for ${session}`);
      now = s.at + 60 * 60_000;
      const t = await deposit(cp, reply.drafts, session, day);
      tally.minted += t.minted;
      for (const [k, v] of Object.entries(t.refused)) tally.refused[k] = (tally.refused[k] ?? 0) + v;
      for (const [k, v] of Object.entries(t.kinds)) tally.kinds[k] = (tally.kinds[k] ?? 0) + v;
      for (const c of reply.chapters) {
        const about = aboutOf(c.about);
        const opts = { day: s.n, happenedOn: day, model: MODEL, scope: SCOPE, ...(c.title === undefined ? {} : { title: c.title }), ...(about === null ? {} : { about }) };
        if (cp.appendEpisode(session, c.text, opts).appended) tally.chapters += 1;
      }
      await boundary(cp, day);
    }
    await backfillVectors({ counterpart: cp, embedder: embedder(), limit: 1_000_000 });
    const remaining = cp.store.unembeddedCount();
    if (remaining > 0) throw new Error(`${remaining} memories left unembedded`);
  } catch (err) {
    cp.close();
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  cp.close();
  const record = { sessions: sessionsOf(conv).length, ...tally, writerModel: MODEL, writerThinking: "off", transport: TRANSPORT, writerPromptSha: PROMPT_SHA, counterparts: packageVersion() };
  writeFileSync(join(dir, "ingest.json"), JSON.stringify(record, null, 2));
  log(`${conv.sample_id}: ${tally.minted} memories, ${tally.chapters} chapters, $${tally.usd.toFixed(3)}`);
}

const convs = loadConvs(String(values.data), values.convs);
log(`ingesting ${convs.length} conversation(s) into runs/${values.run}/stores with ${MODEL} via ${TRANSPORT}, counterparts ${packageVersion()}`);
const queue = [...convs];
let failed = 0;
await Promise.all(
  Array.from({ length: Math.max(1, Number(values.concurrency)) }, async () => {
    for (let c = queue.shift(); c !== undefined && !stopped; c = queue.shift()) {
      try {
        await ingest(c);
      } catch (err) {
        failed += 1;
        log(`ERROR ${c.sample_id}: ${(err as Error).message}`);
      }
    }
  }),
);
log(`done: $${usd.toFixed(3)} spent${failed > 0 ? `, ${failed} conversation(s) failed (rerun to resume)` : ""}`);
if (failed > 0 || stopped) process.exit(1);
