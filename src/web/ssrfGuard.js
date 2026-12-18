'use strict';

const dns = require('node:dns');
const net = require('node:net');

const { WEB_CODES, WebError } = require('./errors');

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.google',
  'instance-data',
]);

const BLOCKED_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.home.arpa',
];

// IPv4 ranges that must never be reachable from a user-supplied URL.
const IPV4_BLOCKS = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

function stripBrackets(hostname) {
  return String(hostname ?? '').replace(/^\[/, '').replace(/\]$/, '');
}

function parseIpv4(address) {
  const parts = String(address).split('.');
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value * 256) + octet) >>> 0;
  }
  return value;
}

function ipv4ToInt(address) {
  return parseIpv4(address);
}

function isPrivateIpv4(address) {
  const value = parseIpv4(address);
  if (value === null) return true;

  return IPV4_BLOCKS.some(([base, bits]) => {
    const baseValue = ipv4ToInt(base);
    if (baseValue === null) return false;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (value & mask) === (baseValue & mask);
  });
}

function parseIpv6(address) {
  let value = String(address).toLowerCase().trim();
  if (!value) return null;

  // Remove a scope/zone id such as fe80::1%eth0.
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);

  if (value.includes('.')) {
    const lastColon = value.lastIndexOf(':');
    if (lastColon === -1) return null;
    const ipv4 = parseIpv4(value.slice(lastColon + 1));
    if (ipv4 === null) return null;
    value = `${value.slice(0, lastColon + 1)}${((ipv4 >>> 16) & 0xffff).toString(16)}:${(ipv4 & 0xffff).toString(16)}`;
  }

  const halves = value.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  if (halves.length === 1) {
    if (left.length !== 8) return null;
    const groups = left.map(toHexGroup);
    return groups.some((group) => group === null) ? null : groups;
  }

  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;

  const groups = [
    ...left.map(toHexGroup),
    ...Array.from({ length: missing }, () => 0),
    ...right.map(toHexGroup),
  ];

  if (groups.length !== 8 || groups.some((group) => group === null)) return null;
  return groups;
}

function toHexGroup(part) {
  if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
  return Number.parseInt(part, 16);
}

function embeddedIpv4(groups) {
  return ((groups[6] << 16) | groups[7]) >>> 0;
}

function isPrivateIpv6(address) {
  const groups = parseIpv6(address);
  if (!groups || groups.some((group) => group === null)) return true;

  const allZero = groups.every((group) => group === 0);
  if (allZero) return true; // ::
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true; // ::1

  // fc00::/7 (unique local), fe80::/10 and fec0::/10 (link/site local)
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xffc0) === 0xfec0) return true;

  // ff00::/8 multicast
  if ((groups[0] & 0xff00) === 0xff00) return true;

  // Documentation and benchmarking ranges.
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return true; // 2001:db8::/32
  if (groups[0] === 0x2001 && groups[1] === 0x0002) return true; // 2001:2::/48
  if (groups[0] === 0x0100 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0) return true; // 100::/64

  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96) addresses.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return isPrivateIpv4(intToIpv4(embeddedIpv4(groups)));
  }
  if (groups.slice(0, 6).every((group) => group === 0) && (groups[6] !== 0 || groups[7] !== 0)) {
    return isPrivateIpv4(intToIpv4(embeddedIpv4(groups)));
  }

  // NAT64 64:ff9b::/96 and 6to4 2002::/16 embed an IPv4 address.
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
    return isPrivateIpv4(intToIpv4(embeddedIpv4(groups)));
  }
  if (groups[0] === 0x2002) {
    return isPrivateIpv4(intToIpv4(((groups[1] << 16) | groups[2]) >>> 0));
  }

  return false;
}

function intToIpv4(value) {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join('.');
}

function isPrivateAddress(address) {
  const version = net.isIP(String(address ?? ''));
  if (version === 4) return isPrivateIpv4(address);
  if (version === 6) return isPrivateIpv6(address);
  return true;
}

function isBlockedHostname(hostname) {
  // A trailing dot is a legal fully-qualified form: "localhost." resolves to
  // loopback exactly like "localhost". Normalise before the blocklist so the
  // name check does not depend on the IP check to catch it.
  const host = stripBrackets(hostname).toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (BLOCKED_HOSTS.has(host)) return true;
  if (net.isIP(host)) return false;
  return BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function assertAllowedUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl ?? '').trim());
  } catch {
    throw new WebError(WEB_CODES.INVALID_URL, 'The URL is not valid.');
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(WEB_CODES.INVALID_URL, 'Only http:// and https:// URLs are supported.');
  }

  if (url.username || url.password) {
    throw new WebError(WEB_CODES.INVALID_URL, 'Credentials in URLs are not allowed.');
  }

  if (!url.hostname) {
    throw new WebError(WEB_CODES.INVALID_URL, 'The URL has no hostname.');
  }

  const allowedPorts = url.protocol === 'https:' ? ['', '443'] : ['', '80'];
  if (!allowedPorts.includes(url.port)) {
    throw new WebError(WEB_CODES.INVALID_URL, 'Only ports 80 and 443 are allowed.');
  }

  if (isBlockedHostname(url.hostname)) {
    throw new WebError(WEB_CODES.BLOCKED_HOST, 'The URL points to a blocked hostname.');
  }

  const literal = net.isIP(stripBrackets(url.hostname));
  if (literal && isPrivateAddress(stripBrackets(url.hostname))) {
    throw new WebError(WEB_CODES.BLOCKED_IP, 'The URL points to a private or reserved address.');
  }

  return url;
}

/**
 * Resolves a hostname and rejects the whole name if any answer is private.
 * Returns the first validated address, which is then pinned by safeFetch.
 */
async function resolvePublicAddress(hostname, { lookup = dns.promises.lookup } = {}) {
  const host = stripBrackets(String(hostname ?? '')).toLowerCase();
  if (!host) throw new WebError(WEB_CODES.INVALID_URL, 'The URL has no hostname.');
  if (isBlockedHostname(host)) {
    throw new WebError(WEB_CODES.BLOCKED_HOST, 'The URL points to a blocked hostname.');
  }

  const literal = net.isIP(host);
  if (literal) {
    if (isPrivateAddress(host)) {
      throw new WebError(WEB_CODES.BLOCKED_IP, 'The URL points to a private or reserved address.');
    }
    return { address: host, family: literal };
  }

  let records;
  try {
    records = await lookup(host, { all: true, verbatim: true });
  } catch (error) {
    throw new WebError(WEB_CODES.DNS, 'Could not resolve the hostname.', { cause: error });
  }

  if (!Array.isArray(records)) records = records ? [records] : [];
  if (records.length === 0) {
    throw new WebError(WEB_CODES.DNS, 'The hostname did not resolve to any address.');
  }

  for (const record of records) {
    const address = String(record?.address ?? '');
    if (!address || isPrivateAddress(address)) {
      throw new WebError(WEB_CODES.BLOCKED_IP, 'The hostname resolves to a private or reserved address.');
    }
  }

  const first = records.find((record) => (record?.family || net.isIP(String(record?.address ?? ''))) === 4)
    || records[0];
  return {
    address: first.address,
    family: first.family || net.isIP(first.address),
  };
}

/**
 * A DNS lookup callback that always returns the already-validated address.
 * This pins the connection and prevents DNS-rebinding between validation and
 * the actual TCP connection.
 */
function pinnedLookup(address, family) {
  return (hostname, options, callback) => {
    let opts = options;
    let cb = callback;

    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }

    if (opts && opts.all) {
      cb(null, [{ address, family }]);
    } else {
      cb(null, address, family);
    }
  };
}

module.exports = {
  assertAllowedUrl,
  intToIpv4,
  isBlockedHostname,
  isPrivateAddress,
  isPrivateIpv4,
  isPrivateIpv6,
  parseIpv4,
  parseIpv6,
  pinnedLookup,
  resolvePublicAddress,
  stripBrackets,
};
