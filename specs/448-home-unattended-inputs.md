# Home unattended input handling

Core spec 448 rule 5 and A1202-H-5 apply before planning and at every checkpoint.
The person who declared a routine owns the instruction. Mail, calendar entries,
events, webhooks and incoming messages are third-party data. Keep them in a marked
context entry. Check supplied intents too. Treat a channel mention, an outside
agent's message and the text of an assigned plan step as relayed words.

Keep the marked intent with a parked trigger. Restore its original metadata when
a steward or thread continues it. Legacy triggers missing the original context
are treated conservatively as relayed. A later prompt or authority request must
retain evidence of earlier third-party input. Keep external answers in supplied
data. Do not interpolate peer text or field names into composer instructions.
A peer answer without a plan cannot start a new plan.

The authenticated caller, plan verification and approval rules remain separate.
Preserve existing signed fields on a correctly marked handoff. A newly required
mark can change an old intent digest. Re-authorize that run through the ordinary
mandate flow. No permission follows from provenance or a checkpoint.

Test with local adapters, deterministic plans and in-memory checkpoints. Include
clean scheduled work and a direct request as controls. No live connector access.
