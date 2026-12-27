"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  issueValidatedRegistration,
  issueWalletCredential,
  listWalletCredentials,
  organizationReceives,
  listHolderCredentialReferences,
  walletCredentialType,
  organizationDeliveryEnabled,
  parseWalletIntent,
  publishWalletAttestation,
  readHolderPackage,
  signWalletPackage,
  type WalletIntent,
} from "../../../src/lib/myorgwallet-record";
import { profileForConnect } from "../../../src/lib/connect-profile-name";

const titles = {
  "authorize-workspace":
    "Authorize the MyOrgWallet workspace to issue credentials",
  browse: "Find an earlier organization credential",
  personal: "Your personal credentials",
  signin: "Add the badge for how you signed in",
  linkedin: "Add your LinkedIn badge",
  google: "Add your Google badge",
  email: "Add your email badge",
  phone: "Add your phone badge",
  issue: "Create a private credential",
  import: "Save a signed credential",
  publish: "Publish a public attestation",
  "issuer-review": "Approve issuance as myorgwallet-app.org",
  validate: "Validate an organization’s registration",
};
// The apps that may ask here, by registered origin: MyOrgWallet itself, and apps that ask for its badges.
const requesters = new Map(
  whitelabel.relyingApps
    .filter((a) => a.walletRecordConfig)
    .flatMap((a) =>
      a.redirect_uris.map(
        (uri) =>
          [
            new URL(uri).origin,
            { name: a.name ?? a.client_id, ...a.walletRecordConfig! },
          ] as const,
      ),
    ),
);
const walletOrigins = [...requesters.keys()];
const walletKey = "myorgwallet:origin";
/** The registered origin that opened this request (kept across identity-provider redirects in this tab). */
function walletOrigin(): string | undefined {
  if (typeof window === "undefined") return walletOrigins[0];
  const requested = new URLSearchParams(location.hash.slice(1)).get("wallet");
  if (requested && walletOrigins.includes(requested))
    sessionStorage.setItem(walletKey, requested);
  const kept = sessionStorage.getItem(walletKey);
  return kept && walletOrigins.includes(kept) ? kept : walletOrigins[0];
}
const requester = () => requesters.get(walletOrigin() ?? "");
const requesterName = () => requester()?.name ?? "MyOrgWallet";
const walletPage = () =>
  new URL(requester()?.returnPath ?? "/records", walletOrigin());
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
  phone: "phone",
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
  const save = () =>
    current() ? issueWalletCredential(token, via, intent) : undefined;
  return navigator.locks
    ? navigator.locks.request("account-badge:" + intent.state, save)
    : save();
}
/** Home's badge endpoint for one action: LinkedIn keeps its own routes. */
function badgeCall(
  action: BadgeAction,
  token: string,
  state: string,
  step: "start" | "review",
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
          ? step === "review"
            ? { action: "review" }
            : { reuseVerified: true }
          : { provider: action, action: step }),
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
        const intent = parseWalletIntent(raw);
        // A badges-only app asks for one credential for an organization, or for a validation of one, and nothing else.
        // It may also ask for the person's own badge for how they signed in, which Home alone decides.
        if (requester()?.badgesOnly && !(intent.holderOrg ? ["issue", "validate"].includes(intent.action) : ["signin", "email", "phone", "google", "linkedin"].includes(intent.action)))
          throw Error(requesterName() + " can only ask for an organization badge or your sign-in badge.");
        setRequest(intent);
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
      description={"Requested by " + requesterName()}
    >
      {error && <p role="alert">{error}</p>}
      {request &&
        (!session ||
        !agentAddress ||
        (request.action !== "issuer-review" &&
          request.person.toLowerCase() !== agentAddress.toLowerCase()) ? (
          <p>Sign in to the FaithNet Home identity for this request.</p>
        ) : request.action === "signin" ? (
          <SignInBadge
            key={[request.state, session.token].join("/")}
            p={request}
            token={session.token}
            via={resolveVia(profile?.credential, session.via)}
          />
        ) : isBadge(request.action) ? (
          <BadgeApproval
            key={[request.state, request.outcome, session.token].join("/")}
            p={request}
            action={request.action}
            token={session.token}
            via={resolveVia(profile?.credential, session.via)}
          />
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
        !(request && (isBadge(request.action) || request.action === "signin") && session) &&
        (!request ||
          !session ||
          request.person.toLowerCase() !== agentAddress?.toLowerCase() ||
          !["issue", "signin", "linkedin", "google", "email", "phone", "publish", "validate"].includes(
            request.action,
          )) && (
          <p>
            <a href={walletPage().href}>
              Return to {requesterName()}
            </a>
          </p>
        )}
    </SectionShell>
  );
}
const badgeIcon: Record<BadgeAction, string> = {
  linkedin: "in",
  google: "G",
  email: "@",
  phone: "☎",
};
const badgeColor: Record<BadgeAction, string> = {
  linkedin: "#0a66c2",
  google: "#1a73e8",
  email: "#15803d",
  phone: "#7c3aed",
};
/** Goes back to MyOrgWallet without saving: the popup closes there, or the wallet tab shows its badges again. */
function cancelToWallet(p: WalletIntent) {
  const back = walletPage();
  back.hash = new URLSearchParams({ walletCancelled: p.state }).toString();
  location.replace(back.href);
}
/** Home says which badge this session can vouch for, signs the evidence, and the ordinary approval follows. */
function SignInBadge({ p, token, via }: { p: WalletIntent; token: string; via: ReturnType<typeof resolveVia> }) {
  const [badge, setBadge] = useState<BadgeAction>();
  const [typed, setTyped] = useState("");
  const [asking, setAsking] = useState<"" | "email" | "phone">("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const resolve = useCallback(async (address: string) => {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/connect/account-badge", {
        method: "POST",
        cache: "no-store",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ provider: "signin", action: "resolve", state: p.state, ...(address && (address.includes("@") ? { email: address } : { phone: address })) }),
      });
      const result = await response.json().catch(() => ({}));
      if (result.badge === "email" || result.badge === "google" || result.badge === "phone") return setBadge(result.badge);
      if (result.need === "email" || result.need === "phone") { setAsking(result.need); if (address) setError(result.error); return; }
      setError(result.error || "Home could not prepare this badge.");
    } catch {
      setError("Home could not be reached. Try again.");
    } finally {
      setBusy(false);
    }
  }, [token, p.state]);
  // The address is read from the person's own vault, over their session; when it is not kept there they type it.
  useEffect(() => { void profileForConnect().then((r) => r.email, () => "").then(resolve); }, [resolve]);
  const ready = useMemo(() => ({ ...p, outcome: "ready" as const }), [p]);
  if (badge) return <BadgeApproval p={ready} action={badge} token={token} via={via} auto={p.auto === true} />;
  return (
    <div style={{ maxWidth: 420, margin: "8px auto", padding: 24, border: "1px solid var(--border)", borderRadius: 12, textAlign: "center" }}>
      {busy && <p role="status">Checking how you signed in…</p>}
      {asking && !busy && (
        <form onSubmit={(e) => { e.preventDefault(); void resolve(typed.trim()); }}>
          <p>Enter the {asking === "phone" ? "phone number" : "email address"} you signed in to FaithNet Home with. No code is sent: Home already verified it.</p>
          <input className="input" type={asking === "phone" ? "tel" : "email"} required value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={asking === "phone" ? "Phone number" : "Email address"} style={{ width: "100%", marginBottom: 8 }} />
          <button className="btn" style={{ width: "100%" }}>Continue</button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      <button className="btn ghost" style={{ width: "100%", marginTop: 8 }} disabled={busy} onClick={() => cancelToWallet(p)}>
        Back to {requesterName()}
      </button>
    </div>
  );
}
/** A personal badge: LinkedIn and Google first verify at the provider; then one Approve saves it and returns. */
function BadgeApproval({
  p,
  action,
  token,
  via,
  auto,
}: {
  p: WalletIntent;
  action: BadgeAction;
  token: string;
  via: ReturnType<typeof resolveVia>;
  auto?: boolean;
}) {
  const name = badgeName[action];
  const [intent, setIntent] = useState<WalletIntent>();
  const [display, setDisplay] = useState("");
  const [status, setStatus] = useState("Checking with FaithNet…");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const provider = action !== "email" && action !== "phone";
  useEffect(() => {
    let active = true;
    async function load() {
      setError("");
      setIntent(undefined);
      if (attempt === 0 && p.outcome === "cancelled")
        throw Error(`You cancelled the ${name} sign-in.`);
      if (attempt === 0 && p.outcome === "failed")
        throw Error(`Home could not verify your ${name} account.`);
      const startsAtProvider = provider && (p.outcome !== "ready" || attempt > 0);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed JSON; the draft is checked against this request below
      let result: any;
      if (startsAtProvider) {
        setStatus(`Taking you to ${name}…`);
        const response = await badgeCall(action, token, p.state, "start");
        result = await response.json();
        if (!response.ok)
          throw Error(result.error || `Home could not connect ${name}.`);
        // LinkedIn was verified moments ago in this Home session: the draft is ready and no second sign-in is needed.
      }
      if (startsAtProvider && !result.draft) {
        const url = new URL(result.url);
        const [origin, path] = providerPage[action as "linkedin" | "google"];
        if (url.origin !== origin || url.pathname !== path)
          throw Error(`Home returned an invalid ${name} destination.`);
        if (active) location.replace(url.href);
        return;
      }
      if (!result) {
        const response = await badgeCall(action, token, p.state, "review");
        result = await response.json();
        if (!response.ok)
          throw Error(
            result.error ||
              (provider
                ? `Home could not finish your ${name} badge.`
                : action === "phone" ? "Verify your phone number first." : "Verify your email address in MyOrgWallet first."),
          );
      }
      const claims = result.draft?.claims ?? {};
      if (
        result.draft?.type !==
          (provider ? "SocialAccountCredential" : action === "phone" ? "PhoneCredential" : "EmailCredential") ||
        claims.requestId !== p.state ||
        claims.connectedBy !== p.person.toLowerCase() ||
        !claims.homeProof
      )
        throw Error(`The ${name} result does not match this request.`);
      if (!active) return;
      setDisplay(
        String(
          provider
            ? claims.accountName || `${name} account connected`
            : claims.email || claims.phone,
        ),
      );
      setIntent(
        parseWalletIntent(
          JSON.stringify({
            action: "issue",
            person: p.person,
            state: p.state,
            type: result.draft.type,
            validFrom: result.draft.validFrom,
            statement: result.draft.statement,
            claims,
          }),
        ),
      );
    }
    load().catch((e) => {
      if (active) setError((e as Error).message);
    });
    return () => {
      active = false;
    };
  }, [p, action, token, attempt, name, provider]);
  // An app may ask that a sign-in badge be saved without a further click. The person's account still signs it; a
  // session that needs their passkey or wallet prompts as it always does.
  const started = useRef(false);
  useEffect(() => {
    if (auto && intent && !started.current) { started.current = true; void approve(); }
  });
  async function approve() {
    if (!intent || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = await saveBadge(token, via, intent);
      if (result)
        returnToWallet(p, {
          ...result,
          type: intent.type,
          display: display.slice(0, 200),
        });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <div
      style={{
        maxWidth: 420,
        margin: "8px auto",
        padding: 24,
        border: "1px solid var(--border)",
        borderRadius: 12,
        textAlign: "center",
      }}
    >
      <div
        aria-hidden="true"
        style={{
          width: 56,
          height: 56,
          margin: "0 auto 12px",
          borderRadius: "50%",
          background: badgeColor[action],
          color: "#fff",
          display: "grid",
          placeItems: "center",
          fontSize: 24,
          fontWeight: 700,
        }}
      >
        {badgeIcon[action]}
      </div>
      {intent ? (
        <>
          <p style={{ fontSize: 18, fontWeight: 600, margin: "0 0 4px" }}>
            {action === "email" ? "Email" : action === "phone" ? "Phone" : name} badge
          </p>
          <p style={{ margin: "0 0 16px", overflowWrap: "anywhere" }}>
            {display}
          </p>
          <p style={{ color: "var(--muted)", fontSize: 14, margin: "0 0 20px" }}>
            MyOrgWallet will save this badge in your personal vault, signed by
            myorgwallet-app.org.
          </p>
          <button
            className="btn"
            style={{ width: "100%" }}
            disabled={busy}
            onClick={approve}
            autoFocus
          >
            {busy ? "Saving…" : "Approve"}
          </button>
        </>
      ) : (
        !error && <p role="status">{status}</p>
      )}
      {error && (
        <>
          <p role="alert">{error}</p>
          {provider && (
            <button
              className="btn"
              style={{ width: "100%" }}
              onClick={() => setAttempt((n) => n + 1)}
            >
              Try {name} again
            </button>
          )}
        </>
      )}
      <button
        className="btn ghost"
        style={{ width: "100%", marginTop: 8 }}
        disabled={busy}
        onClick={() => cancelToWallet(p)}
      >
        {error ? "Back to " + requesterName() : "Cancel"}
      </button>
    </div>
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
  // The validator is not the organization's steward and needs no standing in it: its own object decides.
  const validating = p.action === "validate";
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [needsDelivery, setNeedsDelivery] = useState(false);
  const [check, retryCheck] = useState(0);
  const [steward, setSteward] = useState(false);
  const [facet, setFacet] =
    useState<Awaited<ReturnType<typeof prepareIssuerCeremony>>>();
  const [anchor, setAnchor] = useState("");
  const [error, setError] = useState("");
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
      setReady(false);
      setError("");
      setNeedsDelivery(false);
      if (validating) {
        await organizationReceives(token, p.holderOrg!);
      } else if (p.holderOrg || ["issuer-review", "browse"].includes(p.action)) {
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
        !validating &&
        p.holderOrg &&
        !(await organizationDeliveryEnabled(p.holderOrg));
      if (missingDelivery) {
        if (active) setNeedsDelivery(true);
        if (!recordAction) return;
      }
      if (p.action === "authorize-workspace") {
        const config = await prepareIssuerCeremony();
        if (active) setFacet(config);
      }
      if (p.action === "issue" || validating) {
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
  }, [p, token, via, check, recordAction, onReissue]);
  useEffect(
    () => () => {
      if (download) URL.revokeObjectURL(download);
    },
    [download],
  );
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
      if (validating) {
        returnToWallet(p, {
          type: walletCredentialType(p.type),
          ...(await issueValidatedRegistration(token, via, p)),
        });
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
      {validating ? (
        <>
          <p>
            Validator · {p.claims?.validatorName} · {p.person}
          </p>
          <p>
            Organization · {p.claims?.name} · {p.holderOrg}
          </p>
        </>
      ) : (
        <>
          <p>Individual · {p.person}</p>
          {p.holderOrg && <p>Organization subject and vault · {p.holderOrg}</p>}
        </>
      )}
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
      {!ready &&
        (!needsDelivery || recordAction) &&
        (error ? (
          <button className="btn" onClick={() => retryCheck((n) => n + 1)}>
            Retry check
          </button>
        ) : (
          <p role="status">Checking with FaithNet…</p>
        ))}
      {p.action === "authorize-workspace" ? (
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
          ) : validating ? (
            <p>
              You are validating {p.claims?.name}’s Secretary of State
              registration as {p.claims?.validatorName}, a {requesterName()}{" "}
              vetter. Your account approves this statement. MyOrgWallet checks
              the registration again and issues the credential about the
              organization, naming you as its validator. The organization’s own
              agent verifies it and keeps it with the organization’s badges. You
              gain no access to the organization.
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
                    : validating
                      ? "Validate"
                    : needsDelivery
                      ? "Authorize vault access and create credential"
                      : "Approve and create credential"}
          </button>
          {(recordAction || validating) && (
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
