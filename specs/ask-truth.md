# Home Ask incident checks

Specs 358, 370, 371 and 445 EVAL-13 apply to the nine Home incident questions.
Keep each question, its persona and its independent reference check. Use direct
Home wire fields and local assertions specific to those incidents. The script
must run without a separate scoring package.

Every request to the Ask endpoint carries an evaluation marker, a write hold
and the live-test provider list. A response must acknowledge the hold for the
same run. No signature, approval, mandate, delegation or follow-up is sent.
Require a successful held read before any payment question. Stop issuing Ask
requests if the server does not acknowledge the hold. A missing reference,
failed request or invalid count fails the check. A measured zero is distinct
from missing data.

Use the public directory's fixed `/facets` read for organization counts on
both SQL and graph estates. Only a successful, well-formed facet inventory
can establish an empty kind. Compare the reference to `list_agents_by_kind`
evidence. Graph queries are optional and must stay disabled unless an
operator explicitly enables them on a graph estate.

The pinned context package at 0.0.0-alpha.32 predates the fixed listing.
While this pin remains, the Home runtime supplies the public directory
binding over the existing discovery transport. Filter by kind, declared
agent type or suffix. Forward only those fields and a bounded page size.
Distinguish a failed read, an empty listing and a truncated page. Prefer
the package binding once the package exports this tool.

The nightly task consumes standard output and the process status. Limit the
report to fixed case identifiers, local failure codes and totals. Do not print
questions, contact details, addresses, answers, evidence, prompts, credentials
or provider errors. Exit unsuccessfully for any incomplete or failed case.

Use `node --import tsx --test scripts/ask-truth.test.mts` for offline tests.
The existing `pnpm check:ask-truth` command contacts the configured demonstration
estate and its directory. Run it only in an authorized demo environment. Demo
sign-in can establish session state. The runtime hold applies to Ask writes.
