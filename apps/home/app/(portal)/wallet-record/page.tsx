"use client";
import { useEffect, useState } from "react";
import { useSession } from "../../../src/context/session";
import { whitelabel } from "../../../src/whitelabel/config";
import { resolveVia } from "../../../src/home/onboarding";
import { SectionShell } from "../../../src/components/portal/SectionShell";
import {
  issueWalletCredential,
  listWalletCredentials,
  walletCredentialReferences,
  walletCredentialType,
  parseWalletIntent,
  publishWalletAttestation,
  readStoredCredential,
  type WalletIntent,
} from "../../../src/lib/myorgwallet-record";

export default function WalletRecord() {
  const { session, agentAddress } = useSession();
  const [request, setRequest] = useState<WalletIntent>();
  const [statement, setStatement] = useState("");
  const [claims, setClaims] = useState<Record<string, string>>({});
  const [recordType, setRecordType] = useState("");
  const [records, setRecords] = useState<
    Awaited<ReturnType<typeof listWalletCredentials>>
  >([]);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const callback = whitelabel.relyingApps.find(
    (a) => a.client_id === "myorgwallet",
  )?.redirect_uris[0];
  useEffect(() => {
    try {
      const raw = new URLSearchParams(location.hash.slice(1)).get("request");
      if (!callback || !raw || raw.length > 80000)
        throw Error("Start a credential or attestation from MyOrgWallet.");
      setRequest(parseWalletIntent(raw));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [callback]);
  useEffect(() => {
    let active = true;
    setReady(false);
    if (
      !request ||
      !session ||
      agentAddress?.toLowerCase() !== request.person.toLowerCase()
    )
      return;
    const p = request;
    async function review() {
      const token = session!.token;
      const r = await fetch(
        "/connect/related-orgs?view=governing-organizations",
        { headers: { authorization: "Bearer " + token } },
      );
      const data = await r.json();
      if (
        !r.ok ||
        !data.orgs?.some(
          (o: { orgAgent: string; relationship: string }) =>
            o.orgAgent?.toLowerCase() === p.org.toLowerCase() &&
            o.relationship === "steward",
        )
      )
        throw Error(
          "A steward of the selected organization must approve this request.",
        );
      if (p.action === "browse") {
        const rows = await listWalletCredentials(token, p);
        if (active) {
          setRecords(rows);
          setReady(true);
          setError("");
        }
        return;
      }
      const saved =
        p.action === "publish"
          ? await readStoredCredential(token, p, p.hash!)
          : p.action === "import"
            ? p.document
            : undefined;
      const text = saved
        ? String(saved.credentialSubject.statement)
        : p.statement;
      if (active) {
        setClaims(
          (saved?.credentialSubject.claims as Record<string, string>) ||
            p.claims ||
            {},
        );
        setRecordType(saved?.type.at(-1) || p.type);
      }
      if (active) {
        setStatement(text);
        setReady(true);
        setError("");
      }
    }
    review().catch((e) => {
      if (active) setError(e.message);
    });
    return () => {
      active = false;
    };
  }, [request, session?.token, agentAddress]);
  function returnResult(result: object) {
    if (!request || !callback) return;
    const back = new URL("/records", callback);
    back.hash = new URLSearchParams({
      walletResult: JSON.stringify({ ...result, state: request.state }),
    }).toString();
    location.replace(back.href);
  }
  async function approve() {
    if (!ready || !request || !session || !callback || busy) return;
    setBusy(true);
    setError("");
    try {
      const via = resolveVia(undefined, session.via);
      if (request.action === "browse") return;
      const result = await (
        request.action === "publish"
          ? publishWalletAttestation
          : issueWalletCredential
      )(session.token, via, request);
      returnResult({
        ...result,
        issuer: request.issuer,
        type: walletCredentialType(recordType),
      });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  const browsing = request?.action === "browse";
  const publishing = request?.action === "publish";
  return (
    <SectionShell
      title={
        browsing
          ? "Organization credentials"
          : request?.action === "import"
            ? "Save a signed credential"
            : publishing
              ? "Publish a FaithNet attestation"
              : "Issue a verifiable credential"
      }
      description="Requested by MyOrgWallet"
    >
      {request && browsing && (
        <>
          <p>Organization vault · {request.org}</p>
          {(!session ||
            agentAddress?.toLowerCase() !== request.person.toLowerCase()) && (
            <p>
              Sign in to the FaithNet Home identity you used in MyOrgWallet.
            </p>
          )}
          {session && !ready && !error && (
            <p role="status">Reading signed credentials…</p>
          )}
          {ready && (
            <>
              <p>
                Share the credential types, issuer roles and hashes with
                MyOrgWallet. Statements and signatures stay in the vault.
              </p>
              <button
                className="btn"
                onClick={() =>
                  returnResult({
                    references: walletCredentialReferences(records),
                  })
                }
              >
                Show saved credentials in MyOrgWallet
              </button>
            </>
          )}
          {ready && records.length === 0 && (
            <p>No signed MyOrgWallet credentials for these accounts.</p>
          )}
          {ready &&
            records.map((row) => (
              <article key={row.hash}>
                <h3>{row.type}</h3>
                <p>{row.statement}</p>
                <p>
                  Issuer ·{" "}
                  {row.issuer === "personal" ? request.person : request.org}
                </p>
                <button
                  className="btn"
                  onClick={() => {
                    setReady(false);
                    setRequest({
                      ...request,
                      action: "publish",
                      hash: row.hash,
                      issuer: row.issuer,
                    });
                  }}
                >
                  Review public attestation
                </button>
              </article>
            ))}
        </>
      )}
      {request && !browsing && (
        <>
          <p>Organization vault · {request.org}</p>
          <p>
            Issuer ·{" "}
            {request.issuer === "personal" ? request.person : request.org}
          </p>
          <p>
            Subject ·{" "}
            {request.issuer === "personal" ? request.org : request.person}
          </p>
          <p>{recordType}</p>
          <p>{statement}</p>
          {Object.entries(claims).map(([k, v]) => (
            <p key={k}>
              {k} · {v}
            </p>
          ))}
          {publishing ? (
            <p>
              The credential stays in the organization vault. The public
              registry records the issuer, subject, credential type and hash.
              The issuer signs and the subject authorizes publication.
            </p>
          ) : (
            <p>
              {request.action === "import"
                ? "Home will verify this signed credential and save it privately in the organization vault."
                : "You will sign this statement and save the credential privately in the organization vault."}
            </p>
          )}
          {(!session ||
            agentAddress?.toLowerCase() !== request.person.toLowerCase()) && (
            <p>
              Sign in to the same FaithNet Home identity you used in
              MyOrgWallet.
            </p>
          )}
          <button className="btn" disabled={!ready || busy} onClick={approve}>
            {busy
              ? "Waiting for FaithNet…"
              : publishing
                ? "Approve public attestation"
                : request.action === "import"
                  ? "Verify and save credential"
                  : "Sign and save credential"}
          </button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
      {request &&
        /organization storage not enabled|session_leaf_required|re-enable/i.test(
          error,
        ) && (
          <a
            href={"/org/" + request.org + "/discussions"}
            target="_blank"
            rel="noreferrer"
          >
            Open organization storage
          </a>
        )}
      {callback && (
        <p>
          <a href={new URL("/records", callback).href}>Return to MyOrgWallet</a>
        </p>
      )}
    </SectionShell>
  );
}
