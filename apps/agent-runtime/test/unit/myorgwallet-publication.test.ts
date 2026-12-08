import { classifiedSignatureVerifier } from "@ap-home/shared/classified-signature";
import { expect, it, vi } from "vitest";
import {
  credentialHash,
  signCredential,
  VC_CONTEXT_V2,
} from "@agenticprimitives/verifiable-credentials";
import {
  personalAssertion,
  publicationSkill,
  type Publication,
} from "@ap-home/shared/myorgwallet-publication";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { recoverAddress, type Address, type Hex } from "viem";
import {
  personPublication,
  type PublicationDeps,
} from "../../src/myorgwallet-publication";

it.each([false, true])(
  "checks requester, holder and both signatures before publication (organization %s)",
  async (organization) => {
    const person = privateKeyToAccount(generatePrivateKey()),
      signer = privateKeyToAccount(generatePrivateKey());
    const org = "0xdb2f1e360F7CD39EaF8031c9f7Bd18a517d07fDB";
    const vc = await signCredential(
      {
        "@context": [VC_CONTEXT_V2],
        type: ["VerifiableCredential", "EvidenceCredential"],
        issuer: "eip155:34348:" + org.toLowerCase(),
        validFrom: new Date().toISOString(),
        credentialSubject: {
          id: "did:pkh:eip155:34348:" + person.address.toLowerCase(),
          statement: "Isolated test.",
        },
      },
      {
        chainId: 34348,
        issuerAddress: org,
        verifyingContract: org,
        signDigest: (hash) => signer.sign({ hash }),
      },
    );
    const requester = organization
      ? privateKeyToAccount(generatePrivateKey()).address
      : person.address;
    let authorized = true;
    const intent: Publication = {
      person: requester,
      ...(organization && { organization: person.address }),
      hash: credentialHash(vc),
      type: "EvidenceCredential",
      handle: organization ? "test.org" : "test.me",
      expires: Date.now() / 1000 + 300,
    };
    const assertion = personalAssertion(intent);
    const ticket = "a".repeat(64),
      digest = ("0x" + "b".repeat(64)) as Hex;
    const rows = new Map<string, string>();
    let published = false;
    const deps: PublicationDeps = {
      store: {
        get: async (k: string) => JSON.parse(rows.get(k) ?? "null"),
        put: async (k: string, v: string) => {
          rows.set(k, v);
        },
      } as never,
      mayApproveOrganization: async (token, account) =>
        authorized && token === "home" && account === person.address,
      resolve: async () => intent,
      authenticate: async (t, s) =>
        t === (s === "propose" ? "app" : "home") ? requester : null,
      verify: classifiedSignatureVerifier({
        getCode: async () => "0x6000",
        readContract: async ({
          address,
          args: [hash, signature],
        }: {
          address: Address;
          args: [Hex, Hex];
        }) =>
          (await recoverAddress({ hash, signature })).toLowerCase() ===
          (address.toLowerCase() === org.toLowerCase()
            ? signer.address
            : address
          ).toLowerCase()
            ? "0x1626ba7e"
            : "0xffffffff",
      }),
      read: async () => (published ? "valid" : "absent"),
      build: vi.fn(async (sender, callData) =>
        Response.json({
          ok: true,
          userOp: { sender, callData, initCode: "0x" },
          userOpHash: digest,
        }),
      ),
      submit: vi.fn(async (op) => {
        expect(
          await recoverAddress({
            hash: digest,
            signature: op.signature as Hex,
          }),
        ).toBe(person.address);
        published = true;
        return Response.json({ ok: true });
      }),
    };
    const call = (
      step: string,
      token: string,
      extra: object = {},
      agent: Address = person.address,
    ) =>
      personPublication(
        agent,
        "Bearer " + token,
        { id: "1", data: { skill: publicationSkill, step, ticket, ...extra } },
        deps,
        intent.handle,
      );
    expect((await call("propose", "app", {}, org)).status).toBe(403);
    expect(
      ((await (await call("propose", "app")).json()) as any).result.message
        .parts[0].data.status,
    ).toBe("approval-required");
    if (organization) {
      authorized = false;
      expect((await call("build", "home")).status).toBe(403);
      authorized = true;
    }
    const consent = await person.sign({ hash: assertion.digest });
    expect((await call("build", "app", { document: vc, consent })).status).toBe(
      403,
    );
    expect(
      (
        await call("build", "home", {
          document: { ...vc, type: ["wrong"] },
          consent,
        })
      ).status,
    ).toBe(403);
    const b = (
      (await (
        await call("build", "home", { document: vc, consent })
      ).json()) as any
    ).result.message.parts[0].data;
    expect(b.userOp.callData).toBe(assertion.callData(consent));
    expect(deps.submit).not.toHaveBeenCalled();
    const op = {
      operation: b.operation,
      signature: await person.sign({ hash: digest }),
    };
    for (let i = 0; i < 2; i++)
      expect(
        ((await (await call("submit", "home", op)).json()) as any).result
          .message.parts[0].data.uid,
      ).toBe(assertion.uid);
    expect(deps.submit).toHaveBeenCalledTimes(1);
  },
);
