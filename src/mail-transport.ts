// Outbound transactional mail transports for sign-in links and invitations.
// No Worker-only imports, so node tests load this module directly.

const RESEND_DEFAULT_URL = 'https://api.resend.com/emails';
const MAIL_TIMEOUT_MS = 10_000;

export interface MailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
}

export interface MailSender {
  send(message: MailMessage): Promise<unknown>;
}

export interface MailTransportEnv {
  RESEND_API_KEY?: string;
  RESEND_API_URL?: string;
  EMAIL_WEBHOOK_URL?: string;
  EMAIL_WEBHOOK_TOKEN?: string;
  EMAIL?: MailSender;
}

type ResolvedTransport =
  | { kind: 'resend'; url: string; apiKey: string }
  | { kind: 'webhook'; url: string; token: string }
  | { kind: 'binding'; email: MailSender }
  | { kind: 'invalid'; reason: string }
  | { kind: 'none' };

function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
}

function parseResendUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return RESEND_DEFAULT_URL;
  try {
    const url = new URL(trimmed);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && isLoopbackHost(url.hostname) && !url.username && !url.password) {
      return url.toString();
    }
  } catch {
    // Malformed URL.
  }
  return null;
}

function parseWebhookUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.username || url.password) return null;
    if (url.protocol === 'https:') return url.toString();
    if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.toString();
  } catch {
    // Malformed URL.
  }
  return null;
}

function resolveTransport(env: MailTransportEnv): ResolvedTransport {
  const resendKey = env.RESEND_API_KEY?.trim() ?? '';
  if (resendKey) {
    const url = parseResendUrl(env.RESEND_API_URL);
    if (!url) return { kind: 'invalid', reason: 'Invalid Resend API URL' };
    return { kind: 'resend', url, apiKey: resendKey };
  }

  const webhookRaw = env.EMAIL_WEBHOOK_URL?.trim() ?? '';
  if (webhookRaw) {
    const url = parseWebhookUrl(webhookRaw);
    if (!url) return { kind: 'invalid', reason: 'Invalid email webhook URL' };
    return { kind: 'webhook', url, token: env.EMAIL_WEBHOOK_TOKEN?.trim() ?? '' };
  }

  if (env.EMAIL && typeof env.EMAIL.send === 'function') {
    return { kind: 'binding', email: env.EMAIL };
  }

  return { kind: 'none' };
}

/** True when a valid production outbound mail transport is configured. */
export function hasMailTransport(env: MailTransportEnv): boolean {
  const transport = resolveTransport(env);
  return transport.kind === 'resend' || transport.kind === 'webhook' || transport.kind === 'binding';
}

async function postJson(
  provider: string,
  url: string,
  headers: Record<string, string>,
  payload: unknown,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(MAIL_TIMEOUT_MS),
    });
  } catch {
    throw new Error(`${provider} delivery failed`);
  }

  try {
    await res.body?.cancel();
  } catch {
    // Ignore body cancellation errors.
  }

  if ((res.status >= 300 && res.status < 400) || (res.type as string) === 'opaqueredirect') {
    throw new Error(`${provider} redirect rejected`);
  }
  if (!res.ok) {
    throw new Error(`${provider} delivery failed (status ${res.status})`);
  }
}

/** Send one plain-text email using the highest-priority configured transport. */
export async function sendMail(env: MailTransportEnv, message: MailMessage): Promise<void> {
  const transport = resolveTransport(env);
  switch (transport.kind) {
    case 'resend':
      await postJson(
        'Resend',
        transport.url,
        { Authorization: `Bearer ${transport.apiKey}` },
        { from: message.from, to: [message.to], subject: message.subject, text: message.text },
      );
      return;
    case 'webhook': {
      const headers: Record<string, string> = {};
      if (transport.token) headers.Authorization = `Bearer ${transport.token}`;
      await postJson(
        'Email webhook',
        transport.url,
        headers,
        { from: message.from, to: message.to, subject: message.subject, text: message.text },
      );
      return;
    }
    case 'binding':
      try {
        await transport.email.send({
          from: message.from,
          to: message.to,
          subject: message.subject,
          text: message.text,
        });
      } catch {
        throw new Error('Cloudflare email delivery failed');
      }
      return;
    case 'invalid':
      throw new Error(transport.reason);
    case 'none':
      throw new Error('No mail transport configured');
  }
}
