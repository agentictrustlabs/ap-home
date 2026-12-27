# A new estate, end to end

`claim-name.spec.ts` proves a freshly built estate works for a person: one of the demo people its one-click build made
signs in to its live Home and claims a `.me` name on AP Commons that the estate pays for.

The estate must have been requested with a paying rule for its demo people and approved by the federation:

```
ap-studio estate request --town <town> --name "<name>" --rule demo-person:20:naming --limit 100
ap-studio federation approve <estate> --allocate 1000 --run      # trusts its naming gate on AP Commons, allocates APrim
ESTATE_HOME=https://<estate>-home.vercel.app npx playwright test -c tests/e2e-new-estate/playwright.config.ts
```

The `demo-person` badge is honoured only by a Home running demo people (a development estate): a production Home pays
nobody under it.

A passing run prints `claimed <label>.me for <person>`. With `E2E_CLAIMED_FILE=<path>` it also writes the name to that
file: the name the gate fixture (`FIXTURE_JSON` `names`) gives as that person's agent.
