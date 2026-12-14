import { describe, it, expect, afterEach } from "vitest";
import { assertPaper, PAPER_BASE } from "@/lib/alpaca";

describe("paper-only guard", () => {
  const prev = process.env.ALPACA_BASE_URL;
  afterEach(() => {
    if (prev === undefined) delete process.env.ALPACA_BASE_URL;
    else process.env.ALPACA_BASE_URL = prev;
  });
  it("allows the paper endpoint (with or without trailing slash) and unset", () => {
    delete process.env.ALPACA_BASE_URL;
    expect(() => assertPaper()).not.toThrow();
    process.env.ALPACA_BASE_URL = PAPER_BASE + "/";
    expect(() => assertPaper()).not.toThrow();
  });
  it("refuses the live endpoint and look-alikes", () => {
    for (const u of ["https://api.alpaca.markets", "https://paper-api.alpaca.markets.evil.com", "http://paper-api.alpaca.markets"]) {
      process.env.ALPACA_BASE_URL = u;
      expect(() => assertPaper()).toThrow(/SAFETY/);
    }
  });
});
