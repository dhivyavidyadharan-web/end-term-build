import { timingSafeEqual } from "node:crypto";
import { buildDeps } from "@/jobs/compose";
import { runSelfTest, type SelfTestMode } from "@/jobs/selftest";

export const maxDuration = 60;

function authorised(req: Request): boolean {
  const secret = process.env.TICK_SECRET;
  if (!secret) return false;
  const a = Buffer.from(req.headers.get("authorization") ?? "");
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * POST /api/selftest                       safe mode: a limit order far below market is accepted, then cancelled. Never fills.
 * POST /api/selftest?mode=full&confirm=yes full round trip of 1 share (market hours only). Appears in the Alpaca history.
 */
export async function POST(req: Request) {
  if (!authorised(req)) return new Response("unauthorised", { status: 401 });
  const url = new URL(req.url);
  const mode: SelfTestMode = url.searchParams.get("mode") === "full" ? "full" : "safe";
  if (mode === "full" && url.searchParams.get("confirm") !== "yes") {
    return Response.json({ ok: false, error: "full mode places a real paper buy and sell of 1 share; add &confirm=yes" }, { status: 400 });
  }
  const result = await runSelfTest(buildDeps(), mode);
  return Response.json(result, { status: result.ok ? 200 : 500 });
}
