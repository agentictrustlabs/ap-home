# Faithnet subject custody · NEW-C2

Apply the local operator restrictions from d553419a to the Foundation release
without replacing the release's session, enrollment and continuity checks.
The operator branch and release share the same key-custody patch and review
revision. Check the full release dependency set with the release verifier.

Keep the original subject derivation root, issuer, subject, rotation, account
factory, registration and storage bindings. Require managed envelope and
relay providers. The general signer and local envelope remain disabled.
Spec 441 §7.1 treats a missing local master override on a managed deployment
as false. Faithnet keeps that omission to conserve text bindings. Every
other declared estate uses an explicit false value. An explicit disabled
master and local subject backend must apply the same production guards even
without a stage string.

Require the runtime's audit chain and internal marker before each scoped
subject derivation, including address resolution. A standalone database is
insufficient for this operation. Release no signature on a missing storage
acknowledgement. Use synthetic test subjects to verify identity continuity
at multiple rotations, broad signer denial, managed provider requirements
and a failed store. Keep live provisioning, deployment, root changes and
operator approval separate from this source merge.
