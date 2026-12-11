import dns from 'node:dns/promises';
import net from 'node:net';

/** Convert an IPv4 address string to a 32-bit unsigned integer. */
function ipv4ToInt(ip: string): number | null {
  const octets = ip.split('.');
  if (octets.length !== 4) return null;
  let result = 0;
  for (const octet of octets) {
    const num = Number(octet);
    if (!Number.isInteger(num) || num < 0 || num > 255) return null;
    result = (result << 8) | num;
  }
  return result >>> 0;
}

function isPrivateIpv4(ip: string): boolean {
  const addr = ipv4ToInt(ip);
  if (addr === null) return true;

  const ranges: Array<[number, number]> = [
    [0x00000000, 0x00ffffff], // 0.0.0.0/8 (unspecified)
    [0x0a000000, 0x0affffff], // 10.0.0.0/8 (RFC 1918)
    [0x64400000, 0x647fffff], // 100.64.0.0/10 (CGNAT)
    [0x7f000000, 0x7fffffff], // 127.0.0.0/8 (loopback)
    [0xa9fe0000, 0xa9feffff], // 169.254.0.0/16 (link-local / cloud metadata)
    [0xac100000, 0xac1fffff], // 172.16.0.0/12 (RFC 1918)
    [0xc0a80000, 0xc0a8ffff], // 192.168.0.0/16 (RFC 1918)
    [0xe0000000, 0xffffffff], // 224.0.0.0+ (multicast / reserved)
  ];

  return ranges.some(([start, end]) => addr >= start && addr <= end);
}

function isPrivateIp(ip: string): boolean {
  const normalized = ip.toLowerCase();

  if (net.isIPv4(normalized)) {
    return isPrivateIpv4(normalized);
  }

  if (net.isIPv6(normalized)) {
    if (normalized === '::1' || normalized === '::') return true;
    if (normalized.startsWith('::ffff:')) {
      return isPrivateIpv4(normalized.slice('::ffff:'.length));
    }
    // Unique local (fc00::/7) and link-local (fe80::/10)
    if (
      normalized.startsWith('fc') ||
      normalized.startsWith('fd') ||
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb')
    ) {
      return true;
    }
    return false;
  }

  return true;
}

/**
 * Validate that a webhook URL uses HTTP(S) and, unless private targets are explicitly
 * permitted (for local dev/testing), does not resolve to loopback or private network IPs.
 */
export async function assertSafeWebhookUrl(
  rawUrl: string,
  allowPrivateTargets: boolean,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid webhook URL: ${rawUrl}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported webhook protocol: ${parsed.protocol}`);
  }

  if (allowPrivateTargets) {
    return parsed;
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || hostname.endsWith('.local')) {
    throw new Error(`Private webhook hostname blocked: ${hostname}`);
  }

  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) {
      throw new Error(`Private webhook IP blocked: ${hostname}`);
    }
    return parsed;
  }

  const resolved = await dns.lookup(hostname, { all: true });
  if (resolved.length === 0) {
    throw new Error(`Unable to resolve webhook hostname: ${hostname}`);
  }

  for (const record of resolved) {
    if (isPrivateIp(record.address)) {
      throw new Error(
        `Webhook hostname ${hostname} resolved to blocked private IP ${record.address}`,
      );
    }
  }

  return parsed;
}
