# Counterparts: LoCoMo retrieval R@10, reproduced

This repo rebuilds Counterparts' LoCoMo retrieval number from the public npm package
[`counterparts`](https://www.npmjs.com/package/counterparts), pinned to **0.4.0**. Counterparts is a memory
layer for Claude: an MCP server that keeps long-term memory across sessions.

Result on a fresh build with this repo: **R@10 94.6%** (1,453 of 1,536 questions). R@1 is 72.4%, R@5 92.5%
and MRR 80.7%. Our original run scored R@10 94.9% (1,458); the LLM writer varies between builds, so a rerun
lands near these, not exactly on them (see "Results on 0.4.0" below).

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

Tested on macOS (Apple silicon) only. Linux should work the same way but hasn't been run. On Windows, use
`--transport api`.

```sh
bun install --frozen-lockfile
bun run fetch                  # data/locomo10.json, pinned commit, sha256-checked
bun run ingest --run mine      # one store per conversation, in runs/mine/stores
bun run r10 --run mine         # scores; writes runs/mine/r10.jsonl and r10-summary.json
```

### Two ways to run the writer

- **`--transport claude-p` (the default).** This is how the submitted stores were built. It calls Haiku
  through Claude Code's print mode (`claude -p`) on your Claude subscription, so it needs Claude Code installed
  and logged in.
  - Each call is sealed off from your own Claude Code setup: no user, project or local settings (so none of
    your hooks or plugins), no MCP servers, no tools, no saved session. Organization-managed settings still
    apply.
  - It bills the subscription. Anything in your environment that would move the call elsewhere is removed
    from it: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`
    and `CLAUDE_CODE_USE_VERTEX`.
  - A `CLAUDE.md` in the working directory doesn't reach the writer: we checked with a canary file.
  - `claude -p` still updates its own files under `~/.claude` (for example its config and caches), as any
    Claude Code run does.
  - This matters if you run a memory tool such as Counterparts in Claude Code: its hooks never see these
    conversations. `src/claude-p.ts` refuses to make a call that lacks the seal.
- **`--transport api`.** For people without Claude Code. It calls the Messages API directly with the same
  system prompt, model and thinking off, and needs `ANTHROPIC_API_KEY`. On Windows PowerShell, set the key
  with `$env:ANTHROPIC_API_KEY = "..."`.
  - The transport differs from the build's, and the writer isn't deterministic in any case. A number from
    this path is near the submission, not identical.

- **One conversation:** add `--convs conv-30` to both steps for a quick check.
- **Comparing with the submission:** add `--compare results/submitted-r10.json` to `r10`. It prints the
  agreement per question.
  - `results/submitted-r10.json` is the submitted per-question file: expected sessions, the ten retrieved
    memory ids, their sessions and the rank.
  - Its question text comes from LoCoMo (snap-research/locomo, CC BY-NC 4.0) and is shared under that
    licence, non-commercially, with attribution to the LoCoMo authors.
- **Resuming:** ingest skips conversations that are already built, so a stopped run resumes.
- **Cost guard:** `--max-cost` (default $3) stops ingest when it is passed. Under `claude-p` the spend is
  Claude Code's own estimate, drawn from your subscription's usage rather than billed.

**Cost.** Ingesting all ten conversations costs about $1 of Haiku 5.5, about $0.05-0.10 per conversation.
Retrieval is local and free: no key, no network.

**Not deterministic.** The LLM writer doesn't give the same memories twice, so a fresh ingest lands near the
submitted number, not exactly on it. The scorer itself is deterministic.

### Results on 0.4.0 (2026-11-26)

**The submitted stores, rescored.** We ran the scorer on copies of the ten submitted stores (not distributed
here) to see whether 0.4.0 recall alone moves the number.
- R@10 is 95.0% (1,459 of 1,536), against the submitted 94.9% (1,458).
- 1,530 of 1,536 top-10 lists are identical. The same check on 0.3.54 matched all 1,536.

**A fresh build.** All ten conversations were ingested again through `claude-p` and scored with this repo,
using 2,535 memories and 261 chapters.

| | R@1 | R@3 | R@5 | R@10 | MRR |
|---|---|---|---|---|---|
| submitted | 73.2% | 88.4% | 93.5% | 94.9% (1,458) | 81.5% |
| this repo, fresh ingest | 72.4% | 87.9% | 92.5% | 94.6% (1,453) | 80.7% |

| category | n | R@10 submitted -> fresh | R@1 | MRR |
|---|---|---|---|---|
| single-hop | 841 | 96.8% -> 96.9% | 79.7% -> 80.1% | 86.6% -> 86.6% |
| multi-hop | 282 | 93.3% -> 92.6% | 58.5% -> 55.7% | 71.1% -> 68.8% |
| temporal | 321 | 95.6% -> 95.0% | 78.2% -> 75.7% | 85.1% -> 83.4% |
| open-domain | 92 | 80.4% -> 78.3% | 41.3% -> 41.3% | 55.0% -> 53.7% |

- **Per question:** 1,427 hit in both builds, 26 only in the fresh one and 31 only in the submission.
- **Per conversation:** R@10 moved between -2.7 and +2.6 points (hits at 10, submitted -> fresh):

| conversation | hits at 10 |
|---|---|
| conv-26 | 146 -> 142 |
| conv-30 | 79 -> 79 |
| conv-41 | 144 -> 147 |
| conv-42 | 189 -> 193 |
| conv-43 | 171 -> 169 |
| conv-44 | 116 -> 113 |
| conv-47 | 143 -> 142 |
| conv-48 | 177 -> 182 |
| conv-49 | 147 -> 144 |
| conv-50 | 146 -> 142 |

- **Usage:** about $0.79 by Claude Code's own estimate, drawn from subscription usage.

## What differs from the original build

- **Unknown kinds (fixed 2026-11-27, after the 0.4.0 run above).** The 0.4.0 ingest refused 14 memories as
  `KIND_UNKNOWN`. The harness had passed the writer's raw `kind` straight to the core deposit; the product's
  own `remember` and `session_end` paths read a synonym as its kind and drop an unknown one, keeping the
  memory.
  - Ingest now reads `kind` with the product's own reader and records each aliased or dropped kind, with its
    raw word, in `ingest.json`.
  - The 0.4.0 numbers above were built before this fix.
- **Writer prompt.** The prompt is unchanged. `src/writer.ts` checks that its sha256 matches the build's
  recorded `writerPromptSha` (`82aefc278898`), and ingest refuses to run if it doesn't.
- **How the writer is called.** The default transport (`claude-p`) uses the same sealed `claude -p` call the
  original harness made. The Claude Code version differs, though: the build ran in October 2026, so the CLI
  around the prompt may not be byte-identical. `--transport api` is a further step away from the build.
- **Package version.** The submitted stores were built by unreleased Counterparts master of 2026-10-19
  (`f9fcefdc`, between 0.3.26 and 0.3.27; harness `7154f7b4`). The submitted R@10 was scored with master of
  2026-10-20 (`a385ef95`, between 0.3.27 and 0.3.28; harness `c25627cf`).
  - This repo pins the published package instead. Rescoring the submitted stores on 0.4.0 moves R@10 from
    94.9% to 95.0%, so the version is part of the result.

## Layout

| path | what it is |
|---|---|
| `scripts/fetch-locomo.ts` | downloads `locomo10.json` into `data/` (gitignored) |
| `src/ingest.ts` | builds the stores through the Haiku writer |
| `src/r10.ts` | the scorer |
| `results/submitted-r10.json` | the submitted per-question rows, for `--compare` |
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
- **`results/submitted-r10.json`:** contains LoCoMo question text, so it is under CC BY-NC 4.0 too.
- **LoCoMo data:** from [snap-research/locomo](https://github.com/snap-research/locomo), under CC BY-NC 4.0
  (non-commercial). It isn't redistributed here: `bun run fetch` downloads it.
