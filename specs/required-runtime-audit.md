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
