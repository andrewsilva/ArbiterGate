import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { ProviderType } from '@arbitergate/contracts';
import { ProviderError } from './errors.js';

export interface SsrfGuardOptions {
  /** Allow loopback / private RFC1918 / ULA addresses (metadata endpoints are STILL always blocked). */
  allowPrivateHosts?: boolean;
  /** Explicit hostnames or IP literals allowed even when private (e.g. ["127.0.0.1", "localhost"]). */
  allowedPrivateHosts?: string[];
  /** Resolve DNS and verify resolved IPs against private/metadata blocks. Defaults to false for sync guard. */
  checkDns?: boolean;
}

const METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
]);

const METADATA_IPS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '169.254.169.253',
  '100.100.100.200',
  'fd00:ec2::254',
]);

function stripBrackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function normalizeHost(hostname: string): string {
  return stripBrackets(hostname).toLowerCase().replace(/\.$/, '');
}

function parseIpv4(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      return null;
    }
    const n = Number(part);
    if (n < 0 || n > 255) {
      return null;
    }
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function extractMappedIpv4(ipv6: string): string | null {
  const lower = ipv6.toLowerCase();
  if (!lower.startsWith('::ffff:')) {
    return null;
  }
  const suffix = lower.slice('::ffff:'.length);
  if (parseIpv4(suffix)) {
    return suffix;
  }
  // Hex form e.g. ::ffff:a9fe:a9fe -> 169.254.169.254
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(suffix);
  if (hexMatch) {
    const hi = parseInt(hexMatch[1]!, 16);
    const lo = parseInt(hexMatch[2]!, 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

export function isCloudMetadataHost(rawHost: string): boolean {
  const host = normalizeHost(rawHost);
  if (METADATA_HOSTNAMES.has(host) || METADATA_IPS.has(host)) {
    return true;
  }
  const mapped = extractMappedIpv4(host);
  if (mapped && METADATA_IPS.has(mapped)) {
    return true;
  }
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = normalizeHost(rawIp);
  const ipVersion = isIP(ip);
  if (ipVersion === 4) {
    const octets = parseIpv4(ip);
    if (!octets) {
      return true;
    }
    const [a, b] = octets;
    if (a === 0) return true; // 0.0.0.0/8 unspecified
    if (a === 10) return true; // 10.0.0.0/8 RFC1918
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  if (ipVersion === 6) {
    const mapped = extractMappedIpv4(ip);
    if (mapped) {
      return isPrivateOrReservedIp(mapped);
    }
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // fc00::/7 ULA
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return true; // fe80::/10 link-local
    }
    if (ip.startsWith('ff')) return true; // multicast
    return false;
  }

  return false;
}

function isLocalHostname(host: string): boolean {
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  );
}

function isHostAllowlisted(host: string, options: SsrfGuardOptions): boolean {
  if (options.allowPrivateHosts) {
    return true;
  }
  if (!options.allowedPrivateHosts?.length) {
    return false;
  }
  return options.allowedPrivateHosts.some((allowed) => normalizeHost(allowed) === host);
}

function blockSsrf(provider: ProviderType, reason: string): never {
  throw new ProviderError({
    code: 'ssrf_blocked',
    provider,
    httpStatus: 403,
    retryable: false,
    message: `SSRF guard blocked upstream URL: ${reason}`,
  });
}

export function assertSafeEndpointUrl(
  rawUrl: string,
  options: SsrfGuardOptions = {},
  provider: ProviderType = 'openai-compatible'
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    blockSsrf(provider, 'invalid URL syntax');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    blockSsrf(provider, `unsupported protocol "${parsed.protocol}" (only http/https allowed)`);
  }

  if (parsed.username || parsed.password) {
    blockSsrf(provider, 'URL credentials are not permitted');
  }

  const host = normalizeHost(parsed.hostname);
  if (!host) {
    blockSsrf(provider, 'missing hostname');
  }

  // Cloud metadata endpoints are ALWAYS blocked even when private hosts are allowlisted.
  if (isCloudMetadataHost(host)) {
    blockSsrf(provider, `cloud metadata host "${host}" is strictly forbidden`);
  }

  const ipVersion = isIP(host);
  if (ipVersion !== 0) {
    if (isPrivateOrReservedIp(host) && !isHostAllowlisted(host, options)) {
      blockSsrf(provider, `private or reserved IP "${host}" is not allowlisted`);
    }
    return parsed;
  }

  if (isLocalHostname(host) && !isHostAllowlisted(host, options)) {
    blockSsrf(provider, `local hostname "${host}" is not allowlisted`);
  }

  return parsed;
}

export async function assertSafeEndpointUrlWithDns(
  rawUrl: string,
  options: SsrfGuardOptions = {},
  provider: ProviderType = 'openai-compatible'
): Promise<URL> {
  const parsed = assertSafeEndpointUrl(rawUrl, options, provider);
  const host = normalizeHost(parsed.hostname);

  if (isIP(host) !== 0 || !options.checkDns) {
    return parsed;
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    return parsed;
  }

  for (const entry of addresses) {
    if (isCloudMetadataHost(entry.address)) {
      blockSsrf(provider, `hostname "${host}" resolved to forbidden cloud metadata IP`);
    }
    if (isPrivateOrReservedIp(entry.address) && !isHostAllowlisted(host, options)) {
      blockSsrf(provider, `hostname "${host}" resolved to private or reserved IP`);
    }
  }

  return parsed;
}
