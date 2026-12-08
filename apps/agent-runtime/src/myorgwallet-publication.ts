import {
  credentialHash,
  verifyCredential,
  type VerifiableCredential,
} from "@agenticprimitives/verifiable-credentials";
import {
  personalAssertion,
  publicationSkill,
  type Publication,
} from "@ap-home/shared/myorgwallet-publication";
import type { ClassifiedSignatureVerifier } from "@ap-home/shared/classified-signature";
import type { Address, Hex } from "viem";

const issuer = "eip155:34348:0xdb2f1e360f7cd39eaf8031c9f7bd18a517d07fdb";
type Store = Pick<KVNamespace, "get" | "put">;
export interface PublicationDeps {
  store?: Store;
  authenticate(
    token: string,
    stage: "propose" | "approve",
  ): Promise<string | null>;
  mayApproveOrganization?(token: string, org: Address): Promise<boolean>;
  resolve(ticket: string): Promise<Publication | null>;
  verify: ClassifiedSignatureVerifier;
  verifyWorkspaceCredential?(
    bundle: unknown,
    person: Address,
    hash: Hex,
  ): Promise<{ type: string }>;
  read(intent: Publication): Promise<"valid" | "absent" | "revoked">;
  build(sender: Address, callData: Hex, session: string): Promise<Response>;
  submit(op: Record<string, unknown>, session: string): Promise<Response>;
}
const signature = (s: unknown): s is Hex =>
  typeof s === "string" && /^0x(?:[a-f0-9]{2}){1,2048}$/i.test(s);
const ref = (s: unknown): s is string =>
  typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const randomRef = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) =>
    n.toString(16).padStart(2, "0"),
  ).join("");
export function publicationMessage(raw: string) {
  let rpc;
  try {
    rpc = JSON.parse(raw);
  } catch {
    return null;
  }
  const msg = rpc?.params?.message;
  if (
    rpc?.jsonrpc !== "2.0" ||
    rpc.method !== "SendMessage" ||
    msg?.role !== "ROLE_USER" ||
    msg.parts?.length !== 1 ||
    msg.parts[0]?.data?.skill !== publicationSkill
  )
    return null;
  return { id: rpc.id, data: msg.parts[0].data as Record<string, unknown> };
}
export async function personPublication(
  agent: Address,
  auth: string | undefined,
  request: NonNullable<ReturnType<typeof publicationMessage>>,
  deps: PublicationDeps,
  handle?: string,
) {
  const { id, data } = request;
  const fail = (status: number, message: string) =>
    Response.json(
      { jsonrpc: "2.0", id, error: { code: -32001, message } },
      { status },
    );
  const reply = (data: object) =>
    Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        message: {
          role: "ROLE_AGENT",
          messageId: crypto.randomUUID(),
          parts: [
            {
              data: {
                skill: publicationSkill,
                holder: agent.toLowerCase(),
                person: who!.toLowerCase(),
                ...data,
              },
            },
          ],
        },
      },
    });
  const token = /^Bearer (\S+)$/.exec(auth ?? "")?.[1];
  const { ticket, step } = data;
  if (
    !token ||
    !ref(ticket) ||
    !["propose", "build", "submit"].includes(String(step))
  )
    return fail(400, "Invalid publication request.");
  const who = await deps.authenticate(
    token,
    step === "propose" ? "propose" : "approve",
  );
  if (!who)
    return fail(403, "Only the addressed person may authorize this request.");
  if (!deps.store)
    return fail(503, "The holder agent cannot retain the approval request.");
  const key = "myorgwallet-publication/" + agent.toLowerCase() + "/" + ticket;
  const intent =
    step === "propose"
      ? await deps.resolve(ticket)
      : await deps.store.get<Publication>(key, "json");
  if (
    intent &&
    (intent.person.toLowerCase() !== who.toLowerCase() ||
      (intent.organization ?? intent.person).toLowerCase() !==
        agent.toLowerCase())
  )
    return fail(
      403,
      "The publication intent belongs to a different requester or holder.",
    );
  if (
    !intent ||
    (handle !== undefined &&
      (intent.handle !== handle ||
        !handle.endsWith(intent.organization ? ".org" : ".me"))) ||
    !/^0x[a-f0-9]{64}$/.test(intent.hash) ||
    !/^[A-Z][A-Za-z0-9]{0,48}Credential$/.test(intent.type) ||
    intent.expires <= Date.now() / 1000
  )
    return fail(
      409,
      "The publication request is unavailable or expired. Open it again from MyOrgWallet.",
    );
  if (
    intent.organization &&
    step !== "propose" &&
    !(await deps.mayApproveOrganization?.(token, agent))
  )
    return fail(
      403,
      "Sign in at Home with authority to act for this organization.",
    );
  if (step === "propose") {
    await deps.store.put(key, JSON.stringify(intent), { expirationTtl: 1200 });
    return reply({ status: "approval-required", ticket, hash: intent.hash });
  }
  const assertion = personalAssertion(intent);
  const receipt = () =>
    reply({ status: "published", hash: intent.hash, uid: assertion.uid });
  const state = await deps.read(intent);
  if (state === "valid") return receipt();
  if (state === "revoked")
    return fail(409, "The attestation for this credential was revoked.");
  if (step === "build") {
    const vc = data.document as VerifiableCredential | undefined;
    if (data.workspaceCredential) {
      const draft = await deps.verifyWorkspaceCredential?.(
        data.workspaceCredential,
        agent,
        intent.hash,
      );
      if (draft?.type !== intent.type)
        return fail(
          403,
          "Your agent could not verify this workspace-issued credential.",
        );
    } else if (
      !vc?.proof ||
      vc.issuer?.toLowerCase() !== issuer ||
      String(vc.credentialSubject?.id).toLowerCase() !==
        "did:pkh:eip155:34348:" + agent.toLowerCase() ||
      vc.type?.at(-1) !== intent.type ||
      credentialHash(vc) !== intent.hash ||
      !(await verifyCredential(vc, deps.verify, { chainId: 34348 })).valid
    )
      return fail(
        403,
        "Your agent could not verify the credential for this publication.",
      );
    if (
      !signature(data.consent) ||
      !(await deps.verify.verifyHash({
        address: agent,
        hash: assertion.digest,
        signature: data.consent,
      }))
    )
      return fail(
        403,
        "Your signature for this public attestation is required.",
      );
    const callData = assertion.callData(data.consent);
    const response = await deps.build(agent, callData, token);
    const b = (await response.json()) as {
      ok?: boolean;
      userOp?: { sender: string; callData: string; initCode: string };
      userOpHash?: Hex;
    };
    if (
      !response.ok ||
      !b.ok ||
      !b.userOpHash ||
      b.userOp?.sender?.toLowerCase() !== agent.toLowerCase() ||
      b.userOp.callData !== callData ||
      b.userOp.initCode !== "0x"
    )
      return fail(
        503,
        "Your holder agent could not prepare the sponsored transaction.",
      );
    const operation = randomRef();
    await deps.store.put(key + "/" + operation, JSON.stringify(b.userOp), {
      expirationTtl: 600,
    });
    return reply({
      status: "signature-required",
      operation,
      userOp: b.userOp,
      userOpHash: b.userOpHash,
    });
  }
  if (!ref(data.operation) || !signature(data.signature))
    return fail(400, "The holder’s transaction signature is required.");
  const op = await deps.store.get<Record<string, unknown>>(
    key + "/" + data.operation,
    "json",
  );
  if (!op)
    return fail(
      409,
      "The transaction approval expired. Open the credential again.",
    );
  const response = await deps.submit(
    { ...op, signature: data.signature },
    token,
  );
  if ((await deps.read(intent)) === "valid") return receipt();
  return fail(
    response.ok ? 503 : 409,
    "FaithNet has not confirmed this personal attestation. Refresh your public attestations before retrying.",
  );
}
