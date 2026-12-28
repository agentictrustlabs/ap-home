# Faithnet subject custody · NEW-C2

Keep the D4 derivation root, issuer and subject inputs, rotation and factory
unchanged. In the Faithnet runtime, disable the generic local master flag.
The already managed relay and envelope must remain remote. The dedicated
subject derivation path requires the explicit custody backend and existing
root. It must never authorize an arbitrary local signer or envelope key.

Give every runtime derivation an audit sink. Require the estate's existing
audit chain for this path and withhold signatures on failed writes. Verify
address equivalence, missing bindings, failed persistence and generic local
signer rejection using isolated synthetic inputs. Keep other estate settings,
registration, package versions, deployments, images, routes, migrations and
storage identifiers unchanged. A failed comparison requires stopping the
change. Do not repair, regenerate or replace a binding or root.

Use the reviewed key-custody patch only. Verify the published archive and the
installed JavaScript and declarations with the included check. Exercise the
guarded deploy command with a dry run and container rollout disabled. Keep
deployment and operator verification separate from source validation.
