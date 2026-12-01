 # Lessons

A lab notebook, not a rules file. omp does not inject it. Promote a lesson only when a derived rule could have been cited at the moment of the mistake.

Derive rules into `RULES.md` (subagents too) or `AGENTS.md` (main session only). Keep worked examples in `skill://design-by-subtraction`.

## What I learned about your approach                                                                                                                                                
                                                                                                                                                                                   
You reason from a working precedent outward. The first decisive move was yours: the download router already wraps providers behind one interface, so the router could be generic.
Every later correction pointed back at that model. You did not start from a blank abstraction.

You design by subtraction. Each iteration removed a dependency or a knob: the cache left the router, combine disappeared, sfKey moved from construction to the call, calls()      
disappeared, and the T versus []T ambiguity collapsed. You test a boundary by asking what happens if the thing is removed. "I should be able to remove the cache at any point" is 
a dependency test, not a line-count test.                                                                                                                                         

You optimize for the call site, not the mechanism. "As far as the stage is concerned, it's only got one interface to call." The internals can carry a dispatcher and a            
singleflight group, but the stage author sees one plain call. When I proposed per-role routers and PerItem, I optimized internal reuse and made the call site more indirect. You  
rejected that immediately.                                                                                                                                                        

You evaluate against a future scenario, not the current diff. "Imagine the user wishes latency over accuracy." "I should be able to add the generic router to any new stage       
without a cache first." A design passes when it survives a different deployment or a new caller.                                                                                  

You want code designs presented as final type shapes, representative calls, and concrete examples before explanatory prose. Use short-label sequence diagrams for interactions and ER diagrams for relationships. Keep diagrams narrow enough to read in the terminal. Prose records decisions the code cannot show. The interceptor-plan review on 2026-11-21 reinforced this preference after a prose-heavy revision obscured the design.

You name a concept once and hold the name. You corrected me for saying "cluster A" and then "clusters 1 and 2", and asked for "duplicate fan-out-loop". You track ideas by name   
across turns.                                                                                                                                                                     

You separate concerns by layer and state the boundary as a rule: provider selection at wiring, dispatch in the router, cache and business logic at the stage. Then you test the   
boundary with a removal scenario.                                                                                                                                                 

You keep existing infrastructure that still has a job. Dispatch stays because it can be repurposed, even though it is cumbersome today.                                           

You sequence phases and refuse to conflate them: get the code right, then collect the lesson, then apply it.                                                                      

You correct a wrong abstraction with a concrete counterexample. Fetch(ctx) (T, error) became Fetch(ctx, P) (T, error) because P carries the query and the hits, and the provider  
already checks its own hit type.                                                                                                                                                  

Where I misread you: I reached for indirection to remove duplication. Helper types, per-role facades, and combine functions each relocated the complexity instead of deleting it. 
You kept pulling the design back to one router, one call, and no cache. I also argued against the generic Fetch before asking what P would carry.                                 

How I would work with you next: start from the working precedent, show one small diff per idea, remove one dependency per iteration, keep concept names stable, and ask "what     
does the stage see?" before "how do the internals share code?".                                                                                                                   

## 2026-11-21: Lessons from interceptor review

These records follow implementation and verification. They document resolved concerns, not new global rules. Original locations refer to the preimplementation annotations, including files subsequently deleted or renamed.

### 1. Split by semantic operation, not by the enclosing response

Marker: Subsonic `query.go:15`, `search.go:51,137–221`, and `search_merge.go:17,35,64,94` coupled three entity searches, counts, dispatch, and errors.
Cause: The response envelope dictated the internal operation and its aggregate return values.
Resolution: Separate entity queries and completed operations share one published library reply. Each operation retains its own result and error. The handler encodes completed pages without joining unrelated errors.
Evidence: `go test -race ./internal/intercept/subsonicapi -run '^TestSearch_(EntityIsolation|LibraryWindow|LibraryEvidence|WireBoundary)$' -count=1` passed. EntityIsolation retains exact sibling windows after track failure and asserts every requested operation. LibraryEvidence proves one prefix read for a deep page.
Lesson: When one response contains independent operations, separate their queries and completed results. Share only the I/O they require.

### 2. Judge an abstraction by the caller it leaves behind

Marker: `merge.go:8` and Subsonic `search.go:137–221` identified callback-heavy generic selection, anonymous identity callbacks, duplicated search2/search3 merges, and repeated counts.
Cause: The helper combined identity, selection, pagination, and rendering policies supplied by callers.
Resolution: Existing entity types implement MergeKey. SearchSet owns identity-based merging and pagination. Concrete entity encoders select native rows by LibraryIndex or convert external entities with existing builders. All renderer callbacks and old selection helpers were removed. Removing callbacks initially concentrated entity loops in the response coordinators. Concrete entity boundaries corrected that regression. The subtractor instructions now require boundary and call-depth evidence rather than unconditional file shrinkage.
Evidence: Root interceptor and both dialect race suites passed, including sparse-library offsets and retained-library lookahead. After subtraction, preserveSearchJSON complexity rose to 37 and writeSearch rose to 27. Concrete encoder boundaries reduced those values to 16 and 10. Splitting Process left aggregate decisions unchanged and added one call level. The structure re-check returned CLEAN with explicit caller and reuse checks.
Lesson: When an abstraction leaves callers assembling the same policy, move that policy to its existing owner instead of renaming it. After subtraction, compare function complexity and call depth with the prior call path.

### 3. Own decoding and wire formatting at the boundaries

Marker: Subsonic `search.go:88,97,116,273,279` carried undecoded payloads and hidden response decisions through helpers. Native `list.go` repeated forwarding after decode failures.
Cause: Fetch, decode, error policy, merge, and encoding lacked explicit boundaries.
Resolution: Library fetches publish decoded internal pages and retain native payloads. Handlers choose the documented response policy. Encoders preserve native JSON and apply Subsonic compatibility fields last. Native captured failures cancel metadata and return without waiting for cancellation-ignoring work.
Evidence: Both owning dialect race suites passed. Six TestNavLists_UpstreamFailures cases preserve status, headers, body, one upstream call, and cancellation. TestSearch_WireBoundary covers native integer precision and Subsonic search2/search3 JSON/XML. The native precision regression failed before its fix.
Lesson: When fetching a wire reply, decode at that boundary. Merge internal values, then encode once without discarding native extensions.

### 4. Preserve paging evidence, not ambiguous flags

Marker: Subsonic `search.go:106,128,143,220` hid additional reads, origin flags, patched counts, and offset decisions.
Cause: A short rendered list stood in for raw provider coverage or a known library boundary.
Resolution: Provider batches retain raw coverage, scanned rows, and exhaustion. SQLite preserves those batches under existing keys. Larger requests expand incomplete prefixes. MusicBrainz takes minimum coverage across still-open artist refs and sums inspected raw rows. A failed ref returns its error alongside successful albums without certifying coverage or exhaustion. The stage publishes failed-call hits transiently without replacing valid cached progress. LibraryPage carries explicit offset and total evidence. Subsonic reads one prefix per request. Native lists validate totals and use the specified fallback prefix without a count-only probe.
Evidence: Provider PrefixCoverage and PrefixCursor race tests passed for Last.fm and MusicBrainz. MetadataSearch Expansion, ConcurrentExpansion, PartialFailure, PartialExpansion, and PartialBatch passed. MultiRefFailure and MultiRefCoverage failed before correction and passed afterward. Mixed-ended/open streams report coverage 2/4 and scanned rows 3/5. PartialBatch preserves the exact old cache, publishes all three tracks, and records limits [1,3] without retrying. Native ProgressiveTotals returns disjoint 30/20 rows with totals 31/50. RejectedLookahead does not advertise a duplicate row. EmptyLibraryIdentities prevents an unlimited zero-end read.
Lesson: When paging filtered results, retain raw progress separately from admitted rows. Require evidence before declaring exhaustion or another page.

### 5. Assign state the lifetime its contract requires

Marker: `router.go:71` questioned the response recorder. The accepted active-search requirement exposed per-page sessions that could reorder results.
Cause: Request-local response state and search-lifetime result order were treated as interchangeable lifetimes.
Resolution: Existing server logging owns response bytes and status per request. The hub owns ordered candidates and progress until its existing idle eviction. Search identity includes the user and filters but excludes the page window. Existing candidates keep positions and fields during expansion.
Evidence: MetadataSearch_StableActiveOrder passed for tracks, artists, and albums. Search_IdentityIsolation and SearchProgress_IdleEviction/Nonshrinking passed. Server_ResponseTransparency passed through the real server surface and ResponseController.
Disposition: The recorder concern is resolved. The suggested combined handler/ResponseWriter remedy was not adopted because response state must remain request-local.
Lesson: When state must survive several requests, place it with the existing lifetime owner. Keep response state local to one request.

### 6. Extend the working registration precedent

Marker: `router.go:26` and `routing_test.go:53` identified inconsistent registration, duplicate proxies, and router tests coupled to production handlers.
Cause: Stream dispatch used a special outer path instead of the existing registrar convention.
Resolution: Each dialect and stream registers on one mux. The router accepts registrars and a fallback. Stream aliases use HandleFunc. The duplicate Router/Proxy wrappers and transport-forwarding setters were removed. Fake registrars test composition, fallback, and omission. Actual stream registration has its own HTTP regression. The fake stream-alias matrix was removed.
Evidence: `go test -race ./internal/intercept/router -count=1` passed. `go test -race ./internal/intercept/stream -run '^TestStreamInterceptor_Register$' -count=1` passed. Actual Register serves all four aliases with status 206, the exact upstream path header, and body 'native audio'. Removing a production registration breaks those assertions.
Lesson: When a working registration convention already fits a component, extend that convention instead of adding another dispatch layer.

### 7. A test must fail for the contract it names

Marker: `logging_test.go:68` claimed every-path logging from one middleware call. `routing_test.go:53` bound router tests to production dependencies.
Cause: Tests observed convenient proxies for behavior rather than the promised entry-point result.
Resolution: Router tests assert supplied registrars and fallback behavior. Server tests assert exact status, Unicode body, headers, bytes, and transparent flushing. The original refactor removed router log tests but left metadata and Subsonic log assertions. The reduction on 2026-11-22 removed those remaining assertions and their capture infrastructure. Nine metadata scenarios now cover cache/session lifecycles, provider junk, empty results, and provider failures. Routing-only and key-format tests were deleted. Three metadata test satellites were consolidated into the existing main test file.
Evidence: The original refactor passed its ten contract commands and received CLEAN/GO reviews. The reduction on 2026-11-22 passed the focused stage/interceptor race suites and changed-file LSP diagnostics. `make cover` passed vet, lint with zero issues, and all 37 race-tested packages. Coverage changed from 77.7% to 77.5%. `make build` passed. Metadata tests fell from 1,805 lines across four files to 536 lines in one file. The nine surviving scenarios assert complete results, durable cache contents, errors, and session evolution. Production metadata orchestration fell from 932 to 902 lines without adding a new wrapper or public API.
Lesson: When tests repeat another layer's decisions, retain the owner tests and assert useful state across requests at the consumer boundary.

### 8. Names, file layout, and comments expose the call path

Marker: Both `handlers.go` groups, native `list.go:1`, native `query.go:12`, and `merge.go:8` identified inconsistent handler names, misleading filenames, reversed helper order, and unhelpful comments.
Cause: Names followed dialect implementation history instead of entity operations and the caller's reading order.
Resolution: Search and detail handlers use Track/Artist/Album operation names. Native list.go became search.go. Detail registrations are grouped. navWindowCount precedes navWindow. Comments describe boundaries and consequences.
Evidence: LSP renames and reference checks covered the cutover. Both owning dialect race suites passed. Full repository vet, lint, race tests, and build passed after helper reordering.
Lesson: When arranging an operation, name its entity and action consistently. Put the caller before its private helpers.

### 10. Keep marker disposition separate from implementation optimism

Marker: The review requested removal only after resolution and a permanent record for each concern.
Cause: An approved design could be mistaken for observed correctness before implementation or tests.
Resolution: The original diff and approved plan identify the marker groups above. These records attach observed proof to each resolved group. The native filter FIX/TODO, stream TODOs, and EntityFull TODO remain deferred. No RULES.md, AGENTS.md, skills, or memory changed.
Evidence: The final marker inventory retained the deferred native filters and stream notes. The helper-order and Subsonic naming markers are removed only after their records exist. Earlier foundation removals are traced retrospectively by these records rather than represented as earlier completed documentation. These records were reconciled after the final behavior verdict, including the defects discovered during review.
Lesson: When resolving a marker, record its concern, actual change, observed proof, and disposition separately. Preserve deferred or disputed work.
