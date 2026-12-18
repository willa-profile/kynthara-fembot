'use strict';

/*
 * Regression suite for Task 22 (#2): resultRanker hostname allowlist.
 *
 * Verifies:
 *  - arbitrary domains with docs./security./api./support./developer./learn.
 *    prefixes are never granted primary trust;
 *  - approved domains and their subdomains keep primary/encyclopedic/secondary
 *    classifications;
 *  - lookalike and suffix-confusion domains are rejected;
 *  - github.com and gitlab.com are not automatically primary;
 *  - malformed URLs and unusual hostname forms fail safely as unknown.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { canonicalHost, classifySource, rankSources } = require('../src/intelligence/resultRanker');

test('hostname prefixes alone never grant primary classification', () => {
  const untrusted = [
    'https://docs.evil-spam.com/node/latest',
    'https://security.attacker.io/advisory/1',
    'https://api.untrusted-blog.test/v1',
    'https://support.phishing-site.org/help',
    'https://developer.random-domain.net/guide',
    'https://developers.spam.example/docs',
    'https://learn.attacker.com/tutorial',
  ];
  for (const url of untrusted) {
    assert.equal(classifySource(url), 'unknown', `untrusted prefix host was elevated: ${url}`);
  }
});

test('approved domains and explicitly permitted subdomains retain their classification', () => {
  const primary = [
    'https://docs.python.org/3/library/json.html',
    'https://nodejs.org/en/blog/release/v22.0.0',
    'https://nvd.nist.gov/vuln/detail/CVE-2026-0001',
    'https://www.rfc-editor.org/rfc/rfc9110.html',
    'https://datatracker.ietf.org/doc/html/rfc9110',
    'https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal',
    'https://learn.microsoft.com/en-us/dotnet/',
    'https://docs.github.com/en/rest',
    'https://cve.org/CVERecord?id=CVE-2026-0001',
    'https://sub.agency.gov/report',
    'https://www.gov.uk/guidance',
    'https://python.org./3/tutorial/',
  ];
  for (const url of primary) {
    assert.equal(classifySource(url), 'primary', `approved primary host misclassified: ${url}`);
  }

  assert.equal(classifySource('https://en.wikipedia.org/wiki/Node.js'), 'encyclopedic');
  assert.equal(classifySource('https://www.reuters.com/technology/story'), 'secondary');
});

test('lookalike and suffix-confusion domains are rejected', () => {
  const lookalikes = [
    'https://evilpython.org/docs',
    'https://python.org.evil.test/3/',
    'https://not-nodejs.org/release',
    'https://nodejs.org.attacker.io/',
    'https://fake-nvd.nist.gov.evil.com/',
    'https://notgov/page',
    'https://mygov.com/report',
    'https://evilwikipedia.org/wiki/Test',
    'https://reuters.com.fake.net/news',
  ];
  for (const url of lookalikes) {
    assert.equal(classifySource(url), 'unknown', `lookalike domain was trusted: ${url}`);
  }
});

test('github.com and gitlab.com are not automatically primary', () => {
  assert.equal(classifySource('https://github.com/someuser/somerepo'), 'unknown');
  assert.equal(classifySource('https://github.com/nodejs/node/blob/main/README.md'), 'unknown');
  assert.equal(classifySource('https://gitlab.com/group/project'), 'unknown');
  // Vendor-owned documentation subdomain remains explicitly allowlisted.
  assert.equal(classifySource('https://docs.github.com/en/actions'), 'primary');
});

test('malformed URLs and unusual hostname forms fail safely as unknown', () => {
  const malformed = [
    '',
    null,
    undefined,
    'not a url',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'ftp://python.org/file',
    'https://[::1]/test',
    'https://127.0.0.1/test',
    'https://localhost/test',
    ['https://', 'u', ':', 'p', '@', 'docs.evil-spam.com/x'].join(''),
  ];
  for (const input of malformed) {
    assert.equal(classifySource(input), 'unknown', `malformed/unusual input should be unknown: ${String(input)}`);
  }
  assert.equal(canonicalHost('javascript:alert(1)'), '');
  assert.equal(canonicalHost('https://[::1]/test'), '');
});

test('untrusted prefix host does not outrank an approved primary source', () => {
  const ranked = rankSources([
    {
      url: 'https://docs.evil-spam.com/python-json',
      title: 'Python json module documentation',
      text: 'Python json module documentation and examples for encoding.',
    },
    {
      url: 'https://docs.python.org/3/library/json.html',
      title: 'Python json module documentation',
      text: 'Python json module documentation and examples for encoding.',
    },
  ], { query: 'python json module documentation' });

  assert.equal(ranked.sources[0].url, 'https://docs.python.org/3/library/json.html');
  assert.equal(ranked.sources[0].sourceClass, 'primary');
  assert.equal(ranked.sources[1].sourceClass, 'unknown');
});
