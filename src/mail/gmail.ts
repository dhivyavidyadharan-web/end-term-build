import { ImapFlow } from "imapflow";
import { authenticate } from "mailauth";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import type { InboundMail, Mailer } from "../contracts/types";

export class GmailMailer implements Mailer {
  constructor(private user: string, private pass: string) {}

  async send(to: string, subject: string, text: string, html?: string) {
    const t = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user: this.user, pass: this.pass } });
    await t.sendMail({ from: `Anchorline <${this.user}>`, to, subject, text, html });
  }

  /** Recent inbox messages with DKIM verified on the raw bytes. Message-ID dedupe happens in the store. */
  async fetchInbound(): Promise<InboundMail[]> {
    const client = new ImapFlow({ host: "imap.gmail.com", port: 993, secure: true, auth: { user: this.user, pass: this.pass }, logger: false });
    const out: InboundMail[] = [];
    await client.connect();
    try {
      const lock = await client.getMailboxLock("INBOX");
      try {
        const since = new Date(Date.now() - 3 * 86400_000);
        for await (const msg of client.fetch({ since }, { source: true, envelope: true })) {
          if (!msg.source) continue;
          const raw = msg.source;
          const parsed = await simpleParser(raw);
          const auth = await authenticate(raw, { trustReceived: false });
          const dk = auth.dkim?.results?.find((r) => r.status?.result === "pass");
          out.push({
            messageId: parsed.messageId ?? `${msg.uid}@${this.user}`,
            from: parsed.from?.value?.[0]?.address ?? "",
            subject: parsed.subject ?? "",
            text: parsed.text ?? "",
            receivedAt: parsed.date ?? new Date(),
            dkim: { pass: !!dk, domain: dk?.signingDomain ?? null },
          });
        }
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
    return out;
  }
}
