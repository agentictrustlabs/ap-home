# Spec 470 · A private agent’s records in Home

The authenticated owner can work with contacts, library notes, tasks, personal memory and playbook drafts before account deployment. Each page reads through the same-agent record service. Each view starts clean when the agent or collection changes. The page must distinguish an empty collection from a failed or partial read. Do not start a normal session, deploy, issue a credential, notify a contact or invoke a workload.

## Fields and actions

An ordinary contact has a name and contact details. A library note contains a title, text and optional tags. A task records an action, completion, details and an optional local calendar date. Memory stores a topic, context and something to remember. A playbook contains a goal, instructions and limits for future use. Saving a draft assigns no public name, verification, relationship, grant, assistant behavior or scheduled action.

The [shared person profile](470-one-person-profile.md) now uses the same editor and vault record across deployment. Earlier private profile documents are read-only and exportable. A person can choose to copy a compatible About you into an empty draft, then review and save separately.

Only load details on selection, except where task dates and completion are needed for the overview. Search titles locally. An explicit save uses revision zero on creation or the version read by the editor on update. Require confirmation before deletion. Never retry writes automatically. On conflict or an uncertain outcome keep the draft available, offer a fresh read and make no success claim. Limit titles to 120 characters and bodies to 32 KiB of UTF-8 after serialization. At most 50 records per editable collection. Keep drafts in page memory only.

## Private copies and continuity

A saved body is a JSON object with a version, its kind and a fixed set of typed fields. Read either earlier profile body format, including version 2 with location and about. Other collections and the backup envelope stay at version 1. Keep populated retired fields in the private record and its explicit backup without displaying them in the editor, details or archive. No sign-in migration or automatic rewrite. Download only the selected collection after intentional disclosure of the unencrypted file. Include chain, owner, kind, version, export time and each original record with its revision. Require a complete, consistent read before download. Do not include session data, grants or credential material.

Restoring a copy is a separate action for editable collections. Check the format, byte limit, kind, chain, current agent, field values, unique IDs and available capacity before writing. Show the proposed additions and require explicit approval. Existing IDs stay untouched. Restore missing content under fresh identifiers because deletion permanently retires the old IDs. Skip exact duplicates. On interruption report the confirmed count and re-read before retry. Setup makes no promise to copy data into full Home. A read-only view permits searches, viewing and export while suppressing writes. Verify local behavior with a disposable record service and a real browser on mobile and desktop.
