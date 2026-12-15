import { timingSafeEqual } from "node:crypto";
import { after } from "next/server";
import { buildDeps, GEMINI_MODEL } from "@/jobs/compose";
import { runTick } from "@/jobs/tick";

export const maxDuration = 60;

function authorised(req: Request): boolean {
  const secret = process.env.TICK_SECRET;
  if (!secret) return false;
  const got = req.headers.get("authorization") ?? "";
  const want = `Bearer ${secret}`;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Returns 202 immediately; the work runs after the response so schedulers do not time out. */
export async function POST(req: Request) {
  if (!authorised(req)) return new Response("unauthorised", { status: 401 });
  after(async () => {
    try {
      const deps = buildDeps();
      const s = await runTick(deps, GEMINI_MODEL());
      console.log("tick", JSON.stringify({ ran: s.ran, reason: s.reason, phases: Object.fromEntries(Object.entries(s.phases).map(([k, v]) => [k, v.ok])) }));
    } catch (e) {
      console.error("tick failed to start:", (e as Error).message.slice(0, 120)); // no secrets in messages
    }
  });
  return Response.json({ accepted: true }, { status: 202 });
}
export const GET = POST;
