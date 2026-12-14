import type { OutboundMessage } from "@cloud-mail-mcp/module-sdk";
import MailComposer from "nodemailer/lib/mail-composer/index.js";

/** The RFC 5322 source of an outgoing message. */
export async function composeMessage(
  msg: OutboundMessage,
  messageId: string,
  keepBcc: boolean,
  extra: { date?: Date; headers?: Record<string, string> } = {},
): Promise<Buffer> {
  const fmt = (a: { name?: string; email: string }) =>
    a.name ? { name: a.name, address: a.email } : a.email;
  const mail = new MailComposer({
    messageId,
    from: fmt(msg.from),
    to: msg.to.map(fmt),
    cc: msg.cc?.map(fmt),
    bcc: msg.bcc?.map(fmt),
    replyTo: msg.replyTo?.map(fmt),
    subject: msg.subject,
    text: msg.text,
    html: msg.html,
    inReplyTo: msg.inReplyTo,
    references: msg.references,
    attachments: msg.attachments?.map((a) => ({
      filename: a.filename,
      content: a.content,
      contentType: a.contentType,
      cid: a.contentId,
    })),
    ...extra,
  }).compile();
  mail.keepBcc = keepBcc;
  return mail.build();
}
