import { AlpacaBroker } from "../broker/alpaca";
import { DEFAULT_PILOT } from "../contracts/config";
import type { Deps, Mailer } from "../contracts/types";
import { GeminiReader } from "../intel/gemini";
import { GmailMailer } from "../mail/gmail";
import { AlpacaNews, NasdaqHalts, PrNewswire, SecEightK } from "../news/sources";
import { NeonStore } from "./store-neon";

const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};
const opt = (k: string) => process.env[k] || null;

export const GEMINI_MODEL = () => opt("GEMINI_MODEL") ?? "unset";

/** Build real dependencies from environment variables. Throws (without leaking values) if one is missing. */
export function buildDeps(): Deps {
  const paperUrl = opt("ALPACA_BASE_URL") ?? "https://paper-api.alpaca.markets";
  const keyId = need("ALPACA_KEY_ID");
  const secret = need("ALPACA_SECRET_KEY");
  const mailer: Mailer = opt("GMAIL_USER") && opt("GMAIL_APP_PASSWORD")
    ? new GmailMailer(need("GMAIL_USER"), need("GMAIL_APP_PASSWORD"))
    : { send: async () => { throw new Error("mail not configured"); }, fetchInbound: async () => [] };
  return {
    // AlpacaBroker's constructor asserts the paper URL: a live URL throws here and the tick does nothing.
    broker: new AlpacaBroker({ keyId, secret, baseUrl: paperUrl }),
    store: new NeonStore(need("DATABASE_URL")),
    ai: new GeminiReader({ apiKey: opt("GEMINI_API_KEY") ?? "", model: GEMINI_MODEL() }),
    sources: [new SecEightK(opt("SEC_USER_AGENT") ?? "AnchorlinePilot unknown@example.com"), new PrNewswire(), new AlpacaNews(keyId, secret)],
    halts: new NasdaqHalts(),
    mail: mailer,
    now: () => new Date(),
    env: {
      paperUrl,
      expectedAccount: opt("ALPACA_EXPECTED_ACCOUNT"),
      killSwitch: process.env.KILL_SWITCH === "true",
      dryRun: process.env.DRY_RUN !== "false", // default ON until explicitly turned off
      pilotStart: opt("PILOT_START") ?? DEFAULT_PILOT.start,
      pilotEnd: opt("PILOT_END") ?? DEFAULT_PILOT.end,
      reportTo: opt("REPORT_TO") ?? "",
      policySender: opt("POLICY_SENDER") ?? "",
    },
  };
}
