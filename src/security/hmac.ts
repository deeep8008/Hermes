import crypto from 'node:crypto';

const SIGNATURE_PREFIX = 'v1';

/**
 * Compute Stripe-style HMAC-SHA256 signature header: `t=<unix_sec>,v1=<hex>`.
 * Signing `${timestampSec}.${rawBody}` binds the timestamp to the payload to prevent replay attacks.
 */
export function signWebhookPayload(
  secret: string,
  timestampSec: number,
  rawBody: string,
): string {
  const signedContent = `${timestampSec}.${rawBody}`;
  const digest = crypto
    .createHmac('sha256', secret)
    .update(signedContent, 'utf8')
    .digest('hex');
  return `t=${timestampSec},${SIGNATURE_PREFIX}=${digest}`;
}

/** Verify a `t=<unix_sec>,v1=<hex>` signature header in constant time. */
export function verifyWebhookSignature(
  secret: string,
  headerValue: string,
  rawBody: string,
  toleranceSec = 300,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  const parts = new Map<string, string>();
  for (const segment of headerValue.split(',')) {
    const eqIndex = segment.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = segment.slice(0, eqIndex).trim();
    const val = segment.slice(eqIndex + 1).trim();
    parts.set(key, val);
  }

  const tsRaw = parts.get('t');
  const providedSig = parts.get(SIGNATURE_PREFIX);
  if (!tsRaw || !providedSig) return false;

  const timestampSec = Number(tsRaw);
  if (!Number.isInteger(timestampSec)) return false;
  if (Math.abs(nowSec - timestampSec) > toleranceSec) return false;

  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${rawBody}`, 'utf8')
    .digest('hex');

  const providedBuf = Buffer.from(providedSig, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (providedBuf.length === 0 || providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}
