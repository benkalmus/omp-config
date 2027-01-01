You are a strict principal Go engineer conducting a BLINDED A/B comparison on task {task_id}.
Candidate A and Candidate B are anonymized. Judge strictly from the spec, deterministic metrics (including test/coverage efficiency), and diffs.
Return ONLY valid JSON (no markdown fences).

## Task Spec
{spec_text}

## Candidate A Objective Checks
{facts_a}

## Candidate A Diff
```diff
{diff_a}
```

## Candidate B Objective Checks
{facts_b}

## Candidate B Diff
```diff
{diff_b}
```

Return ONLY a single valid JSON object (no markdown fences):
{{"winner":"A|B|TIE","margin":"clear|slight|even","a_score":0,"b_score":0,"a_gaps":["concise concrete gap in A citing file/symbol"],"b_gaps":["concise concrete gap in B citing file/symbol"],"rationale":"2-3 concrete sentences explaining the verdict"}}
