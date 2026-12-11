import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import { MCPForgeError } from './errors.js';

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: 4 | 6 }>>;

export interface OutboundNetworkPolicy {
  allowLoopback?: boolean;
  allowPrivateNetwork?: boolean;
  lookupFn?: DnsLookupFn;
  maxRedirects?: number;
}

export interface ValidatedRemoteTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

const DEFAULT_MAX_REDIRECTS = 5;

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = stripIpv6Brackets(hostname).toLowerCase();
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized.endsWith('.localhost')
  );
}

function parseIpv4Int(ip: string): number | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    return undefined;
  }
  let acc = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      return undefined;
    }
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) {
      return undefined;
    }
    acc = (acc << 8) | num;
  }
  return acc >>> 0;
}

function inIpv4Cidr(ipInt: number, baseIp: string, prefixLen: number): boolean {
  const baseInt = parseIpv4Int(baseIp);
  if (baseInt === undefined) {
    return false;
  }
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

function isBlockedIpv4(
  ip: string,
  options: { allowLoopback: boolean; allowPrivateNetwork: boolean }
): boolean {
  const ipInt = parseIpv4Int(ip);
  if (ipInt === undefined) {
    return true;
  }

  // Always block unspecified, link-local/metadata, multicast, and reserved/broadcast.
  if (
    inIpv4Cidr(ipInt, '0.0.0.0', 8) ||
    inIpv4Cidr(ipInt, '224.0.0.0', 4) ||
    inIpv4Cidr(ipInt, '240.0.0.0', 4)
  ) {
    return true;
  }

  if (inIpv4Cidr(ipInt, '127.0.0.0', 8)) {
    return !options.allowLoopback && !options.allowPrivateNetwork;
  }

  if (inIpv4Cidr(ipInt, '169.254.0.0', 16)) {
    return !options.allowPrivateNetwork;
  }

  if (
    inIpv4Cidr(ipInt, '10.0.0.0', 8) ||
    inIpv4Cidr(ipInt, '172.16.0.0', 12) ||
    inIpv4Cidr(ipInt, '192.168.0.0', 16) ||
    inIpv4Cidr(ipInt, '100.64.0.0', 10) ||
    inIpv4Cidr(ipInt, '192.0.0.0', 24) ||
    inIpv4Cidr(ipInt, '192.0.2.0', 24) ||
    inIpv4Cidr(ipInt, '198.18.0.0', 15) ||
    inIpv4Cidr(ipInt, '198.51.100.0', 24) ||
    inIpv4Cidr(ipInt, '203.0.113.0', 24)
  ) {
    return !options.allowPrivateNetwork;
  }

  return false;
}

function expandIpv6(ip: string): number[] | undefined {
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip;
  const halves = clean.split('::');
  if (halves.length > 2) {
    return undefined;
  }

  const parsePart = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? '';
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return undefined;
        const ipv4Int = parseIpv4Int(token);
        if (ipv4Int === undefined) return undefined;
        out.push((ipv4Int >>> 16) & 0xffff, ipv4Int & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return undefined;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  const left = parsePart(halves[0] ?? '');
  if (!left) return undefined;

  if (halves.length === 1) {
    return left.length === 8 ? left : undefined;
  }

  const right = parsePart(halves[1] ?? '');
  if (!right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) {
    return undefined;
  }
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

function isBlockedIpv6(
  ip: string,
  options: { allowLoopback: boolean; allowPrivateNetwork: boolean }
): boolean {
  const groups = expandIpv6(ip);
  if (!groups) {
    return true;
  }

  const isAllZero = groups.every((g) => g === 0);
  if (isAllZero) {
    return true;
  }

  // ::1 loopback
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isLoopback) {
    return !options.allowLoopback && !options.allowPrivateNetwork;
  }

  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
  const isIpv4Mapped =
    groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0);
  if (isIpv4Mapped) {
    return isBlockedIpv4(groupsToIpv4(groups[6] ?? 0, groups[7] ?? 0), options);
  }

  // NAT64 64:ff9b::/96
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    return isBlockedIpv4(groupsToIpv4(groups[6] ?? 0, groups[7] ?? 0), options);
  }

  const first = groups[0] ?? 0;
  // Multicast ff00::/8
  if ((first & 0xff00) === 0xff00) {
    return true;
  }
  // Link-local fe80::/10
  if ((first & 0xffc0) === 0xfe80) {
    return !options.allowPrivateNetwork;
  }
  // Unique local fc00::/7, deprecated site-local fec0::/10, documentation 2001:db8::/32
  if (
    (first & 0xfe00) === 0xfc00 ||
    (first & 0xffc0) === 0xfec0 ||
    (first === 0x2001 && groups[1] === 0x0db8)
  ) {
    return !options.allowPrivateNetwork;
  }

  return false;
}

export function isBlockedIpAddress(
  ip: string,
  options: { allowLoopback?: boolean; allowPrivateNetwork?: boolean } = {}
): boolean {
  const normalized = stripIpv6Brackets(ip.trim());
  const flags = {
    allowLoopback: Boolean(options.allowLoopback),
    allowPrivateNetwork: Boolean(options.allowPrivateNetwork),
  };
  const version = net.isIP(normalized);
  if (version === 4) {
    return isBlockedIpv4(normalized, flags);
  }
  if (version === 6) {
    return isBlockedIpv6(normalized, flags);
  }
  return true;
}

export function validateRemoteUrlSyntax(
  rawUrl: string,
  options: { allowLoopback?: boolean; allowPrivateNetwork?: boolean } = {}
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new MCPForgeError('INVALID_INPUT', `Invalid remote server URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new MCPForgeError(
      'SECURITY_VIOLATION',
      `Unsupported remote protocol "${parsed.protocol}". Only http: and https: are allowed.`
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new MCPForgeError(
      'SECURITY_VIOLATION',
      `Remote server URL "${parsed.origin}" must not include embedded credentials.`
    );
  }

  const hostname = stripIpv6Brackets(parsed.hostname);
  if (net.isIP(hostname) !== 0 && isBlockedIpAddress(hostname, options)) {
    throw new MCPForgeError(
      'SECURITY_VIOLATION',
      `Remote destination IP "${hostname}" is blocked by outbound network policy.`
    );
  }
  if (isLoopbackHostname(hostname) && !options.allowLoopback && !options.allowPrivateNetwork) {
    throw new MCPForgeError(
      'SECURITY_VIOLATION',
      `Loopback remote destination "${hostname}" is blocked unless explicitly allowed.`
    );
  }

  return parsed;
}

async function defaultLookupAll(
  hostname: string
): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({
    address: record.address,
    family: record.family === 6 ? 6 : 4,
  }));
}

export async function validateAndResolveRemoteUrl(
  rawUrl: string,
  policy: OutboundNetworkPolicy = {}
): Promise<ValidatedRemoteTarget> {
  const url = validateRemoteUrlSyntax(rawUrl, policy);
  const hostname = stripIpv6Brackets(url.hostname);

  const literalFamily = net.isIP(hostname);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isBlockedIpAddress(hostname, policy)) {
      throw new MCPForgeError(
        'SECURITY_VIOLATION',
        `Remote destination IP "${hostname}" is blocked by outbound network policy.`
      );
    }
    return { url, address: hostname, family: literalFamily };
  }

  const lookup = policy.lookupFn ?? defaultLookupAll;
  let resolved: Array<{ address: string; family: 4 | 6 }>;
  try {
    resolved = await lookup(hostname);
  } catch (err) {
    throw new MCPForgeError(
      'CONNECTION_ERROR',
      `DNS lookup failed for "${hostname}": ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (resolved.length === 0) {
    throw new MCPForgeError(
      'CONNECTION_ERROR',
      `DNS lookup returned no addresses for "${hostname}"`
    );
  }

  for (const record of resolved) {
    if (isBlockedIpAddress(record.address, policy)) {
      throw new MCPForgeError(
        'SECURITY_VIOLATION',
        `Resolved remote address "${record.address}" for "${hostname}" is blocked by outbound network policy.`
      );
    }
  }

  const preferred = resolved[0]!;
  return {
    url,
    address: preferred.address,
    family: preferred.family,
  };
}

async function toRequestBodyBuffer(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === 'string') {
    return Buffer.from(body, 'utf8');
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  if (body instanceof ArrayBuffer) {
    return Buffer.from(body);
  }
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof URLSearchParams) {
    return Buffer.from(body.toString(), 'utf8');
  }
  const ab = await new Response(body).arrayBuffer();
  return Buffer.from(ab);
}

function sendPinnedHttpRequest(
  target: ValidatedRemoteTarget,
  method: string,
  headers: Headers,
  bodyBuffer: Buffer | undefined,
  signal: AbortSignal | undefined
): Promise<Response> {
  const isHttps = target.url.protocol === 'https:';
  const defaultPort = isHttps ? 443 : 80;
  const port = target.url.port ? Number.parseInt(target.url.port, 10) : defaultPort;

  const nodeHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
    nodeHeaders[key] = value;
  });

  if (bodyBuffer !== undefined && !headers.has('content-length')) {
    nodeHeaders['content-length'] = String(bodyBuffer.byteLength);
  }

  const pinnedLookup = (
    _hostname: string,
    optionsOrCb: unknown,
    maybeCb?: (...args: unknown[]) => void
  ) => {
    const callback =
      typeof optionsOrCb === 'function' ? (optionsOrCb as (...args: unknown[]) => void) : maybeCb;
    const opts =
      typeof optionsOrCb === 'object' && optionsOrCb !== null
        ? (optionsOrCb as { all?: boolean })
        : undefined;
    if (!callback) {
      return;
    }
    if (opts?.all) {
      callback(null, [{ address: target.address, family: target.family }]);
    } else {
      callback(null, target.address, target.family);
    }
  };

  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      return;
    }

    const requestOptions: https.RequestOptions = {
      protocol: target.url.protocol,
      hostname: stripIpv6Brackets(target.url.hostname),
      port,
      path: `${target.url.pathname}${target.url.search}`,
      method,
      headers: nodeHeaders,
      lookup: pinnedLookup as never,
      ...(isHttps ? { servername: stripIpv6Brackets(target.url.hostname) } : {}),
    };

    const transportModule = isHttps ? https : http;
    const req = transportModule.request(requestOptions, (res) => {
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(res.headers)) {
        if (Array.isArray(value)) {
          for (const item of value) {
            responseHeaders.append(key, item);
          }
        } else if (value !== undefined) {
          responseHeaders.set(key, value);
        }
      }

      const status = res.statusCode ?? 200;
      const bodyNullStatus = status === 204 || status === 205 || status === 304;
      const webBody = bodyNullStatus ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
      const response = new Response(webBody, {
        status,
        statusText: res.statusMessage ?? '',
        headers: responseHeaders,
      });
      resolve(response);
    });

    const onAbort = () => {
      req.destroy(signal?.reason instanceof Error ? signal.reason : new Error('Request aborted'));
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => {
        signal.removeEventListener('abort', onAbort);
      });
    }

    req.once('error', (err) => {
      reject(err);
    });

    if (bodyBuffer !== undefined) {
      req.end(bodyBuffer);
    } else {
      req.end();
    }
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Creates a fetch implementation that resolves and validates all remote IPs at
 * request time, pins the validated IP on the TCP socket to prevent DNS rebinding,
 * and revalidates every redirect target before following it.
 */
export function createPinnedFetch(policy: OutboundNetworkPolicy = {}): typeof fetch {
  const maxRedirects = policy.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const baseRequest = input instanceof Request ? input : undefined;
    let currentUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let method = (init?.method ?? baseRequest?.method ?? 'GET').toUpperCase();
    const headers = new Headers(baseRequest?.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => {
        headers.set(key, value);
      });
    }
    const signal = init?.signal ?? baseRequest?.signal ?? undefined;
    const redirectMode = init?.redirect ?? baseRequest?.redirect ?? 'follow';
    let bodyBuffer = await toRequestBodyBuffer(
      init?.body ??
        (baseRequest && method !== 'GET' && method !== 'HEAD' ? baseRequest.body : undefined)
    );

    for (let hops = 0; ; hops += 1) {
      const target = await validateAndResolveRemoteUrl(currentUrl, policy);
      const response = await sendPinnedHttpRequest(target, method, headers, bodyBuffer, signal);

      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }

      const location = response.headers.get('location');
      if (!location || redirectMode === 'manual') {
        return response;
      }
      if (redirectMode === 'error') {
        await response.body?.cancel().catch(() => undefined);
        throw new MCPForgeError('SECURITY_VIOLATION', `Redirect blocked for "${currentUrl}"`);
      }
      if (hops >= maxRedirects) {
        await response.body?.cancel().catch(() => undefined);
        throw new MCPForgeError(
          'CONNECTION_ERROR',
          `Exceeded maximum redirects (${maxRedirects}) for "${currentUrl}"`
        );
      }

      const nextUrl = new URL(location, target.url);
      await response.body?.cancel().catch(() => undefined);
      await validateAndResolveRemoteUrl(nextUrl.toString(), policy);

      if (nextUrl.origin !== target.url.origin) {
        headers.delete('authorization');
        headers.delete('cookie');
      }

      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && method === 'POST')
      ) {
        method = 'GET';
        bodyBuffer = undefined;
        headers.delete('content-length');
        headers.delete('content-type');
      }

      currentUrl = nextUrl.toString();
    }
  };
}
