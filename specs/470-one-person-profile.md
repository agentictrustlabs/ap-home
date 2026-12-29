# Spec 470 · One person profile in Home

The Profile page uses Home’s existing `PersonalInfoPanel` and the person’s `impact-profile` record before and after deployment. The only inputs are the existing photo, About you, first and last name, email, phone, location with precision, organization name and organization country. Email remains contact information. Saving it changes neither a sign-in factor nor the status of a credential.

## Opening and saving

Use the same profile editor and description in both account states. A reserved email or Google session opens the owner's own form without a second approval. Follow [profile access](470-person-profile-access.md) to establish the session grant in the background. Require an explicit action for device signatures and after deliberate withdrawal. A pending request never authorizes a read by itself. Access lasts up to fifteen minutes and ends with the session. A separate confirmed action ends access early, clears the visible form and refreshes the person name. A refusal, error or expired approval cannot start provisioning or a regular session. Use the reserved session's exact agent for every operation. Do not read from browser tokens, shared login cookies, the regular profile harness or Google setup.

Once access is verified, read this one record through the person's A2A adapter. Revision zero means absent. A failed or malformed read must never be mistaken for a new record. Use the revision that populated the editor on save. A missing acknowledgment or conflict preserves the draft and asks for a fresh read. Stage photo changes with the draft in reserved sessions. Leave existing deployed photo saves, app handoffs, validation, credential and session flows unchanged.

The owner chooses Save before any write. Preserve the existing location precision model, aliases, email validation and photo format. A profile write must leave other data, including attestations, intact. Only Home profile fields are editable. The record remains available after deployment and an existing grant to an app may allow it to read permitted fields. Opening or saving Profile creates no app grants.

## Earlier private records

The former separate profile document is read-only under Records. Keep the original bytes and allow an explicit unencrypted download. Retired fields stay out of the form and the reader. Do not split the old display name, reinterpret a location, clip a description or copy content automatically. The owner can review an earlier About you and choose to copy a compatible value into an empty draft field. A separate Save remains required. This supersedes the private profile editing and restore portions of [the earlier record spec](470-agent-records.md). Other collection behavior is unchanged.

## Checks

Exercise both account states with the same page. For reserved users, verify automatic email and Google access, no read before a valid grant, withdrawal, device signature refusal and retry, owner mismatch rejection, malformed response rejection, photo staging, location precision, revision conflict, legacy export and deliberate copy. Ensure unrelated access and deployment calls are absent. Test the existing deployed profile save path separately.
