# Home plan binding and durable step accounting

For Core spec 448 rule 4 and A1202-H-4, mint a root mandate only for a
checked plan. Both Home signing paths require a string digest of exactly
32 bytes and a configured, nonzero digest binding enforcer. The runtime
requires the same plan and refuses a different argument or step count.

The principal lookup and required audit wrappers around the runtime
verifier must retain the mandate-use ledger's `begin`, `complete` and
`release` operations. Require all three before running the loop. A
successful claim permits re-verification by the same run. Each attempt
still needs the step's slot in the root principal's task object. A completed
slot prevents a repeated invocation even if no result was checkpointed.
An unanswered start cannot authorize an invocation. A known pre-effect
refusal releases the attempt for a later retry by its holder.

Test the actual host loop, Home caveat builder and internal task routes
with synthetic records, simulated chain observations and in-memory storage.
Deployment verification must separately confirm deployed versions, durable
object routing and persistence, and the operational handling of uncertain
effects. This check does not establish recovery across provider failures.
