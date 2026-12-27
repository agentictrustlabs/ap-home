# When the status list watch goes red

Every credential points to two public lists: revoked and suspended. A list is valid for 48 hours and is published every hour. If publishing stops, credentials keep working until the last list expires, then **all of them fail at once**. The watch runs every 3 hours and gives warning.

Run it yourself: `node scripts/status-list-watch.mjs`. It needs no secrets. Issuers are listed in `scripts/status-lists.json`.

| It says | Meaning | First thing to do |
| --- | --- | --- |
| `publication_stopped` | The list is good but more than 3 hours old | Read the issuer's status (below) and look at `clock.refusals` and `clock.lastError` |
| `expires_soon` | Less than 24 hours left | The same, now urgent |
| `expired` | Every credential from this issuer is failing | The same. Tell the people who rely on them |
| `unreadable` | The site or the DID document did not answer | Open the address in the message. Check the Home or names Worker |
| `bad_signature`, `key_not_listed`, `wrong_issuer`, `wrong_list` | The list is not what the issuer signed | Treat it as a security incident. Do not republish until you know why |

**Reading an estate issuer's status.** The vault's operator call returns `clock` (last tick, last publication, last independent observation, and refusals counted by reason) and `lists`. It needs the estate's operator token and is not public.

**Common refusals.** `not_final` and `*_no_verified_head` mean a chain's final block could not be confirmed; the clock tries again within two minutes. `estate_publication_refused` means the approver or its evidence said no. A count that keeps growing is the problem, not a single one.

Never edit a list by hand and never extend its dates. A list is signed only after its change is final and independently observed.
