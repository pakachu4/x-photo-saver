'use strict';
const https = require('node:https');
const dns = require('node:dns/promises');
const {BlockList, isIP} = require('node:net');

const excluded = new BlockList();
for (const [ip, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) excluded.addSubnet(ip, prefix, 'ipv4');

function publicMediaUrl(raw, base) {
  const url = new URL(raw, base);
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) || isIP(url.hostname) ||
      /\.(?:local|localhost|internal|test|invalid|example|onion)$/i.test(url.hostname) ||
      /(?:^|[./-])(?:token|signature|authorize|secure)(?:[./-]|$)/i.test(url.pathname)) {
    throw new Error('unsupported_public_url');
  }
  if (base && url.origin !== new URL(base).origin) throw new Error('cross_origin_media');
  return url;
}

async function requestPublic(raw, {signal, headers = {}} = {}) {
  const url = publicMediaUrl(raw);
  signal?.throwIfAborted();
  const addresses = await dns.lookup(url.hostname, {family: 4, all: true});
  signal?.throwIfAborted();
  if (!addresses.length || addresses.some(({address}) => excluded.check(address, 'ipv4'))) {
    throw new Error('non_public_address');
  }
  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      agent: false, signal, family: 4, autoSelectFamily: false, headers,
      lookup: (_host, _options, callback) => callback(null, addresses[0].address, 4)
    }, resolve);
    request.setTimeout(30000, () => {
      const error = new Error('remote_timeout');
      error.retryable = true;
      request.destroy(error);
    });
    request.once('error', reject);
  });
}

module.exports = {publicMediaUrl, requestPublic};
