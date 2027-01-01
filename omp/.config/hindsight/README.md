# Hindsight memory for omp

omp talks to a Hindsight server on `http://localhost:8888`.

## Start

```sh
cp .env.example .env       # fill in HINDSIGHT_API_LLM_API_KEY
docker compose up -d
curl -fsS http://localhost:8888/health
```

The first pull is about 9 GB (embeddings and reranker run in the image). The
container uses embedded PostgreSQL (`pg0`) in the named volume, so memory
survives restarts without a separate database.

## Wire into omp

Only after the health check returns 200:

```sh
omp config set memory.backend hindsight
omp config set hindsight.apiUrl http://localhost:8888
```

omp then recalls on the first model turn and retains every three user turns.
`/memory stats` and `/memory view` inspect it. Bank and project scoping is
per-repository by default.

## Recall performance

Recall from the `omp` bank once took 18-27 s on a 4-core machine, which tripped
omp's 30 s recall timeout. Nearly all of it was the local cross-encoder reranker:
300 candidates scored on CPU in 17-20 s, while retrieval and fusion together took
under 0.5 s.

Reranking is on for this bank (`enable_reranking=true` in the database, so it
survives container recreation and is lost only if the bank is deleted). The
cost is kept affordable with these settings in `.env`, applied 2026-12-30:

```sh
HINDSIGHT_API_LLM_REASONING_EFFORT=low
HINDSIGHT_API_RETAIN_CHUNK_CONTEXT_TOKENS=300
HINDSIGHT_API_RERANKER_LOCAL_BUCKET_BATCHING=true
HINDSIGHT_API_RERANKER_LOCAL_MAX_CONCURRENT=2
HINDSIGHT_API_RERANKER_MAX_CANDIDATES=100
HINDSIGHT_API_RERANKER_MAX_TOKENS_PER_CANDIDATE=512
```

Bucket batching roughly halves reranker time, and capping candidates at 100
cuts cross-encoder work proportionally. omp's auto-recall is capped at
`recallMaxTokens: 2048` in `config.yml`.

The bank also carries the upstream coding-agent template missions and
dispositions, applied 2026-12-30:

- `retain_mission`: extract technical decisions, architectural choices, coding
  patterns and conventions, project structure, library/tool preferences,
  recurring issues, and code-review preferences. Ignore transient debugging
  output and boilerplate.
- `observations_mission`: track stable project facts, tech stack, team
  conventions, architecture patterns, review standards.
- `disposition_literalism: 5`, `disposition_skepticism: 3` (reflect only).

If recall latency regresses, the remaining lever is moving scoring off the
machine with `HINDSIGHT_API_RERANKER_PROVIDER=openrouter` and
`HINDSIGHT_API_RERANKER_OPENROUTER_MODEL=cohere/rerank-v3.5`. 100 candidates
are about 1 Cohere search unit, about $0.002 per recall at list price, and the
fact text leaves the machine.

Retention uses `hindsight.retainMode=last-turn` as of 2026-12-06. The previous
`full-session` mode re-extracted the whole session every three turns, which
grew the bank to 22.9k facts and 1.24M links from 36 documents and left
consolidation about 1,600 items behind.

