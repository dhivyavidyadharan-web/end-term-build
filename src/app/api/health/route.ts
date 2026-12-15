import { neon } from "@neondatabase/serverless";


export async function GET() {
  try {
    const sql = neon(process.env.DATABASE_URL ?? "");
    const r = await sql`SELECT max(at) AS at FROM job_runs`;
    const at = r[0]?.at ? new Date(r[0].at as string) : null;
    const ageSec = at ? Math.round((Date.now() - at.getTime()) / 1000) : null;
    return Response.json({ database: "up", lastTickAt: at?.toISOString() ?? null, lastTickAgeSec: ageSec });
  } catch {
    return Response.json({ database: "down", lastTickAt: null, lastTickAgeSec: null }, { status: 503 });
  }
}
