import { describe, expect, it } from 'vitest';
import { signWebhookPayload, verifyWebhookSignature } from '../src/security/hmac.js';
import { assertSafeWebhookUrl } from '../src/security/ssrf.js';
import {
  classifyHttpResponse,
  computeRetryDelayMs,
  parseRetryAfterMs,
} from '../src/worker/backoff.js';

describe('HMAC signing & verification', () => {
  const secret = 'whsec_test_secret_12345';
  const body = JSON.stringify({ id: 'evt_1', amount: 5000 });

  it('signs and verifies a valid payload within timestamp tolerance', () => {
    const now = 1_700_000_000;
    const header = signWebhookPayload(secret, now, body);
    expect(header).toMatch(/^t=1700000000,v1=[a-f0-9]{64}$/);
    expect(verifyWebhookSignature(secret, header, body, 300, now + 10)).toBe(true);
  });

  it('rejects tampered payload, wrong secret, or expired timestamp', () => {
    const now = 1_700_000_000;
    const header = signWebhookPayload(secret, now, body);

    expect(verifyWebhookSignature(secret, header, '{"tampered":true}', 300, now)).toBe(
      false,
    );
    expect(verifyWebhookSignature('whsec_wrong', header, body, 300, now)).toBe(false);
    expect(verifyWebhookSignature(secret, header, body, 300, now + 301)).toBe(false);
  });
});

describe('HTTP classification & exponential backoff', () => {
  it('classifies 2xx, transient 408/429/5xx, and permanent 4xx correctly', () => {
    expect(classifyHttpResponse(200)).toBe('delivered');
    expect(classifyHttpResponse(204)).toBe('delivered');
    expect(classifyHttpResponse(408)).toBe('retryable');
    expect(classifyHttpResponse(429)).toBe('retryable');
    expect(classifyHttpResponse(500)).toBe('retryable');
    expect(classifyHttpResponse(503)).toBe('retryable');
    expect(classifyHttpResponse(400)).toBe('permanent_failure');
    expect(classifyHttpResponse(401)).toBe('permanent_failure');
    expect(classifyHttpResponse(404)).toBe('permanent_failure');
    expect(classifyHttpResponse(302)).toBe('permanent_failure');
  });

  it('computes bounded exponential backoff with jitter and Retry-After support', () => {
    const delay1 = computeRetryDelayMs(1, { baseDelayMs: 1000, random: () => 0 });
    const delay3 = computeRetryDelayMs(3, { baseDelayMs: 1000, random: () => 1 });
    expect(delay1).toBe(500);
    expect(delay3).toBe(4000);

    const withRetryAfter = computeRetryDelayMs(1, {
      baseDelayMs: 1000,
      retryAfterHeader: '12',
      random: () => 0,
    });
    expect(withRetryAfter).toBe(12_000);
    expect(parseRetryAfterMs('5')).toBe(5000);
  });
});

describe('SSRF protection', () => {
  it('blocks private/loopback targets when allowPrivateTargets is false', async () => {
    await expect(
      assertSafeWebhookUrl('http://127.0.0.1:8080/hook', false),
    ).rejects.toThrow();
    await expect(
      assertSafeWebhookUrl('http://169.254.169.254/latest/meta-data', false),
    ).rejects.toThrow();
    await expect(
      assertSafeWebhookUrl('http://10.0.0.5/internal', false),
    ).rejects.toThrow();
    await expect(
      assertSafeWebhookUrl('http://localhost:3000/hook', false),
    ).rejects.toThrow();
    await expect(
      assertSafeWebhookUrl('file:///etc/passwd', true),
    ).rejects.toThrow();
  });

  it('allows loopback targets when allowPrivateTargets is true (local dev/tests)', async () => {
    const parsed = await assertSafeWebhookUrl('http://127.0.0.1:8080/hook', true);
    expect(parsed.hostname).toBe('127.0.0.1');
  });
});
