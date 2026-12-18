'use strict';

/**
 * The secret shapes this project recognises, in one place.
 *
 * The table started inside `scripts/check-secrets.js`, where it guards commits
 * and release archives. Tool results are the other place a credential can
 * escape: a static-analysis finding quotes the source line it matched, and that
 * excerpt is serialised into the model conversation. Two copies of the patterns
 * would drift, and the copy that drifts is the one that redacts, so the table
 * lives here and both callers read it.
 *
 * Entry shape:
 *   name        stable identifier; appears in reports, findings and allowlists
 *   pattern     a plain regular expression
 *   secret      true when the match is credential material (false for personal
 *               paths and addresses, which are privacy findings, not secrets)
 *   valueGroup  the capture group holding the sensitive value, when the match
 *               is wider than the value itself (`NAME=value` keeps the name)
 *   keyMaterial the value must mix letters and digits to count; only the
 *               generic assignment rule sets this
 */

/**
 * Rule names are stable: they appear in reports, tests and the allowlist.
 * Each rule is a plain regular expression. Rules that match a value carry
 * `secret: true` so the report can say how much must be rotated.
 */
const RULES = [
  // Token shapes. Assembled from fragments so this file cannot match itself.
  { name: 'discord-bot-token', secret: true, pattern: new RegExp('[MNO][A-Za-z0-9_-]{23,27}\\.[A-Za-z0-9_-]{6,7}\\.[A-Za-z0-9_-]{27,}') },
  { name: 'discord-webhook', secret: true, pattern: new RegExp('discord(?:app)?\\.com/api/webhooks/[0-9]{15,}') },
  { name: 'google-api-key', secret: true, pattern: new RegExp('AI' + 'za[0-9A-Za-z_-]{30,}') },
  { name: 'github-token', secret: true, pattern: new RegExp('gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}') },
  { name: 'openai-key', secret: true, pattern: new RegExp('sk-' + '(?:ant-)?[A-Za-z0-9_-]{24,}') },
  { name: 'slack-token', secret: true, pattern: new RegExp('xox[baprs]-[A-Za-z0-9-]{10,}') },
  { name: 'slack-webhook', secret: true, pattern: new RegExp('hooks\\.slack\\.com/services/[A-Za-z0-9/]{20,}') },
  // Providers moved to hyphenated prefixes: the hyphen is part of the key, not a
  // separator, so a pattern that stops at the first `-` sees only `sk-proj` and
  // misses the credential. These names are matched in full.
  { name: 'huggingface-token', secret: true, pattern: new RegExp('hf' + '_[A-Za-z0-9]{30,}') },
  { name: 'gitlab-token', secret: true, pattern: new RegExp('gl' + 'pat-[A-Za-z0-9_-]{20,}') },
  { name: 'npm-token', secret: true, pattern: new RegExp('np' + 'm_[A-Za-z0-9]{36}') },
  { name: 'stripe-key', secret: true, pattern: new RegExp('(?:sk|rk)' + '_(?:live|test)_[A-Za-z0-9]{20,}') },
  { name: 'google-oauth-secret', secret: true, pattern: new RegExp('GOC' + 'SPX-[A-Za-z0-9_-]{20,}') },
  { name: 'aws-access-key', secret: true, pattern: new RegExp('AK' + 'IA[0-9A-Z]{16}') },
  { name: 'private-key-block', secret: true, pattern: new RegExp('BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY') },
  { name: 'basic-auth-url', secret: true, pattern: new RegExp('https?://([^/\\s:@]{3,}:[^/\\s:@]{6,})@'), valueGroup: 1 },
  // A value assigned to a credential-looking name. Empty values, placeholders,
  // member references and shell-style variables are not findings: an example
  // file must be able to say `GEMINI_API_KEY=`, and `env.API_KEY = other.API_KEY`
  // is code, not a secret. A real key mixes letters and digits, so the value
  // shape requirement is what keeps this rule from crying wolf on identifiers.
  { name: 'credential-assignment', secret: true, pattern: new RegExp('(?<![A-Za-z0-9_.])(?:[A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CLIENT[_-]?SECRET)[A-Z0-9_]*)\\s*[=:]\\s*["\']?(?!PLACEHOLDER|FAKE|TEST|EXAMPLE|DUMMY|SAMPLE|CHANGEME|explicit|your_|your-)([A-Za-z0-9_./+=-]{24,})'), valueGroup: 1, keyMaterial: true },
  // Personal paths. The generic placeholders that documentation legitimately
  // uses are excluded by name so an example stays usable.
  { name: 'windows-user-path', pattern: new RegExp('[A-Za-z]:\\\\+Users\\\\+(?!Owner|owner|user\\b|User\\b|username|example|Public|public|Shared|shared|Runner|runner)[A-Za-z0-9._-]{2,}') },
  { name: 'posix-home-path', pattern: new RegExp('/(?:home|Users)/(?!owner\\b|user\\b|username\\b|example\\b|public\\b|shared\\b|runner\\b|root\\b|node\\b)[A-Za-z0-9._-]{2,}/') },
  { name: 'personal-email', pattern: new RegExp('(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@(?!example\\.(?:com|org|net)|users\\.noreply\\.github\\.com|cdn\\.donmai\\.us|cdn\\.discordapp\\.com|localhost)[A-Za-z0-9.-]+\\.[A-Za-z]{2,}') },
];

/**
 * Rules whose match is credential material. Personal paths and addresses stay
 * out: they are privacy findings for the repository scanner, and redacting
 * every path or address out of a tool result would destroy legitimate context.
 */
const SECRET_RULES = Object.freeze(RULES.filter((rule) => rule.secret));

// A credential mixes letters and digits. A long identifier does not, and the
// generic assignment rule uses that difference to stay quiet on code.
const KEY_MATERIAL = /(?=.*\d)(?=.*[A-Za-z])/;

function looksLikeKeyMaterial(value) {
  return KEY_MATERIAL.test(String(value ?? ''));
}

module.exports = { RULES, SECRET_RULES, looksLikeKeyMaterial };
