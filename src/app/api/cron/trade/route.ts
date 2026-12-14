import { authorized } from "@/lib/auth";
import { runTrade, withRun } from "@/lib/pipeline";

export const maxDuration = 60;

export async function GET(req: Request) {
  if (!authorized(req)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const r = await withRun("trade", runTrade);
  return Response.json(r, { status: r.ok ? 200 : 500 });
}
