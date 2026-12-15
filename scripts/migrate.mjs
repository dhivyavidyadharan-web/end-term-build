import { readFileSync } from "node:fs";
import { neon } from "@neondatabase/serverless";
const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL not set"); process.exit(1); }
const sql = neon(url);
const stmts = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8").split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
for (const s of stmts) await sql.query(s);
console.log(`applied ${stmts.length} statements`);
