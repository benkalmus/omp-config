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

You want concrete code early. When the lesson discussion went abstract, you asked for small snippets you could inspect and critique. The prose was useful for naming and framing, 
not for deciding.                                                                                                                                                                 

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
