# 470 · Home before account deployment

A person can open Today with their existing private AP1 session at the usual Home URL.
A reserved address identifies the person agent. The account can remain undeployed for
ordinary personal work. The lifecycle is continuous across deployment.

## Routing and access

* A successful private connection opens Today. Direct private sign-in also supports
  returning to Home. Use the private session cookie only on the server. Its presence
  selects the presentation, while a current summary must succeed before showing data.
  Expired sessions must return to sign-in without requesting provisioning.
* Share the Home navigation, responsive layout and existing URLs. Keep the regular
  session provider, agent switching, background provisioning, issuer calls and app
  approvals outside this session. Never convert the cookie into a general bearer.
* Load only the profile and personal preferences at entry. Each collection loads on
  demand through the owner-bound commands in 470-private-home-records. Show unknown
  state on failure and reject malformed or mismatched responses. Keep private values
  out of URLs, browser persistence, application logs and third-party services.
* Provide profile, contacts, library notes, tasks, memories, playbook drafts, a
  credential library, settings and title search. Distinguish stored evidence, local
  review and verification. Use explicit approval for the existing one-read display
  name grant. Viewing, editing and storing records never grants another agent access.
* Show identity, sign-in method, address and account DIDs. Require separate
  confirmation for deployment. Require deployment for custody changes. Keep actions
  that require normal Home services unavailable here. Provide read-only access to
  the same agent's personal records after explicit deployment through a fresh,
  custody-grade deployed session and the private archive gate.

## Release checks

Exercise new and returning email sign-in, refresh, navigation, save/read/edit/delete,
isolation, sign-out and blocked actions. Check that ordinary sessions still mount the
regular portal, and that browsing with a reserved agent never invokes deployment.
Check that archive requests reject writes, unconfirmed sessions and other owners.
