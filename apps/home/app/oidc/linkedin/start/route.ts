import { makeEnv } from "../../../_lib/env";
import { startLinkedIn } from "../../../../server/connect/linkedin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = async (request: Request) =>
  startLinkedIn(
    { request, env: makeEnv() },
    await request.json().catch(() => null),
  );
