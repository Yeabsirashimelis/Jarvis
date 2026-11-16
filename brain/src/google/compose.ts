/** Builds a plain-text email in the format Gmail's API expects (RFC 2822, base64url). */

export interface Outgoing {
  to: string[];
  cc?: string[];
  subject: string;
  body: string;
  /** Message-ID of the email being answered, so it threads as a reply. */
  inReplyTo?: string;
  references?: string;
}

const ADDRESS = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

/** Pulls the bare address out of `Name <a@b.com>`, or returns it if it already is one. */
export function addressOf(value: string): string | null {
  const inner = value.match(/<([^>]+)>/)?.[1] ?? value;
  const address = inner.trim().replace(/^mailto:/i, "");
  return ADDRESS.test(address) ? address : null;
}

/** Splits "a@b.com, Name <c@d.com>" or a list into checked addresses; null if any isn't one. */
export function addressList(input: unknown): string[] | null {
  const items = (Array.isArray(input) ? input : String(input ?? "").split(/[,;]/)).map((v) => String(v).trim()).filter(Boolean);
  const addresses = items.map(addressOf);
  return addresses.every((a): a is string => a !== null) ? [...new Set(addresses)] : null;
}

/** RFC 2047: headers carry only ASCII, so other text is base64-encoded in place. */
function encodeHeader(value: string): string {
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** Keeps a header value on one line, so nothing can sneak in an extra header. */
function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

/** "Re: Hello" stays as is; anything else gains one "Re: ". */
export function replySubject(subject: string): string {
  const clean = oneLine(subject) || "(no subject)";
  return /^re:/i.test(clean) ? clean : `Re: ${clean}`;
}

export function buildMessage(mail: Outgoing): string {
  const body = mail.body.replace(/\r?\n/g, "\r\n");
  const encoded = Buffer.from(body, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const headers = [
    `To: ${mail.to.join(", ")}`,
    ...(mail.cc?.length ? [`Cc: ${mail.cc.join(", ")}`] : []),
    `Subject: ${encodeHeader(oneLine(mail.subject))}`,
    ...(mail.inReplyTo ? [`In-Reply-To: ${oneLine(mail.inReplyTo)}`] : []),
    ...(mail.inReplyTo ? [`References: ${oneLine([mail.references, mail.inReplyTo].filter(Boolean).join(" "))}`] : []),
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];
  return `${headers.join("\r\n")}\r\n\r\n${encoded}`;
}

/** The message, encoded for the API's `raw` field. */
export function rawMessage(mail: Outgoing): string {
  return Buffer.from(buildMessage(mail), "utf8").toString("base64url");
}
