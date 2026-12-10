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

Recall from the `omp` bank took 18-27 s on a 4-core machine, which tripped omp's
30 s recall timeout. Nearly all of it was the local cross-encoder reranker: 300
candidates scored on CPU in 17-20 s, while retrieval and fusion together took
under 0.5 s.

Reranking is therefore off for this bank. The setting lives in the database, so
it survives container recreation and is lost only if the bank is deleted:

```sh
curl -X PATCH -H 'Content-Type: application/json' \
  -d '{"updates":{"enable_reranking":false}}' \
  http://localhost:8888/v1/default/banks/omp/config
```

With the reranker off, recall takes 0.6-1 s. The 300 candidates are ordered by
RRF fusion and combined scoring instead of a joint query-fact read.

To turn it back on, PATCH `true` and make the cost affordable first:

- Keep the local model and roughly halve its time with
  `HINDSIGHT_API_RERANKER_LOCAL_BUCKET_BATCHING=true` and
  `HINDSIGHT_API_RERANKER_MAX_TOKENS_PER_CANDIDATE=512` in `.env`.
- Move scoring off the machine with `HINDSIGHT_API_RERANKER_PROVIDER=openrouter`
  and `HINDSIGHT_API_RERANKER_OPENROUTER_MODEL=cohere/rerank-v3.5`. 300
  candidates are 3 Cohere search units, about $0.006 per recall at list price,
  and the fact text leaves the machine.

Retention uses `hindsight.retainMode=last-turn` as of 2026-12-06. The previous
`full-session` mode re-extracted the whole session every three turns, which
grew the bank to 22.9k facts and 1.24M links from 36 documents and left
consolidation about 1,600 items behind.

