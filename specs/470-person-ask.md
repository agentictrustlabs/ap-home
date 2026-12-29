# Person Ask before account deployment

**Spec 470.** AP1 extends the person harness and Home interface to undeployed accounts. The table and acceptance criteria describe the broader design. The implementation scope below identifies the actions available today.

## What the person experiences

Someone signs into Home with email, Google, a passkey or an EOA. They can open Ask from Today. Their agent can use the estate's shared runtime without an account deployment, public name, personal DNS record, Agent Card or dedicated workload. The runtime and its model provider must still be available.

| What the person asks | How the agent responds | Required access |
| --- | --- | --- |
| “How should I prepare for the weekly meeting?” | Apply the active playbook to the question. Ask about missing details. | Read the verified playbook. |
| “Draft an agenda from my meeting notes.” | Read only the selected notes, then show a draft in Ask. | A separate entitlement for those notes and an allowed model route. |
| “Send that agenda to the committee.” | Identify recipients, content and the intended sender. Show a proposed send when execution is unavailable. | Sending requires an available messaging service and current authority for that sender and action, including any required confirmation. |
| “Do I have a church membership credential?” | With access to the credential index, identify a stored copy. Report verification separately. | Reading a record, verifying a credential and presenting it to a third party are separate operations. |

A **question** requests an answer. An **intent** describes a desired outcome. The same conversation may contain both. The playbook guides how to respond. An entitlement governs access to a resource. A delegation can authorize another agent or service to act within its stated limits. Neither a playbook nor a credential by itself gives the harness permission to act.

## Existing implementation

* [Regular Home](../apps/home/src/home/ensure-playbook.ts) checks the person's current assignment. Its [default mapping](../apps/home/src/home/default-archetype.ts) selects `agentic-trust/person-steward`. The [reserved editor](../apps/home/src/components/portal/AgentRecordsModel.ts) stores private playbook drafts. These are different records. A saved draft has never been approved for execution.
* [Home Ask](../apps/home/src/home/ask.ts) posts to `/a2a/harness/ask`. The [runtime](../apps/agent-runtime/src/index.ts) checks a session or an app delegation before entering the harness. The [reserved transport](../apps/home/src/home/person-request.ts) carries a host-bound cookie to the person's own A2A interactions. That cookie has no general Ask or app privileges.
* [The harness](../apps/agent-runtime/src/harness-run.ts) calls [loadPlaybookOutcome](../apps/agent-runtime/src/playbook-aliases.ts) against the agent's `archetype.assignment`. The loader checks approved definitions and adapter support. The [profile grant](470-person-profile-access.md) covers just `vault:impact-profile`. It cannot authorize reading this assignment.

## Target flow

1. Reuse the Home Ask flyout. Send the owner's message and a fresh request ID to the person's authenticated A2A endpoint. Derive the principal and addressee from the verified owner session. Reject mismatched routes, app requests, supplied plans, caller-selected keys, other agents and unrelated run references. Leave ordinary app delegation and public A2A admission unchanged.
2. Give the person service a separate grant to read the owner's active assignment. Bind it to the session, service, resource, operation and expiry. Check the account proof with ERC-6492 before deployment and ERC-1271 after deployment. Check entitlements, expiry, revocation and controller state independently. Recheck the grant at Vault. Never forward the Home cookie to a model or tool.
3. Resolve the same approved assignment as regular Home. If no assignment exists, use the approved person default through the existing loader with its verified provenance. Surface a refused or unreadable assignment. Do not substitute a draft or quietly broaden the tools. A custom draft requires explicit selection, validation and activation. Keep the previous active version until activation succeeds.
4. Feed the resolved playbook into the existing intent and reply path. Pass the message and only the data that the current caller, grant and model policy allow. Restrict both advertised tools and actual invocation. An answer must not trigger conversation storage, automation, publication, unsanctioned reads or actions through incidental harness hooks. Billing and model limits still apply. Record minimal audit metadata without raw messages, notes, credentials or proofs.
5. Return an answer, clarification or proposed action to the same session. For execution, check the exact actor, recipient, resource, operation, caveats, entitlement, delegation and any confirmation at the point of the effect. Prevent a repeated request from executing twice. Block only operations whose prerequisites are missing. Explain the missing prerequisite and preserve useful work already completed.
6. After deployment, retain the agent address, assignment and version. Use the ordinary access path with fresh checks. A prior suggestion or suspended conversation cannot become permission to execute.

## Acceptance evidence

* Two nameless agents with distinct approved assignments answer the same question differently. Swapping the address, session or assignment fails. An inactive draft has no effect.
* Test all four sign-in methods, sign-out during a turn, expired or withdrawn access, an unavailable Vault, malformed input, an unapproved playbook and instructions in a note attempting to broaden access.
* A scoped note read can help draft an agenda. Withhold note access and verify that no note reaches the model. An attempted send remains a proposal without messaging authority. A repeated approved send has one effect.
* Verify that a stored credential never becomes a presentation through Ask alone. Test that no credential is disclosed by a profile grant.
* Show the same Ask experience before and after deployment. Confirm no transaction, name claim or deployment during an undeployed turn. Measure time to first reply separately from sign-in, assignment resolution, model time and tool time.

## AP1 implementation scope

The reserved Home session exposes only `person.ask` and `person.confirm` on its own person A2A interactions. The private gate checks the authenticated enrollment and issues a per-request internal entitlement to read the owner's assignment through the private Vault binding. It never turns the profile grant into an Ask grant. Only a confirmed absence selects the approved Person Steward default. The gate can retrieve one explicitly selected note. The model receives only verified playbook guidance, the question and any selected note. Each turn stands alone. Count questions use only the requested collection index.

The first executable intents create one new Library note or Work task. Stage the exact record in encrypted storage for confirmation for at most five minutes. Pin owner, enrollment, session, request, assignment and approved definition digest. Consume once and check the current session, current playbook and ordinary owner record rules before a create-only save. Cancel discards the confirmation in Home. Refuse external actions, deployments and edits. Keep existing deployed Home behavior. This slice has one approved person definition. Multiple assignments and other tools require additional approved definitions and separate access checks.

The reserved Ask turn uses the existing orchestration loop with one advisory step and a bounded model adapter. The current AP1 route permits Gemini only. Unavailable budget, unverified assignment or unavailable owner session stops the affected operation. No generated answer can call a tool. Confirmation uses a fresh request ID. Each session permits up to twelve turn starts and confirmations per minute. Encrypted proposal storage is immutable. The five-minute limit applies to acceptance, not ciphertext retention. Closing or cancelling removes the confirmation control. No note or task appears in the collection until a successful save.
