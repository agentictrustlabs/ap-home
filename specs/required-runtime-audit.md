# Required runtime audit events

Apply spec 448 rule 7 and the spec 450 audit store to the runtime's sensitive
signing, delegation and service authorization events (ARCH-H5). Await positive
durable acknowledgement before the runtime sink resolves. Require D1 success
and one changed row. Existing estates use OPS and AUDIT_CHAIN. Refuse a
partial chain binding or a failed append. Only installations configured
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
