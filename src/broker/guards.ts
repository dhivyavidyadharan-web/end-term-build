import { PAPER_BASE_URL } from "../contracts/config";
import type { Broker } from "../contracts/types";

export class SafetyError extends Error {}

/** Invariant 9: refuse any broker base URL other than the Alpaca paper endpoint. */
export function assertPaperUrl(url: string | undefined | null): void {
  const clean = (url ?? "").trim().replace(/\/+$/, "");
  if (clean !== PAPER_BASE_URL) {
    throw new SafetyError("SAFETY: broker base URL is not the Alpaca paper endpoint. Refusing all broker use.");
  }
}

/** Refuse to trade unless the account number matches the expected one. Missing expectation also refuses. */
export async function assertExpectedAccount(broker: Broker, expected: string | null): Promise<void> {
  if (!expected) throw new SafetyError("SAFETY: ALPACA_EXPECTED_ACCOUNT is not set. Refusing to trade.");
  const acct = await broker.getAccount();
  if (acct.accountNumber !== expected) {
    throw new SafetyError("SAFETY: broker account does not match ALPACA_EXPECTED_ACCOUNT. Refusing to trade.");
  }
}
