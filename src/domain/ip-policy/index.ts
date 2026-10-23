// spec-M03 domain/ip-policy — classify IPv4/IPv6 addresses (incl. IPv4-mapped and NAT64) as public / non-public
// with a reason (spec §FetchGate step 3; R-SEM-01; T-DOM-12).
import ipaddr from "ipaddr.js";
import { parseHttpUrl, refusedHostName } from "../url/index.js";

export interface IpClass {
  public: boolean;
  reason: string;
}

/** IPv4 ranges refused by the gate (spec §FetchGate step 3), checked in order. */
export const NON_PUBLIC_V4: readonly (readonly [string, string])[] = [
  ["0.0.0.0/8", "this network"],
  ["10.0.0.0/8", "private"],
  ["100.64.0.0/10", "carrier-grade NAT (incl. 100.100.100.200 metadata)"],
  ["127.0.0.0/8", "loopback"],
  ["169.254.0.0/16", "link-local (incl. 169.254.169.254 metadata)"],
  ["172.16.0.0/12", "private"],
  ["192.0.0.0/24", "IETF protocol assignments"],
  ["192.168.0.0/16", "private"],
  ["198.18.0.0/15", "benchmarking"],
  ["224.0.0.0/4", "multicast"],
  ["240.0.0.0/4", "reserved"],
  ["255.255.255.255/32", "broadcast"],
];

/** IPv6 ranges refused by the gate (spec §FetchGate step 3). */
export const NON_PUBLIC_V6: readonly (readonly [string, string])[] = [
  ["::/128", "unspecified"],
  ["::1/128", "loopback"],
  ["::/96", "IPv4-compatible (deprecated)"],
  ["fc00::/7", "unique local"],
  ["fe80::/10", "link-local"],
  ["ff00::/8", "multicast"],
  ["2001:db8::/32", "documentation"],
];

const V4 = NON_PUBLIC_V4.map(([cidr, why]) => ({ range: ipaddr.IPv4.parseCIDR(cidr), cidr, why }));
const V6 = NON_PUBLIC_V6.map(([cidr, why]) => ({ range: ipaddr.IPv6.parseCIDR(cidr), cidr, why }));
const MAPPED = ipaddr.IPv6.parseCIDR("::ffff:0:0/96");
const NAT64 = ipaddr.IPv6.parseCIDR("64:ff9b::/96");

function embeddedV4(a: ipaddr.IPv6): ipaddr.IPv4 {
  const b = a.toByteArray();
  return new ipaddr.IPv4(b.slice(12, 16));
}

function classifyV4(a: ipaddr.IPv4, prefix = ""): IpClass {
  for (const r of V4) {
    if (a.match(r.range)) return { public: false, reason: `${prefix}${r.why} (${r.cidr})` };
  }
  // Conservative extra layer: anything ipaddr.js does not class as ordinary unicast is refused too.
  const range = a.range();
  if (range !== "unicast") return { public: false, reason: `${prefix}${range}` };
  return { public: true, reason: `${prefix}public` };
}

function classifyV6(a: ipaddr.IPv6): IpClass {
  if (a.match(MAPPED)) return classifyV4(embeddedV4(a), "IPv4-mapped: ");
  if (a.match(NAT64)) return classifyV4(embeddedV4(a), "NAT64: ");
  for (const r of V6) {
    if (a.match(r.range)) return { public: false, reason: `${r.why} (${r.cidr})` };
  }
  // 6to4, Teredo and the other special-purpose blocks can embed or tunnel to non-public IPv4: refused
  // (conservative superset of the spec list; docs/BUILD-LOG.md MS2).
  const range = a.range();
  if (range !== "unicast") return { public: false, reason: range };
  return { public: true, reason: "public" };
}

/** Classifies an IP literal. Anything that is not a valid IPv4/IPv6 literal is non-public ("invalid address"). */
export function classifyIp(ip: string): IpClass {
  const s = ip.trim().replace(/^\[(.*)\]$/, "$1");
  if (ipaddr.IPv4.isValidFourPartDecimal(s)) return classifyV4(ipaddr.IPv4.parse(s));
  if (ipaddr.IPv6.isValid(s)) {
    // zone ids (fe80::1%eth0) are only meaningful on link-local addresses: refuse
    if (s.includes("%")) return { public: false, reason: "zone id" };
    return classifyV6(ipaddr.IPv6.parse(s));
  }
  return { public: false, reason: "invalid address" };
}

export function isPublicIp(ip: string): boolean {
  return classifyIp(ip).public;
}

/** Class-2 rule of spec-R120: `http` only for a loopback / LAN host (non-public IP literal or a local host name). */
export function isLoopbackOrLanHost(host: string): boolean {
  const h = host.replace(/^\[(.*)\]$/, "$1");
  const ip = classifyIp(h);
  if (ip.reason !== "invalid address") return !ip.public;
  return refusedHostName(h) !== null;
}

/** Cloud metadata addresses besides 169.254.0.0/16 (Alibaba 100.100.100.200, AWS IPv6 fd00:ec2::254). */
const METADATA_ADDRESSES = new Set(["100.100.100.200", "fd00:ec2::254"]);

/**
 * Save-time rule for a configured endpoint (spec-R120 class 2, A04 F10): a valid http(s) URL without userinfo; never
 * a link-local or cloud-metadata address (whatever the scheme); `http://` only for a loopback / LAN host. Returns the
 * problem or null.
 */
export function configuredEndpointProblem(input: string): string | null {
  const r = parseHttpUrl(input);
  if (!r.ok) return `Not a valid http(s) URL (${r.error})`;
  const host = r.url.host.value;
  if (r.url.host.kind !== "domain") {
    const ip = classifyIp(host);
    const norm = ip.reason === "invalid address" ? host : ipaddr.process(host).toString();
    if (/link-local/.test(ip.reason) || METADATA_ADDRESSES.has(norm) || METADATA_ADDRESSES.has(host))
      return "Link-local and cloud-metadata addresses are not allowed";
  }
  if (r.url.scheme === "http" && !isLoopbackOrLanHost(host))
    return "http:// is allowed only for a loopback or LAN host — use https://";
  return null;
}
