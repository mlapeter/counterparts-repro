# Counterparts: LoCoMo retrieval R@10, reproduced

This repo rebuilds Counterparts' LoCoMo retrieval number from the public npm package
[`counterparts`](https://www.npmjs.com/package/counterparts), pinned to **0.4.0**. Counterparts is a memory
layer for Claude: an MCP server that keeps long-term memory across sessions.

Submitted result: **R@10 94.9%** (1,458 of 1,536 questions). R@1 is 73.2%, R@5 93.5% and MRR 81.5%.

## What it measures

The measure is session-level Recall@K, as ATERNA defines it in `ATERNA-AI/cortex`, files
`benchmarks/locomo/run-retrieval.ts` and `benchmarks/lib/scorer.ts`.

- **Questions:** categories 1-4 of `locomo10.json`. Category 5 (adversarial) is dropped.
- **Expected sessions:** the session number N of each evidence id `D<N>:<turn>`. A question with no such id is
  skipped and counted.
- **Query:** one search per question, using the bare question text.
- **Scoring:** take the top 10 items, map each to its source session and dedupe them in order. R@k is a hit
  when an expected session ranks k or better. MRR uses the first such rank.

### How Counterparts runs it

- **Ingest (an LLM at write time).** Counterparts doesn't index raw chunks.
  - An LLM writer (Claude Haiku 5.5, thinking off) reads each session once. It writes memories and a journal
    chapter, through the same deposit path the product uses.
  - Every memory records the session it came from (`locomo-<conv>-s<N>`).
  - The store is embedded by the package's local static embedder (potion-base-8M, 256 dimensions).
- **Retrieval (no LLM).** The search is Counterparts' own `recall` tool, `{question, mode: "facts"}`, first page
  (10 items), called in process.
  - No reranking and no query rewriting.
  - The clock is the day after the conversation's last session.
  - Each question runs on a fresh copy of the store, because recall writes bookkeeping.

The system isn't blind to this benchmark. Counterparts' writer and recall were tuned over several weeks
while LoCoMo and LongMemEval QA were being run. The R@10 measurement itself was pre-registered and run once.

## Run it

Requirements: [bun](https://bun.sh) 1.3 or later. Ingest also needs one way to call Claude (see the two
transports below).

```sh
bun install
bun run fetch                  # data/locomo10.json, pinned commit, sha256-checked
bun run ingest --run mine      # one store per conversation, in runs/mine/stores
bun run r10 --run mine         # scores; writes runs/mine/r10.jsonl and r10-summary.json
```

### Two ways to run the writer

- **`--transport claude-p` (the default).** This is how the submitted stores were built. It calls Haiku
  through Claude Code's print mode (`claude -p`) on your Claude subscription, so it needs Claude Code installed
  and logged in.
  - Each call is sealed off from your own Claude Code setup: no settings (so none of your hooks or plugins),
    no MCP servers, no tools, and no saved session. An `ANTHROPIC_API_KEY` in your environment is removed
    from the call, so it bills the subscription.
  - This matters if you run a memory tool such as Counterparts in Claude Code: its hooks never see these
    conversations. `src/claude-p.ts` refuses to make a call that lacks the seal.
- **`--transport api`.** For people without Claude Code. It calls the Messages API directly with the same
  system prompt, model and thinking off, and needs `ANTHROPIC_API_KEY`. On Windows PowerShell, set the key
  with `$env:ANTHROPIC_API_KEY = "..."`.
  - The transport differs from the build's, and the writer isn't deterministic in any case. A number from
    this path is near the submission, not identical.

- **One conversation:** add `--convs conv-30` to both steps for a quick check.
- **Comparing with the submission:** add `--compare <submitted per-question json>` to `r10`. It prints the
  agreement per question.
- **Resuming:** ingest skips conversations that are already built, so a stopped run resumes.
- **Cost guard:** `--max-cost` (default $3) stops ingest when it is passed. Under `claude-p` the spend is
  Claude Code's own estimate, drawn from your subscription's usage rather than billed.

**Cost.** Ingesting all ten conversations costs about $1 of Haiku 5.5, about $0.05-0.10 per conversation.
Retrieval is local and free: no key, no network.

**Not deterministic.** The LLM writer doesn't give the same memories twice, so a fresh ingest lands near the
submitted number, not exactly on it. The scorer itself is deterministic. We ran it on copies of the ten
submitted stores (not distributed here) with the package at 0.3.54, and all 1,536 questions returned the
submitted top-10 lists exactly.

A fresh one-conversation check (conv-30, 81 questions) ran through `claude-p` on 0.3.54 on 2026-11-26. It
built 170 memories and 19 chapters, against the build's 172 memories, at about $0.05.

| conv-30 | R@1 | R@3 | R@5 | R@10 | MRR |
|---|---|---|---|---|---|
| submitted | 79.0% | 88.9% | 95.1% | 97.5% (79/81) | 85.5% |
| fresh ingest | 72.8% | 82.7% | 90.1% | 95.1% (77/81) | 80.3% |

The fresh store's top-10 lists share no ids with the submitted ones, because memory ids are minted anew. R@10
agreed on 77 of 81 questions: 76 hit in both, 1 hit only here and 3 hit only in the submission. One
conversation is a small sample, so read this as run-to-run noise in the writer, not as a measured gap.

## What differs from the original build

- **Writer prompt.** The prompt is unchanged. `src/writer.ts` checks that its sha256 matches the build's
  recorded `writerPromptSha` (`82aefc278898`), and ingest refuses to run if it doesn't.
- **How the writer is called.** The default transport (`claude-p`) uses the same sealed `claude -p` call the
  original harness made. The Claude Code version differs, though: the build ran in October 2026, so the CLI
  around the prompt may not be byte-identical. `--transport api` is a further step away from the build.
- **Package version.** The submitted stores were built and scored with Counterparts from October 2026
  (around 0.3.28). This repo pins the published package. Recall has changed since, so the version is part of
  the result.

## Layout

| path | what it is |
|---|---|
| `scripts/fetch-locomo.ts` | downloads `locomo10.json` into `data/` (gitignored) |
| `src/ingest.ts` | builds the stores through the Haiku writer |
| `src/r10.ts` | the scorer |
| `src/claude-p.ts` | the sealed `claude -p` call (the default transport) |
| `src/writer.ts` | the writer prompt, word for word, and the reply parser |
| `src/locomo.ts` | LoCoMo's data shape and dates |
| `src/counterparts.ts` | every Counterparts internal this runner imports, in one file |

The runner imports Counterparts' internal modules (the store, `recall` through the MCP server, the embedder).
Those aren't a stable public API, which is why the package version is pinned exactly.

Stores and data stay out of git (`runs/`, `data/`). The runner refuses to open a store outside `runs/` or the
temp directory. It also sets `COUNTERPARTS_REQUIRE_EXPLICIT_DIR=1`, so it never opens a real Counterparts
store.

## Licences

- **This runner's code:** MIT (`LICENSE`).
- **The `counterparts` package:** under its own licence, see `node_modules/counterparts/LICENSE`. The pinned
  0.4.0 is under the Business Source License 1.1; earlier 0.3.x releases were MIT.
  - Its Additional Use Grant allows production use, commercial use included, by individuals and within an
    organization, as long as the use isn't a Commercial Offering (as the licence defines it).
  - Running this benchmark is covered.
  - Each version changes to Apache 2.0 four years after it is published.
- **The embedder weights** (`counterparts-model-potion`): MIT.
- **LoCoMo data:** from [snap-research/locomo](https://github.com/snap-research/locomo), under CC BY-NC 4.0
  (non-commercial). It isn't redistributed here: `bun run fetch` downloads it.
