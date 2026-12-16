import { DEFAULT_RULES, RULE_BOUNDS, type Rules } from "../contracts/config";
import type { Deps, InboundMail } from "../contracts/types";

const KEYS = Object.keys(RULE_BOUNDS) as (keyof typeof RULE_BOUNDS)[];

export type Parsed = { ok: true; changes: Partial<Rules>; summary: string[] } | { ok: false; reason: string };

/** Fixed-code parser. The AI is never involved. Accepts only SET key=value, STOP_BUYING, RESUME_BUYING lines. */
export function parsePolicy(body: string): Parsed {
  const changes: Partial<Rules> = {};
  const summary: string[] = [];
  const lines = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith(">") && !l.startsWith("--"));
  const cmdLines = lines.filter((l) => /^(SET\s|STOP_BUYING$|RESUME_BUYING$)/i.test(l));
  if (cmdLines.length === 0) return { ok: false, reason: "no valid command lines" };
  for (const l of cmdLines) {
    if (/^STOP_BUYING$/i.test(l)) {
      changes.buyingPaused = true;
      summary.push("buyingPaused = true");
    } else if (/^RESUME_BUYING$/i.test(l)) {
      changes.buyingPaused = false;
      summary.push("buyingPaused = false");
    } else {
      const m = /^SET\s+([A-Za-z]+)\s*=\s*([0-9.]+)$/i.exec(l);
      if (!m) return { ok: false, reason: `malformed line: ${l.slice(0, 60)}` };
      const key = KEYS.find((k) => k.toLowerCase() === m[1].toLowerCase());
      if (!key) return { ok: false, reason: `key not allowed: ${m[1].slice(0, 30)}` };
      const val = Number(m[2]);
      const b = RULE_BOUNDS[key];
      if (!Number.isFinite(val) || val < b.min || val > b.max) return { ok: false, reason: `${key}=${m[2]} outside allowed ${b.min}..${b.max}` };
      changes[key] = val;
      summary.push(`${key} = ${val}`);
    }
  }
  return { ok: true, changes, summary };
}

/** Fixed-code check of an AI-proposed change: same keys, same hard bounds as the SET command. */
export function validateProposal(proposal: Record<string, unknown>): Parsed {
  const changes: Partial<Rules> = {};
  const summary: string[] = [];
  for (const [k, v] of Object.entries(proposal)) {
    if (k === "buyingPaused") {
      if (typeof v !== "boolean") return { ok: false, reason: "buyingPaused must be true or false" };
      changes.buyingPaused = v;
      summary.push(`buyingPaused = ${v}`);
      continue;
    }
    const key = KEYS.find((x) => x === k);
    if (!key) return { ok: false, reason: `key not allowed: ${k.slice(0, 30)}` };
    if (typeof v !== "number" || !Number.isFinite(v)) return { ok: false, reason: `${key} is not a number` };
    const b = RULE_BOUNDS[key];
    if (v < b.min || v > b.max) return { ok: false, reason: `${key}=${v} is outside the allowed range ${b.min}..${b.max} (the committee limits)` };
    changes[key] = v;
    summary.push(`${key} = ${v}`);
  }
  if (summary.length === 0) return { ok: false, reason: "no recognised rule change in the email" };
  return { ok: true, changes, summary };
}

function addressOf(from: string): string {
  const m = /<([^>]+)>/.exec(from);
  return (m ? m[1] : from).trim().toLowerCase();
}

/** Sender must equal POLICY_SENDER exactly, DKIM must pass, and the signing domain must align with From. */
export function verifySender(mail: InboundMail, policySender: string): { ok: boolean; reason: string } {
  const addr = addressOf(mail.from);
  if (!policySender || addr !== policySender.trim().toLowerCase()) return { ok: false, reason: "sender is not the authorised address" };
  if (!mail.dkim.pass) return { ok: false, reason: "DKIM did not pass" };
  const fromDomain = addr.split("@")[1];
  const sig = (mail.dkim.domain ?? "").toLowerCase();
  if (!sig || !(fromDomain === sig || fromDomain.endsWith("." + sig) || sig.endsWith("." + fromDomain))) {
    return { ok: false, reason: "DKIM domain does not align with From domain" };
  }
  return { ok: true, reason: "verified" };
}

/** Phase 3. Everything is stored; each Message-ID is processed once. */
export async function processPolicyEmails(deps: Deps): Promise<{ seen: number; applied: number }> {
  const out = { seen: 0, applied: 0 };
  const inbox = await deps.mail.fetchInbound();
  for (const m of inbox) {
    if (await deps.store.policyEmailSeen(m.messageId)) continue;
    out.seen++;
    const v = verifySender(m, deps.env.policySender);
    if (!v.ok) {
      await deps.store.savePolicyEmail({ messageId: m.messageId, from: m.from, subject: m.subject, body: m.text.slice(0, 4000), accepted: false, reason: v.reason, changes: null });
      continue; // logged and ignored, no reply
    }
    let parsed = parsePolicy(m.text);
    let viaAi = false;
    if (!parsed.ok && parsed.reason === "no valid command lines" && deps.ai.interpretPolicy) {
      // Plain-English email from the verified sender: the AI only proposes; fixed code validates and applies.
      const r = await deps.ai.interpretPolicy(`${m.subject}\n${m.text}`);
      if (r.proposal) {
        parsed = validateProposal(r.proposal);
        viaAi = parsed.ok || parsed.reason !== "no recognised rule change in the email";
      }
    }
    if (!parsed.ok) {
      await deps.store.savePolicyEmail({ messageId: m.messageId, from: m.from, subject: m.subject, body: m.text.slice(0, 4000), accepted: false, reason: parsed.reason, changes: null });
      await deps.mail.send(deps.env.policySender, "Re: " + m.subject, `No rule was changed: ${parsed.reason}.\nYou can write it in plain English, or use: SET key=value (${KEYS.join(", ")}), STOP_BUYING, RESUME_BUYING. Values are fractions (0.05 = 5%).`).catch(() => undefined);
      continue;
    }
    const cur = await deps.store.getRules();
    const next: Rules = { ...DEFAULT_RULES, ...cur, ...parsed.changes };
    await deps.store.setRules(next, `email:${m.messageId}`);
    await deps.store.savePolicyEmail({ messageId: m.messageId, from: m.from, subject: m.subject, body: m.text.slice(0, 4000), accepted: true, reason: viaAi ? "applied (plain-English, validated by fixed code)" : "applied", changes: parsed.summary.join("; ") });
    out.applied++;
    await deps.mail.send(deps.env.policySender, "Re: " + m.subject, `Applied:\n${parsed.summary.join("\n")}`).catch(() => undefined);
  }
  return out;
}
