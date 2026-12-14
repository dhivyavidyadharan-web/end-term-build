import { authorized } from "@/lib/auth";
import { runIngest, withRun } from "@/lib/pipeline";

export const maxDuration = 60;

export async function GET(req: Request) {
  if (!authorized(req)) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  const r = await withRun("ingest", runIngest);
  return Response.json(r, { status: r.ok ? 200 : 500 });
}
