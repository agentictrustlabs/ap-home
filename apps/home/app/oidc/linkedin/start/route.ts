import { makeEnv } from "../../../_lib/env";
import { startBadge } from "../../../../server/connect/linkedin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const POST = async (request: Request) =>
  startBadge(
    { request, env: makeEnv() },
    await request.json().catch(() => null),
  );
