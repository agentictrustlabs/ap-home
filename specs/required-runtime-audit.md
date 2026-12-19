# Required runtime audit events

Apply spec 448 rule 7 and the spec 450 audit store to the runtime's sensitive
signing, delegation and service authorization events (ARCH-H5). Await positive
durable acknowledgement before the runtime sink resolves. Require D1 success
and one changed row. Existing estates use OPS and AUDIT_CHAIN. Require a
successful chain append with explicit `stored: true`. Refuse partial chain
bindings and missing acknowledgements. Only installations configured
exclusively with the standalone audit DB use its required D1 sink. No store
means refusal for these events. Keep ordinary telemetry best effort.

Check storage failure, positive acknowledgements, incomplete bindings,
deferred telemetry, the real chain writer and delegation minting with
synthetic inputs. A caller that swallows a rejected sink write still needs
its own fix. This change makes no claim that the provider has withheld an
already generated signature or that the changes have been deployed.

Both outgoing MCP service authorization paths pass their audit sink and request
correlation identifier to the service MAC issuer. If the issuance record cannot
be stored, no request may reach the Vault, even on a cached delegation.

## Issuer evidence and signatures

ARCH-H5 covers the spec 444 issuer, including credentials issued for reader
passes and the separate wallet issuance entrypoint. Before releasing an ES256
issuance evidence token, require a stored `credential.issuance-evidence.mint`
event referencing only the digest of the signing input. Never include the
credential, token, claims, holder, signing inputs or private keys. Use the same
required store for the issuing key's `key-custody.sign` event. A public key
lookup alone requires no signing event.

Missing storage, a partial chain binding, a rejected write or a missing
acknowledgement must prevent release. Return a bounded failure. Never repeat
a mint or signature to recover a lost acknowledgement. The backend may have
performed the signature already. Test both store selection and withholding
using synthetic evidence and simulated signing services only.

## Token and vault boundaries

The runtime selects the durable audit store from the Worker bindings. A
caller cannot substitute a telemetry sink for a token mint. Scope the cached
interactions signer, its audit sink and the cached or in-flight token to
those bindings. One estate's successful signature or mint cannot satisfy
a second estate's audit requirement. Preserve the per-hop MAC audit.

Before returning a vault OAuth token, store a digest-only mint decision. For
each encrypted object read through an owner binding, store approval before
accessing the data key, including a cache hit. This covers generic, catalog
and batched records as well as existing sensitive reads. Retain the separate
sensitive-field release gate. Keep record references, key versions, data,
tokens and signatures out of the new events. A missing, failed or uncounted
write prevents release. Simulate independent stores, missing acknowledgements
and a warm cache in offline tests. No application-level audit can attest that
an upstream service discarded an already generated result.
