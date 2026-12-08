"use client";
import { useEffect, useState } from "react";
import { isAddress, type Address } from "viem";
import { CHAIN_ID } from "../../../src/lib/chain";
import { loadImpactProfile } from "../../../src/profile-store";
import { ATTESTABLE_DOCUMENTS } from "../../../src/whitelabel/attestable-documents";
import { storedFor } from "../../../src/attestation-docs";
import { useSession } from "../../../src/context/session";
import { whitelabel } from "../../../src/whitelabel/config";
import { resolveVia } from "../../../src/home/onboarding";
import { SectionShell } from "../../../src/components/portal/SectionShell";
import {
  issueWalletCredential,
  listWalletCredentials,
  listPersonalCredentialReferences,
  walletCredentialReferences,
  walletCredentialType,
  parseWalletIntent,
  publishWalletAttestation,
  readStoredCredential,
  type WalletIntent,
} from "../../../src/lib/myorgwallet-record";

export default function WalletRecord() {
  const { session, agentAddress } = useSession();
  const [personal, setPersonal] = useState<{
    person: Address;
    state: string;
  }>();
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
      const intent = JSON.parse(raw);
      if (
        intent.action === "personal" &&
        CHAIN_ID === 34348 &&
        isAddress(intent.person) &&
        /^[a-zA-Z0-9-]{32,64}$/.test(intent.state)
      ) {
        setPersonal({ person: intent.person, state: intent.state });
      } else setRequest(parseWalletIntent(raw));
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
  if (personal && callback)
    return (
      <PersonalRecordsReview
        person={personal.person}
        state={personal.state}
        callback={callback}
      />
    );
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

function PersonalRecordsReview({
  person,
  state,
  callback,
}: {
  person: Address;
  state: string;
  callback: string;
}) {
  const { session, agentAddress } = useSession();
  const [credentials, setCredentials] =
    useState<{ hash: string; type: string }[]>();
  const [attestations, setAttestations] =
    useState<{ hash: string; title: string; signedAt: number }[]>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const matches = agentAddress?.toLowerCase() === person.toLowerCase();
  useEffect(() => {
    let active = true;
    setCredentials(undefined);
    setAttestations(undefined);
    setError("");
    setLoading(true);
    if (!matches || !session) return;
    async function read() {
      const [library, statements] = await Promise.allSettled([
        listPersonalCredentialReferences(session!.token, person),
        loadImpactProfile(person).then((profile) =>
          ATTESTABLE_DOCUMENTS.flatMap((doc) => {
            const a = storedFor(profile.attestations, doc);
            if (
              !a ||
              !/^(?:0x)?[0-9a-f]{64}$/i.test(a.docHash) ||
              !Number.isFinite(a.signedAt)
            )
              return [];
            return [
              {
                hash: "0x" + a.docHash.replace(/^0x/i, "").toLowerCase(),
                title: doc.title,
                signedAt: a.signedAt,
              },
            ];
          }),
        ),
      ]);
      if (!active) return;
      if (library.status === "fulfilled") setCredentials(library.value);
      if (statements.status === "fulfilled") setAttestations(statements.value);
      setError(
        [
          library.status === "rejected"
            ? "Home could not verify your personal credential library."
            : "",
          statements.status === "rejected"
            ? "Home could not read your signed statements."
            : "",
        ]
          .filter(Boolean)
          .join(" "),
      );
      setLoading(false);
    }
    void read();
    return () => {
      active = false;
    };
  }, [matches, session?.token, person]);
  function share() {
    if (!matches || !session || loading) return;
    const back = new URL("/records", callback);
    back.hash = new URLSearchParams({
      walletResult: JSON.stringify({
        state,
        personal: { credentials, attestations },
      }),
    }).toString();
    location.replace(back.href);
  }
  return (
    <SectionShell
      title="Your personal records"
      description="Requested by MyOrgWallet"
    >
      <p>Individual · {person}</p>
      {!matches || !session ? (
        <p>Sign in as the individual who opened MyOrgWallet.</p>
      ) : loading ? (
        <p role="status">Reading your personal vault…</p>
      ) : (
        <>
          {credentials && (
            <p>
              {credentials.length} signed credentials in your personal library
            </p>
          )}
          {attestations && (
            <p>{attestations.length} personal statements signed at Home</p>
          )}
          {credentials?.map((r) => (
            <p key={r.hash}>
              {r.type} · {r.hash}
            </p>
          ))}
          {attestations?.map((r) => (
            <p key={r.hash}>
              {r.title} · {new Date(r.signedAt * 1000).toLocaleDateString()}
            </p>
          ))}
          {error && <p role="alert">{error}</p>}
          {(credentials || attestations) && (
            <>
              <p>
                Share the listed types, titles, dates and hashes with
                MyOrgWallet. Signed documents stay in your vault.
              </p>
              <button className="btn" onClick={share}>
                Show personal records in MyOrgWallet
              </button>
            </>
          )}
        </>
      )}
      <p>
        <a href={new URL("/records", callback).href}>Return to MyOrgWallet</a>
      </p>
    </SectionShell>
  );
}
