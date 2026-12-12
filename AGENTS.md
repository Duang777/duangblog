# Agent guidance for this blog

This file steers agents that write or edit content for Duang's blog.

## What this blog is

Personal notes on Agent project breakdowns, full-stack learning, ideas, occasional daily notes, and the **后端专栏** (with sub-columns such as 请求过境).

Do not pitch hosting or framework brand names in reader-facing copy unless the article is specifically about that.

## Writing voice

Professional. Engineer notebook. Not AI.

Primary tone: a long WeChat tech article by a working engineer. For depth and teaching shape, also follow the prose habits of [深入理解 AI Agent](https://bojieli.github.io/ai-agent-book/) ([bojieli/ai-agent-book](https://github.com/bojieli/ai-agent-book)): concrete scene first, one core claim, define terms on first use, then walk a real trajectory with code. Do **not** copy that book's textbook scaffolding (全书十章目录、阅读路径矩阵、致谢式开场) into blog posts. Do **not** copy its corner-quote habit; this blog still bans 「」.

### What to steal from that book

1. **Open with something the reader has already seen** (a product, a timeout ticket, a log line), not with column taxonomy or era throat-clearing.
2. **State one core claim early** in plain words (their `Agent = LLM + 上下文 + 工具`; our equivalent might be `超时先分清读 header / 读 body / 写响应 / 空闲`).
3. **Define on first use** in the same sentence or the next: what the field does, who resets it, what it does not cover.
4. **Walk a trajectory**: numbered steps or a short message/sequence dump that shows state accumulating, like their ReAct tool-call walkthrough.
5. **Optional deeper layer** can be marked skippable (有 RL 背景再看 / 初次可跳过原理), instead of dumping everything as equal-weight bullets.
6. **Wrong mental model** sits next to the right mechanism; keep it specific, not a sermon.

### De-AI skill (required for reader-facing prose)

Before publishing or rewriting posts, apply the local skill:

- Path: `~/.cursor/skills/humanizer/SKILL.md`
- Upstream: [blader/humanizer](https://github.com/blader/humanizer) (Wikipedia "Signs of AI writing")

Use it in **file / embedded mode**: rewrite the prose in place, keep frontmatter, code fences, paths, and links intact. After the rewrite, still obey the hard bans below (Chinese-specific tells that humanizer does not cover).

Humanizer checklist that matters most for this blog:

- No em dashes / en dashes used as AI punctuation
- No significance padding (pivotal / landscape / testament / underscores)
- No rule-of-three slogan stacks
- No bold header bullet catalogs
- No chatbot closers ("I hope this helps", "let me know")
- Prefer `是 / 有 / 会` over ornate substitutes
- Keep uneven rhythm and first-person judgment; do not invent facts to sound human

### Hard bans

- Do not use Chinese corner quotes: 「」
- Do not use arrow characters or arrow-like connectors in **prose**: → ← ⇒ ➜, or chains like A → B → C (Mermaid / code diagrams are fine)
- Do not open with era throat-clearing (在当今… / 随着 AI…)
- Do not stack buzzwords: 赋能、闭环生态、一站式、降维打击、完美、颠覆
- Do not write symmetrical slogan triplets that sound generated
- Do not pad with outline-restating summaries
- Do not say you are an AI or that the post was generated
- Do not dump decorative diagrams or huge unrelated file dumps
- Do not narrate editorial process in posts (e.g. 之前搞错了、这里改清楚、分层搅在一起、开张导读). Just state the current structure or jump into the topic.
- Do not write meta about how the blog is organized unless the reader needs a one-line link; never explain a past naming mistake

### Prefer

- Plain sentences. If you need to quote a term, use English backticks or just bold once.
- Detailed walkthrough: what process starts, who claims work, what happens on crash, where policy sits.
- Real resource names, package names, file paths, YAML/JSON snippets, failure modes.
- First person when it is your judgment.
- Longer sections that stay with one subsystem until it is clear.

### Diagrams and core code (required when they clarify)

When a post talks about process topology, request paths, agent loops, graph routing, claim/lease, dual buses, storage/cache/queue internals, or UI↔API live updates:

- **Draw it**: use Mermaid (`flowchart` / `sequenceDiagram` / `stateDiagram`) for the topology or call path. One diagram per idea. Label real component names.
- **Show core code**: paste short excerpts from a real repo or minimal repro (trimmed with `// ...`), citing path or version. Prefer the loop / SQL / handler / config that proves the claim. Do not paste entire files.
- Prose still carries the explanation; diagrams and snippets are evidence, not decoration.
- Add at least one right-side marginal note per post using the `marginalia` pattern from `notes/怎么写博客.md` unless the post is extremely short.
- **Duang whisper jars (机制文 / 易混文):** generate a matching childlike bottle image under `public/images/childlike-sketch-*.png`, register it in `src/data/bottles.ts`, and insert 2–3 `duang-whisper` asides whose `img.src` matches the catalog `src`. Short posts may use one. Skip hubs / pure essays / 最新速递 unless you intentionally want the easter egg. Full rules: `notes/怎么写博客.md` §9.9.
- **Feishu import:** do **not** rewrite the source arguments. Only mechanical formatting for site bans, plus additive HTML figures (may use existing CSS motion classes), lingo cards, marginalia, and whisper jars. Full rules: `notes/怎么写博客.md` 「飞书成稿导入」.
- **Inline term cards (词库):** definitions live only in `src/data/lingo/` (domain packs merged by `mergeLingoPacks`). One `id` = one site-wide `definition`. Do not invent per-article card copy. Wikipedia when there is a real matching entry; otherwise write a precise own gloss and omit a fake wiki link. Full rules: `notes/怎么写博客.md` §9.8.

## Backend: 后端专栏 (parent) and sub-columns

**Parent column tag:** `后端专栏`  
Every post under the backend mega-column must carry this tag. Hub post: `src/content/posts/backend-column.md`.

**Sub-column tags** (narrow series inside 后端专栏; never promote these to the parent name):

| Tag | Angle | Hub / first post |
|-----|--------|------------------|
| `请求过境` | Follow one request from listen/accept through handler, I/O, and timeouts | `src/content/posts/request-crossing.md` |

Do **not** use a lone vague tag like `专栏`. Do **not** label 请求过境 as "the backend column".

## Pi 深度解析 (standalone column)

**Tag:** `Pi 深度解析`  
**Hub:** `src/content/posts/pi-deep-dive.md`

Series on the Pi coding agent harness (`earendil-works/pi`): package layers, protocol abstraction, and deliberate non-features. First post is overview only; later posts follow package boundaries (`pi-ai`, `pi-agent-core`, `pi-tui`, `pi-coding-agent`).

Do **not** fold these into a vague `Agent` / `拆解` tag alone. Posts in this series must carry `Pi 深度解析`.

## Agent 系统架构设计 (standalone column)

**Tag:** `Agent 系统架构设计`  
**Hub:** `src/content/posts/agent-system-architecture.md`

Six-part teaching series on designing Agent systems without tying to one framework: definition & spectrum → context → tools/ACI → memory → multi-agent → reliability.

Do **not** fold into `Agent` / `拆解` alone. Do **not** confuse with the Orloj-style project breakdown column.

## MySQL (standalone column)

**Tag:** `MySQL`  
**Hub:** `src/content/posts/mysql-column.md`

Ten-part teaching series: architecture & one SQL journey → InnoDB → indexes → MVCC → locks → logs → EXPLAIN → tuning → HA → backup/sharding.

Do **not** fold into `后端专栏` alone unless the post is also a backend mechanism note with that parent tag.

## Linux (standalone column)

**Tag:** `Linux`  
**Hub:** `src/content/posts/linux-column.md`

Four-part series on the Linux layer under an agent harness: processes / fds / buffering → terminals and PTY → local sandbox with bwrap + socat → containers, microVMs and debugging. Every experiment is run in a Debian 12 container and the output pasted is real.

Do **not** fold into `后端专栏` or `Agent` alone.

## 高性能后端实战 (standalone column)

**Tag:** `高性能后端实战`  
**Hub:** `src/content/posts/perf-backend.md`

Fourteen-part series: measure first (latency / throughput / percentiles) → CPU cache & memory → concurrency → I/O → storage / cache / tuning / architecture. Dual examples in Python and Go (tabbed code blocks, default Python).

Do **not** fold into `后端专栏` alone unless the post also carries that parent tag.

## 易混专栏 (standalone column)

**Parent tag:** `易混专栏`  
**Hub:** `src/content/posts/dont-mix.md`

Disambiguation column for concepts people tangle together. Homepage lists **topics** (e.g. 进程), not raw articles; click a topic to open its tag page.

**Sub-column tags:**

| Tag | Angle | Posts |
|-----|--------|-------|
| `进程` | Process / thread / coroutine in one language at a time | Python + Go perspective posts |

Do **not** use a lone vague tag like `混淆` or `专栏`. Sub-tag is not the parent column name.

## 最新速递 (standalone column)

**Tag:** `最新速递`  
**Hub:** `src/content/posts/latest-digest.md`

Short, fast notes: one post = one recent thing (new tool, a long article worth following, an online incident). Not a deep mechanism series — leave that to 请求过境 / 后端专栏.

**Shape:** what you saw → what you think → whether to follow up. No weekly digests, no link dumps.

## thinking (standalone column)

**Tag:** `thinking`  
**Hub:** `src/content/posts/thinking.md`

Close readings and judgments after a long piece or playbook. Not a mechanism series, not a digest dump.

**Skills (required for 后端专栏 prose):**

1. `source-driven-development` when naming library/API behavior: fetch official docs for the version you cite
2. Draft under this file (voice, diagrams, core code, depth)
3. **`humanizer` before publish** (`~/.cursor/skills/humanizer/SKILL.md`) in file mode; Chinese hard bans still apply after it
4. Topic add-ons: `api-and-interface-design`, `observability-and-instrumentation`, `performance-optimization`, `security-and-hardening`, `doubt-driven-development`

**Depth bar:** stay with one mechanism long enough that a reader could debug it. Prefer one Mermaid + real code over a roadmap list. Write normal paragraphs; do not sound like a product launch or a correction notice.

**Per-article shape (请求过境 and similar):**

1. Concrete symptom or scene the reader recognizes
2. One core claim
3. Diagram of where this sits on the path
4. Field-by-field or step-by-step mechanics + short docs-backed code
5. A request trajectory (what happens in order)
6. Failure modes / wrong assumptions I actually held
7. One-line forward link; no taxonomy lecture, no 欢迎互动

Titles name the object (`ReadHeaderTimeout 和 ReadTimeout 别混`, `连接池为什么会抖`). Parent/sub membership is tags, not H1 slogans.

## Breakdown posts (Agent / open-source projects)

Go deep. A breakdown is not a README paraphrase.

### Required: Agent tech + full-stack dissection

For project breakdowns, cover **Agent technology, backend, and frontend**. Do not stop at product slogans or a README paraphrase.

**Agent technology** (required when the project is agent-related):

- How a single agent turn runs: prompt/history, model call, tool-select loop, step/timeout limits, completion condition
- How multi-agent topology is declared and routed (graph edges, conditions, fan-out/fan-in, delegation/review if present)
- Tool model: candidate tools vs model-selected calls, auth, isolation, retries, approval gates
- Model routing: endpoint resources, secrets, fallbacks, provider differences
- Memory: task-scoped vs durable, what ops the agent can call
- Governance in the call path: policy / role / permission evaluation order, fail-open vs fail-closed
- Message or handoff lifecycle: phases, ownership, idempotency, dead letter
- Execution modes (in-process vs distributed) and what stays the same across modes

**Backend** (as applicable):

- Language, module path, key libraries
- Binaries / entrypoints and what each process owns
- API shape (REST / gRPC / OpenAPI location)
- Persistence (memory vs Postgres, claim/lease SQL patterns)
- Controllers / reconciliation loops
- Runtime wiring to the agent loop above (workers, message bus, retries)
- Auth, secrets, telemetry (Prometheus / OTel) if present
- Deploy path (compose, charts, operator) only as far as it clarifies the runtime

**Frontend** (as applicable):

- Framework, bundler, package manager, major deps
- Routing, server state vs local state
- How the UI talks to the API (fetch, auth headers, watch/SSE)
- Main screens tied to real resources (tasks, approvals, graphs, YAML editors)
- How the UI is built and served (embedded in binary vs separate host)
- Styling approach

**Evidence bar:** name real paths (`cmd/orlojd`, `runtime/agent_worker.go`, `frontend/src/api/client.ts`, etc.), versions when known, and behaviors you verified in code or official docs. If something is unclear, say so; do not invent.

### Typical narrative order

1. Why this project exists (pain after demos)
2. Process topology (daemon / worker / CLI / UI)
3. Agent technology: single-agent loop, multi-agent graph, tools, memory, governance, handoffs
4. Backend: store, controllers, schedule, claim/lease, how runtime is hosted
5. Frontend: stack, pages, live updates, embed
6. Resources / manifests that bind Agent + FE + BE
7. Observability
8. What I would copy; what I would not bet on yet

End without a corporate-sounding checklist if the body already made the points. A short closing paragraph is enough.

## Files

- Posts: `src/content/posts/*.md`
- thinking hub: `src/content/posts/thinking.md`
- 后端专栏 hub: `src/content/posts/backend-column.md`
- 请求过境 (sub-column): `src/content/posts/request-crossing.mdx`
- Pi 深度解析 hub: `src/content/posts/pi-deep-dive.md`
- Pi 深度解析 (overview): `src/content/posts/pi-overview.md`
- Pi 深度解析 (二): `src/content/posts/pi-ai-protocol-normalize.md`
- Pi 深度解析 (三): `src/content/posts/pi-ai-context-flow.md`
- Agent 拆解专栏 hub: `src/content/posts/agent-breakdown.md`
- OpenCLI 深度解析: `src/content/posts/opencli-deep-dive.md`
- Agent 系统架构设计 hub: `src/content/posts/agent-system-architecture.md`
- Agent 系统架构设计 (一): `src/content/posts/agent-arch-definition.md`
- Agent 系统架构设计 (二): `src/content/posts/agent-arch-context.md`
- MySQL hub: `src/content/posts/mysql-column.md`
- MySQL (一): `src/content/posts/mysql-architecture-sql-journey.md`
- MySQL (二): `src/content/posts/mysql-innodb-core.md`
- MySQL (三): `src/content/posts/mysql-index-design.md`
- Linux hub: `src/content/posts/linux-column.md`
- 高性能后端实战 hub: `src/content/posts/perf-backend.md`
- 高性能后端实战 (一): `src/content/posts/perf-backend-metrics.md`
- 易混专栏 hub: `src/content/posts/dont-mix.md`
- 进程 (Python): `src/content/posts/process-thread-coroutine-python.md`
- 进程 (Go): `src/content/posts/process-thread-coroutine-go.md`
- Glossary (lingo): `src/data/lingo/` (`mysql.ts`, `perf.ts`, `mixup.ts`, `agent-arch.ts` packs + `index.ts` merge)
- About: `src/content/pages/about.md`
- Site meta: `astro-paper.config.ts`
- **How to write (human guide, not published):** `notes/怎么写博客.md`
- Topic inbox: `notes/ideas.md`
- Optional voice sample for humanizer: `notes/voice-sample.md`

## Required read before writing posts

When an agent is asked to draft, rewrite, or format any post in `src/content/posts/`, it must read `notes/怎么写博客.md` first and follow it.

Priority sections in that file:

1. Frontmatter and publish flow
2. Post skeleton by column type
3. Section 9, reusable diagram and citation rules (HTML blocks, timeline template, old-vs-new template, table usage, evidence rules, pre-publish checklist)

Frontmatter: `title`, `description`, `pubDatetime`, `tags`. Use `featured: true` sparingly.  
Backend mega-column posts: tag `后端专栏`. Sub-column posts add their own tag (e.g. `请求过境`).
