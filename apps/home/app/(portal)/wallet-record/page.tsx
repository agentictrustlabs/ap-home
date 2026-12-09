"use client";
import { useEffect, useState } from "react";
import { useSession } from "../../../src/context/session";
import { whitelabel } from "../../../src/whitelabel/config";
import {
  authorizeIssuer,
  prepareIssuerCeremony,
} from "../../../src/lib/myorgwallet-workspace";
import {
  activateInboxDeliveryIfNeeded,
  resolveVia,
  signHashFor,
} from "../../../src/home/onboarding";
import { SectionShell } from "../../../src/components/portal/SectionShell";
import {
  WALLET_ISSUER,
  issueWalletCredential,
  listWalletCredentials,
  listHolderCredentialReferences,
  walletCredentialType,
  organizationDeliveryEnabled,
  parseWalletIntent,
  publishWalletAttestation,
  readHolderPackage,
  signWalletPackage,
  type WalletIntent,
} from "../../../src/lib/myorgwallet-record";

const titles = {
  "authorize-workspace":
    "Authorize the MyOrgWallet workspace to issue credentials",
  browse: "Find an earlier organization credential",
  personal: "Your personal credentials",
  linkedin: "Connect LinkedIn for your personal badge",
  google: "Connect Google for your personal badge",
  email: "Verify an email address for your personal credential",
  issue: "Create a private credential",
  import: "Save a signed credential",
  publish: "Publish a public attestation",
  "issuer-review": "Approve issuance as myorgwallet-app.org",
};
const walletOrigins = (
  whitelabel.relyingApps.find((a) => a.client_id === "myorgwallet")
    ?.redirect_uris ?? []
).map((uri) => new URL(uri).origin);
const walletKey = "myorgwallet:origin";
/** The registered MyOrgWallet origin that opened this request (kept across identity-provider redirects in this tab). */
function walletOrigin(): string | undefined {
  if (typeof window === "undefined") return walletOrigins[0];
  const requested = new URLSearchParams(location.hash.slice(1)).get("wallet");
  if (requested && walletOrigins.includes(requested))
    sessionStorage.setItem(walletKey, requested);
  const kept = sessionStorage.getItem(walletKey);
  return kept && walletOrigins.includes(kept) ? kept : walletOrigins[0];
}
const walletPage = () => new URL("/records", walletOrigin());
function returnToWallet(p: WalletIntent, value: object) {
  const back = walletPage();
  back.hash = new URLSearchParams({
    walletResult: JSON.stringify({
      ...value,
      state: p.state,
      scope: p.holderOrg ? "organization" : "personal",
      ...(p.holderOrg && { organization: p.holderOrg }),
      issuer: "myorgwallet",
    }),
  }).toString();
  location.replace(back.href);
}
const badgeName = {
  linkedin: "LinkedIn",
  google: "Google",
  email: "email",
} as const;
type BadgeAction = keyof typeof badgeName;
const isBadge = (action: string): action is BadgeAction => action in badgeName;
function saveBadge(
  token: string,
  via: ReturnType<typeof resolveVia>,
  intent: WalletIntent,
  current = () => true,
) {
  // A second tab waits for the first save. Issuance then checks the vault for this request's receipt.
  return navigator.locks.request("account-badge:" + intent.state, () =>
    current() ? issueWalletCredential(token, via, intent) : undefined,
  );
}
/** Home's badge endpoint for one action: LinkedIn keeps its own routes. */
function badgeCall(
  action: BadgeAction,
  token: string,
  state: string,
  step: "start" | "review" | "send" | "verify",
  extra: Record<string, string> = {},
) {
  const linkedin = action === "linkedin";
  return fetch(
    linkedin
      ? step === "review"
        ? "/connect/linkedin"
        : "/oidc/linkedin/start"
      : "/connect/account-badge",
    {
      method: "POST",
      cache: "no-store",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        state,
        ...(linkedin
          ? step === "review" && { action: "review" }
          : { provider: action, action: step }),
        ...extra,
      }),
    },
  );
}
const providerPage = {
  linkedin: ["https://www.linkedin.com", "/oauth/v2/authorization"],
  google: ["https://accounts.google.com", "/o/oauth2/v2/auth"],
} as const;
export default function WalletRecord() {
  const { session, agentAddress, profile } = useSession();
  const [request, setRequest] = useState<WalletIntent>();
  const [error, setError] = useState("");
  useEffect(() => {
    const read = () => {
      try {
        const raw = new URLSearchParams(location.hash.slice(1)).get("request");
        if (!walletOrigin() || !raw || raw.length > 80000)
          throw Error("Open a record from MyOrgWallet.");
        setRequest(parseWalletIntent(raw));
        setError("");
      } catch (e) {
        setRequest(undefined);
        setError((e as Error).message);
      }
    };
    read();
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  return (
    <SectionShell
      title={
        request?.holderOrg && request.action === "personal"
          ? "Organization credentials"
          : request
            ? titles[request.action]
            : "MyOrgWallet records"
      }
      description="Requested by MyOrgWallet"
    >
      {error && <p role="alert">{error}</p>}
      {request &&
        (!session ||
        !agentAddress ||
        (request.action !== "issuer-review" &&
          request.person.toLowerCase() !== agentAddress.toLowerCase()) ? (
          <p>Sign in to the FaithNet Home identity for this request.</p>
        ) : (
          <Review
            key={[
              request.state,
              request.action,
              request.holderOrg,
              request.hash,
              request.validFrom,
              agentAddress,
              session.token,
            ].join("/")}
            p={request}
            token={session.token}
            via={resolveVia(profile?.credential, session.via)}
            onReissue={setRequest}
          />
        ))}
      {walletOrigins.length > 0 &&
        (!request ||
          !session ||
          request.person.toLowerCase() !== agentAddress?.toLowerCase() ||
          !["issue", "linkedin", "google", "email", "publish"].includes(
            request.action,
          )) && (
          <p>
            <a href={walletPage().href}>
              Return to MyOrgWallet
            </a>
          </p>
        )}
    </SectionShell>
  );
}
function Review({
  p,
  token,
  via,
  onReissue,
}: {
  p: WalletIntent;
  token: string;
  via: ReturnType<typeof resolveVia>;
  onReissue: (p: WalletIntent) => void;
}) {
  const recordAction = p.action === "issue" || p.action === "publish";
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retryBadge, setRetryBadge] = useState<WalletIntent>();
  const [needsDelivery, setNeedsDelivery] = useState(false);
  const [check, retryCheck] = useState(0);
  const [verified, setVerified] = useState(0);
  const [steward, setSteward] = useState(false);
  const [facet, setFacet] =
    useState<Awaited<ReturnType<typeof prepareIssuerCeremony>>>();
  const [anchor, setAnchor] = useState("");
  const [error, setError] = useState("");
  const [badgeUnavailable, setBadgeUnavailable] = useState(false);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [legacy, setLegacy] = useState<
    Awaited<ReturnType<typeof listWalletCredentials>>
  >([]);
  const [personal, setPersonal] = useState<
    Awaited<ReturnType<typeof listHolderCredentialReferences>>
  >([]);
  const [doc, setDoc] = useState(p.document);
  const [download, setDownload] = useState("");
  useEffect(() => {
    let active = true;
    async function load() {
      setRetryBadge(undefined);
      setReady(false);
      setError("");
      setBadgeUnavailable(false);
      setNeedsDelivery(false);
      if (isBadge(p.action)) {
        const name = badgeName[p.action];
        if (!check && p.outcome === "cancelled")
          throw Error(name + " sign-in was cancelled.");
        if (!check && p.outcome === "failed")
          throw Error("Home could not verify the response from " + name + ".");
        const review = p.outcome === "ready" || verified > 0;
        // An email badge waits for the address and code before Home has anything to review.
        if (p.action === "email" && !review) {
          if (active) setReady(true);
          return;
        }
        const response = await badgeCall(
          p.action,
          token,
          p.state,
          review ? "review" : "start",
        );
        const result = await response.json();
        if (!response.ok) {
          if (active)
            setBadgeUnavailable(/_unconfigured$/.test(result.code ?? ""));
          throw Error(result.error || "Home could not connect " + name + ".");
        }
        if (!active) return;
        if (review) {
          if (
            result.draft?.type !==
              (p.action === "email"
                ? "EmailCredential"
                : "SocialAccountCredential") ||
            result.draft.claims?.requestId !== p.state ||
            result.draft.claims?.connectedBy !== p.person.toLowerCase() ||
            !result.draft.claims?.homeProof
          )
            throw Error("The " + name + " result does not match this request.");
          const intent = parseWalletIntent(
            JSON.stringify({
              action: "issue",
              person: p.person,
              state: p.state,
              type: result.draft.type,
              validFrom: result.draft.validFrom,
              statement: result.draft.statement,
              claims: result.draft.claims,
            }),
          );
          if (result.walletApproved !== true || !navigator.locks) {
            onReissue(intent);
            return;
          }
          setBusy(true);
          try {
            const result = await saveBadge(token, via, intent, () => active);
            if (active && result)
              returnToWallet(p, { ...result, type: intent.type });
          } catch (err) {
            if (active) setRetryBadge(intent);
            throw err;
          } finally {
            if (active) setBusy(false);
          }
        } else if (p.action !== "email") {
          const url = new URL(result.url);
          const [origin, path] = providerPage[p.action];
          if (url.origin !== origin || url.pathname !== path)
            throw Error("Home returned an invalid " + name + " destination.");
          location.replace(url.href);
        }
        return;
      }
      if (p.holderOrg || ["issuer-review", "browse"].includes(p.action)) {
        const response = await fetch(
          "/connect/related-orgs?view=governing-organizations",
          { cache: "no-store", headers: { authorization: "Bearer " + token } },
        );
        const result = await response.json();
        if (!response.ok || !Array.isArray(result.orgs))
          throw Error(
            "Home could not check issuer stewardship. Reopen this review to retry.",
          );
        const target =
          p.holderOrg ?? (p.action === "browse" ? p.org : WALLET_ISSUER);
        const canSign = result.orgs.some(
          (o: { orgAgent: string; relationship: string }) =>
            o.orgAgent?.toLowerCase() === target.toLowerCase() &&
            o.relationship === "steward",
        );
        if (!canSign)
          throw Error(
            "A steward of " +
              (p.holderOrg || p.action === "browse"
                ? "this organization"
                : "myorgwallet-app.org") +
              " must open this review.",
          );
        if (active) setSteward(canSign);
      }
      const missingDelivery =
        p.holderOrg && !(await organizationDeliveryEnabled(p.holderOrg));
      if (missingDelivery) {
        if (active) setNeedsDelivery(true);
        if (!recordAction) return;
      }
      if (p.action === "authorize-workspace") {
        const config = await prepareIssuerCeremony();
        if (active) setFacet(config);
      }
      if (p.action === "issue") {
        const r = await fetch("/wallet-issuer/status", {
          cache: "no-store",
          credentials: "omit",
        });
        const v = await r.json();
        if (!r.ok || !v.ready)
          throw Error(
            v.message || "The workspace cannot sign credentials yet.",
          );
      }
      if (p.action === "browse") {
        const rows = await listWalletCredentials(token, p);
        if (active) setLegacy(rows);
      }
      if (p.action === "personal") {
        const rows = await listHolderCredentialReferences(
          token,
          p.person,
          p.holderOrg,
        );
        if (active) setPersonal(rows);
      }
      if (p.action === "publish" && !missingDelivery) {
        const bundle = await readHolderPackage(
          token,
          p.person,
          p.hash!,
          p.holderOrg,
        );
        if (active) setDoc(bundle.document);
      }
      if (active) setReady(true);
    }
    load().catch((e) => {
      if (active) setError(e.message);
    });
    return () => {
      active = false;
    };
  }, [p, token, via, check, verified, recordAction, onReissue]);
  useEffect(
    () => () => {
      if (download) URL.revokeObjectURL(download);
    },
    [download],
  );
  async function resumeBadge() {
    if (!retryBadge || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await saveBadge(token, via, retryBadge);
      if (result) returnToWallet(p, { ...result, type: retryBadge.type });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function emailStep() {
    if (busy || p.action !== "email") return;
    setBusy(true);
    setError("");
    try {
      const response = await badgeCall(
        "email",
        token,
        p.state,
        codeSent ? "verify" : "send",
        codeSent ? { code } : { email },
      );
      const result = await response.json();
      if (!response.ok)
        throw Error(result.error || "Home could not verify the address.");
      if (!codeSent) {
        setCodeSent(true);
        if (result.devCode) setCode(result.devCode);
        return;
      }
      setVerified((n) => n + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function grantVaultAccess() {
    if (!p.holderOrg || !steward)
      throw Error("An organization steward must approve vault access.");
    const result = await activateInboxDeliveryIfNeeded(p.holderOrg, via, {
      token,
    });
    if (!result.ok) throw Error(result.error);
    if (!(await organizationDeliveryEnabled(p.holderOrg))) {
      throw Error(
        "FaithNet could not confirm the organization’s delivery grant.",
      );
    }
  }
  async function authorizeVault() {
    if (!needsDelivery || busy) return;
    setBusy(true);
    setError("");
    try {
      await grantVaultAccess();
      retryCheck((n) => n + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function approve() {
    if (!ready || busy) return;
    setBusy(true);
    setError("");
    try {
      if (p.action === "issuer-review") {
        if (!steward)
          throw Error("The issuer steward must approve this credential.");
        const bundle = await signWalletPackage(token, via, p);
        setDownload(
          URL.createObjectURL(
            new Blob([JSON.stringify(bundle)], { type: "application/json" }),
          ),
        );
        return;
      }
      if (p.action === "authorize-workspace") {
        if (!facet)
          throw Error(
            "An issuer custodian must approve the workspace signing key.",
          );
        setAnchor(
          await authorizeIssuer(
            facet,
            await signHashFor(via, WALLET_ISSUER, { token }),
          ),
        );
        return;
      }
      if (p.action === "personal") {
        returnToWallet(p, { references: personal });
        return;
      }
      if (needsDelivery && recordAction) {
        await grantVaultAccess();
        setNeedsDelivery(false);
      }
      const r =
        p.action === "publish"
          ? await publishWalletAttestation(token, via, p)
          : await issueWalletCredential(token, via, p);
      returnToWallet(p, {
        type: walletCredentialType(doc?.type.at(-1) || p.type),
        ...r,
      });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const claims = (doc?.credentialSubject.claims || p.claims || {}) as Record<
    string,
    unknown
  >;
  return (
    <>
      <p>Individual · {p.person}</p>
      {p.holderOrg && <p>Organization subject and vault · {p.holderOrg}</p>}
      {error && <p role="alert">{error}</p>}
      {needsDelivery && (
        <section aria-label="Organization vault access">
          <p>
            This approval also grants FaithNet’s delivery service access to the
            organization vault for one year. It can read and write library and
            invitation records and deliver inbox and direct messages.
          </p>
          {!recordAction && (
            <button className="btn" disabled={busy} onClick={authorizeVault}>
              {busy
                ? "Authorizing vault access…"
                : "Authorize organization vault access"}
            </button>
          )}
        </section>
      )}
      {retryBadge && !busy && (
        <button className="btn" onClick={resumeBadge}>
          Finish saving my {isBadge(p.action) ? badgeName[p.action] : ""}{" "}
          {p.action === "email" ? "credential" : "badge"}
        </button>
      )}
      {!ready &&
        !(retryBadge && !busy) &&
        !badgeUnavailable &&
        (!needsDelivery || recordAction) &&
        (error ? (
          <button className="btn" onClick={() => retryCheck((n) => n + 1)}>
            {(p.action === "linkedin" || p.action === "google") &&
            p.outcome !== "ready"
              ? "Connect " + badgeName[p.action] + " again"
              : "Retry check"}
          </button>
        ) : (
          <p role="status">
            {busy && isBadge(p.action)
              ? "Saving your " +
                badgeName[p.action] +
                (p.action === "email" ? " credential" : " badge") +
                " in your personal vault…"
              : "Checking with FaithNet…"}
          </p>
        ))}
      {p.action === "email" && ready && !verified && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void emailStep();
          }}
        >
          <label>
            Email address
            <input
              type="email"
              autoComplete="email"
              required
              disabled={busy || codeSent}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </label>
          {codeSent && (
            <label>
              6-digit code sent to {email}
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="\d{6}"
                required
                disabled={busy}
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </label>
          )}
          <button className="btn" disabled={busy}>
            {busy
              ? codeSent
                ? "Verifying…"
                : "Sending…"
              : codeSent
                ? "Verify and save my email credential"
                : "Send a code"}
          </button>
          {codeSent && (
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() => {
                setCodeSent(false);
                setCode("");
              }}
            >
              Use a different address
            </button>
          )}
        </form>
      )}
      {isBadge(p.action) ? (
        <button
          disabled={busy}
          className="btn ghost"
          onClick={() => {
            const back = walletPage();
            back.hash = new URLSearchParams({
              walletCancelled: p.state,
            }).toString();
            location.replace(back.href);
          }}
        >
          {badgeUnavailable ? "Return to MyOrgWallet" : "Cancel"}
        </button>
      ) : p.action === "authorize-workspace" ? (
        <>
          <p>
            myorgwallet-app.org authorizes the dedicated key held by
            myorgwallet-app.workspace to sign credentials containing
            holder-provided statements.
          </p>
          {facet && (
            <>
              <p>Signing key · {facet.keyId}</p>
              <p>Credential type · {facet.credentialTypes?.join(", ")}</p>
              <p>Expires · {facet.validUntil}</p>
            </>
          )}
          {anchor ? (
            <p role="status">Registered on FaithNet · {anchor}</p>
          ) : (
            <button className="btn" disabled={!ready || busy} onClick={approve}>
              Authorize workspace signing
            </button>
          )}
        </>
      ) : p.action === "browse" ? (
        <>
          <p>Earlier organization vault · {p.org}</p>
          {ready && !legacy.length && (
            <p>No matching signed credentials in this organization vault.</p>
          )}
          {legacy.map((r) => (
            <article key={r.hash}>
              <h3>{r.type}</h3>
              <p>{r.statement}</p>
              <p>
                Original issuer · {r.issuer === "personal" ? p.person : p.org}
              </p>
              <button
                className="btn"
                onClick={() => {
                  try {
                    onReissue(
                      parseWalletIntent(
                        JSON.stringify({
                          ...p,
                          action: "issue",
                          org: WALLET_ISSUER,
                          type: r.type,
                          statement: r.statement,
                          claims: r.claims,
                          validFrom: new Date().toISOString(),
                        }),
                      ),
                    );
                  } catch (e) {
                    setError((e as Error).message);
                  }
                }}
              >
                Reissue to my personal vault
              </button>
            </article>
          ))}
        </>
      ) : p.action === "personal" ? (
        <>
          {ready && (
            <>
              <p>
                {personal.length} verified MyOrgWallet credentials in{" "}
                {p.holderOrg ? "the organization vault" : "your personal vault"}
                .
              </p>
              {personal.map((r) => (
                <p key={r.hash}>
                  {r.type} · {r.hash}
                </p>
              ))}
              <button className="btn" onClick={approve}>
                Show {p.holderOrg ? "organization" : "personal"} credentials in
                MyOrgWallet
              </button>
            </>
          )}
        </>
      ) : (
        <>
          <p>Credential issuer · myorgwallet-app.org · {WALLET_ISSUER}</p>
          <p>{doc?.type.at(-1) || p.publicationType || p.type}</p>
          <p>{String(doc?.credentialSubject.statement || p.statement || "")}</p>
          {Object.entries(claims)
            .filter(
              ([k]) =>
                !(claims.homeProof && ["homeProof", "requestId"].includes(k)),
            )
            .map(([k, v]) => (
              <p key={k}>
                {k} · {String(v)}
              </p>
            ))}
          {p.action === "publish" ? (
            <>
              <p>
                {p.holderOrg ? "The organization agent" : "Your personal agent"}{" "}
                will publish this credential’s hash and type to FaithNet.{" "}
                {p.holderOrg ? "The organization" : "Your smart account"} will
                be the public attestor and subject. Your statement stays
                private.
              </p>
              <p>Credential hash · {p.hash}</p>
            </>
          ) : p.action === "issuer-review" ? (
            <p>
              Review the statement and individual above. Download the signed
              credential and return it privately to that person.
            </p>
          ) : p.action === "issue" ? (
            <p>
              {p.holderOrg
                ? "The organization smart account"
                : "Your personal account"}{" "}
              approves this statement. Home sends the request to the
              myorgwallet-app.workspace A2A endpoint, where the workspace signs
              the credential as myorgwallet-app.org. Home verifies and saves it
              in{" "}
              {p.holderOrg ? "the organization vault" : "your personal vault"}.
            </p>
          ) : (
            <p>
              FaithNet Home will verify the issuer signature and save the
              credential in your personal vault. You can publish an attestation
              from MyOrgWallet after saving.
            </p>
          )}
          <button
            className="btn"
            disabled={!ready || busy || !!download}
            onClick={approve}
          >
            {busy
              ? "Waiting for FaithNet…"
              : p.action === "publish"
                ? needsDelivery
                  ? "Authorize vault access and publish attestation"
                  : "Approve and publish attestation"
                : p.action === "import"
                  ? "Verify and save in my personal vault"
                  : p.action === "issuer-review"
                    ? "Approve and sign credential"
                    : needsDelivery
                      ? "Authorize vault access and create credential"
                      : "Approve and create credential"}
          </button>
          {recordAction && (
            <button
              className="btn ghost"
              disabled={busy}
              onClick={() => {
                const back = walletPage();
                back.hash = new URLSearchParams({
                  walletCancelled: p.state,
                }).toString();
                location.replace(back.href);
              }}
            >
              Cancel
            </button>
          )}
          {download && (
            <p>
              <a href={download} download="myorgwallet-signed-credential.json">
                Download issuer-signed credential
              </a>
            </p>
          )}
        </>
      )}
    </>
  );
}
