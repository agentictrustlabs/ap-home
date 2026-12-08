"use client";
import { useEffect, useState } from "react";
import { useSession } from "../../../src/context/session";
import { whitelabel } from "../../../src/whitelabel/config";
import { resolveVia } from "../../../src/home/onboarding";
import { SectionShell } from "../../../src/components/portal/SectionShell";
import {
  WALLET_ISSUER,
  issueWalletCredential,
  listWalletCredentials,
  listPersonalCredentialReferences,
  walletCredentialType,
  parseWalletIntent,
  publishWalletAttestation,
  readPersonalPackage,
  signWalletPackage,
  type WalletIntent,
} from "../../../src/lib/myorgwallet-record";

const titles = {
  browse: "Find an earlier organization credential",
  personal: "Your personal credentials",
  issue: "Review your credential",
  import: "Save a signed credential",
  publish: "Publish a public attestation",
  "issuer-review": "Approve issuance as myorgwallet-app.org",
};
const callback = whitelabel.relyingApps.find(
  (a) => a.client_id === "myorgwallet",
)?.redirect_uris[0];
function reviewerLink(p: WalletIntent) {
  const url = new URL("/wallet-record", location.origin);
  url.hash = new URLSearchParams({
    request: JSON.stringify({
      ...p,
      action: "issuer-review",
      state: crypto.randomUUID(),
    }),
  }).toString();
  return url.href;
}
export default function WalletRecord() {
  const { session, agentAddress } = useSession();
  const [request, setRequest] = useState<WalletIntent>();
  const [error, setError] = useState("");
  useEffect(() => {
    const read = () => {
      try {
        const raw = new URLSearchParams(location.hash.slice(1)).get("request");
        if (!callback || !raw || raw.length > 80000)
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
      title={request ? titles[request.action] : "MyOrgWallet records"}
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
              request.validFrom,
              agentAddress,
              session.token,
            ].join("/")}
            p={request}
            token={session.token}
            via={resolveVia(undefined, session.via)}
            onReissue={setRequest}
          />
        ))}
      {callback && (
        <p>
          <a href={new URL("/records", callback).href}>Return to MyOrgWallet</a>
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
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [steward, setSteward] = useState(false);
  const [link, setLink] = useState("");
  const [error, setError] = useState("");
  const [legacy, setLegacy] = useState<
    Awaited<ReturnType<typeof listWalletCredentials>>
  >([]);
  const [personal, setPersonal] = useState<
    Awaited<ReturnType<typeof listPersonalCredentialReferences>>
  >([]);
  const [doc, setDoc] = useState(p.document);
  const [download, setDownload] = useState("");
  useEffect(() => {
    let active = true;
    async function load() {
      if (["issue", "issuer-review", "browse"].includes(p.action)) {
        const response = await fetch(
          "/connect/related-orgs?view=governing-organizations",
          { cache: "no-store", headers: { authorization: "Bearer " + token } },
        );
        const result = await response.json();
        if (!response.ok || !Array.isArray(result.orgs))
          throw Error(
            "Home could not check issuer stewardship. Reopen this review to retry.",
          );
        const target = p.action === "browse" ? p.org : WALLET_ISSUER;
        const canSign = result.orgs.some(
          (o: { orgAgent: string; relationship: string }) =>
            o.orgAgent?.toLowerCase() === target.toLowerCase() &&
            o.relationship === "steward",
        );
        if (!canSign && p.action !== "issue")
          throw Error(
            "A steward of " +
              (p.action === "browse"
                ? "this organization"
                : "myorgwallet-app.org") +
              " must open this review.",
          );
        if (active) setSteward(canSign);
      }
      if (p.action === "browse") {
        const rows = await listWalletCredentials(token, p);
        if (active) setLegacy(rows);
      }
      if (p.action === "personal") {
        const rows = await listPersonalCredentialReferences(token, p.person);
        if (active) setPersonal(rows);
      }
      if (p.action === "publish") {
        const bundle = await readPersonalPackage(token, p.person, p.hash!);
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
  }, [p, token]);
  useEffect(
    () => () => {
      if (download) URL.revokeObjectURL(download);
    },
    [download],
  );
  function finish(value: object) {
    const back = new URL("/records", callback);
    back.hash = new URLSearchParams({
      walletResult: JSON.stringify({
        ...value,
        state: p.state,
        scope: "personal",
        issuer: "myorgwallet",
      }),
    }).toString();
    location.replace(back.href);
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
      if (p.action === "issue" && !steward) {
        setLink(reviewerLink(p));
        return;
      }
      if (p.action === "personal") {
        finish({ references: personal });
        return;
      }
      const r =
        p.action === "publish"
          ? await publishWalletAttestation(token, via, p)
          : await issueWalletCredential(token, via, p);
      finish({ ...r, type: walletCredentialType(doc?.type.at(-1) || p.type) });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const claims = doc?.credentialSubject.claims || p.claims || {};
  return (
    <>
      <p>Individual · {p.person}</p>
      {error && <p role="alert">{error}</p>}
      {!ready && !error && <p role="status">Checking with FaithNet…</p>}
      {p.action === "browse" ? (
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
                {personal.length} verified MyOrgWallet credentials in your
                personal vault.
              </p>
              {personal.map((r) => (
                <p key={r.hash}>
                  {r.type} · {r.hash}
                </p>
              ))}
              <button className="btn" onClick={approve}>
                Show personal credentials in MyOrgWallet
              </button>
            </>
          )}
        </>
      ) : (
        <>
          <p>Credential issuer · myorgwallet-app.org · {WALLET_ISSUER}</p>
          <p>{doc?.type.at(-1) || p.type}</p>
          <p>{String(doc?.credentialSubject.statement || p.statement || "")}</p>
          {Object.entries(claims).map(([k, v]) => (
            <p key={k}>
              {k} · {String(v)}
            </p>
          ))}
          {p.action === "publish" ? (
            <>
              <p>
                Your personal smart account will publish this credential’s hash,
                type, issuer and subject to the FaithNet attestation registry.
                Your statement stays private.
              </p>
              <p>Credential hash · {p.hash}</p>
            </>
          ) : p.action === "issuer-review" ? (
            <p>
              Review the statement and individual above. Download the signed
              credential and return it privately to that person.
            </p>
          ) : p.action === "issue" && ready && !steward ? (
            <p>
              Send the private review link to a myorgwallet-app.org steward. The
              link contains the statement. When you receive the signed file,
              open “Import issuer-signed credential” in MyOrgWallet.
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
            disabled={!ready || busy || !!link || !!download}
            onClick={approve}
          >
            {busy
              ? "Waiting for FaithNet…"
              : p.action === "publish"
                ? "Publish from my personal smart account"
                : p.action === "import"
                  ? "Verify and save in my personal vault"
                  : p.action === "issuer-review"
                    ? "Approve and sign credential"
                    : ready && !steward
                      ? "Create private issuer review link"
                      : "Issue and save in my personal vault"}
          </button>
          {link && (
            <p>
              <label>
                Private issuer review link{" "}
                <input
                  readOnly
                  value={link}
                  onFocus={(e) => e.target.select()}
                />
              </label>
            </p>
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
