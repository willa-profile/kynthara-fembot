'use strict';

/**
 * Application owner resolution and owner authorization.
 *
 * A Discord application belongs either to a user (`owner.id`) or to a team
 * (`owner.ownerId` plus `owner.members`), and the data is absent until
 * `application.fetch()` runs. The rule this file pins is that a failed or missing
 * resolution grants nobody anything: an API error must never be an elevation.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { applicationOwnerIds, createOwnerRegistry, resolveApplicationOwners } = require('../src/commands/ownership');
const { isOwner } = require('../src/commands/auth');

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function teamMembers(...ids) {
  const map = new Map();
  for (const id of ids) map.set(id, { user: { id } });
  return map;
}

function interactionFor(userId, application) {
  return { user: { id: userId }, client: { application } };
}

test('a user-owned application resolves its single owner', async () => {
  const application = { owner: { id: 'user-owner' }, fetch: async () => application };
  const resolved = await resolveApplicationOwners({ application }, { logger: silent });
  assert.deepEqual(resolved.ids, ['user-owner']);
  assert.equal(resolved.kind, 'user');
  assert.equal(resolved.verified, true);
});

test('a team-owned application resolves every member', async () => {
  const application = {
    owner: { ownerId: 'team-owner', members: teamMembers('member-a', 'member-b') },
    fetch: async () => application,
  };
  const resolved = await resolveApplicationOwners({ application }, { logger: silent });
  assert.deepEqual(resolved.ids.sort(), ['member-a', 'member-b', 'team-owner']);
  assert.equal(resolved.kind, 'team');
  assert.equal(resolved.verified, true);
});

test('missing owner metadata grants nobody', async () => {
  const application = { fetch: async () => application };
  const resolved = await resolveApplicationOwners({ application }, { logger: silent });
  assert.deepEqual(resolved.ids, []);
  assert.equal(resolved.verified, false);
  assert.equal(isOwner(interactionFor('someone', application), []), false);
});

test('a failed application fetch is reported, not treated as a grant', async () => {
  const warnings = [];
  const logger = { ...silent, warn: (line) => warnings.push(line) };
  const application = {
    owner: null,
    fetch: async () => { throw Object.assign(new Error('Request failed with status 401'), { code: 0, status: 401 }); },
  };
  const resolved = await resolveApplicationOwners({ application }, { logger, settings: { ownerIds: ['configured-owner'] } });
  assert.deepEqual(resolved.ids, []);
  assert.equal(resolved.verified, false);
  assert.ok(resolved.error);
  assert.equal(resolved.configured.includes('configured-owner'), true);
  // The configured id still works on its own.
  assert.equal(isOwner(interactionFor('configured-owner', application), ['configured-owner']), true);
  assert.equal(isOwner(interactionFor('random-member', application), ['configured-owner']), false);
  assert.ok(warnings.some((line) => /owner/i.test(line)));
  assert.ok(!warnings.join(' ').includes('configured-owner'), 'the log never prints an owner id');
});

test('an empty OWNER_IDS with no application owner leaves owner access closed', async () => {
  const application = { owner: null, fetch: async () => application };
  const resolved = await resolveApplicationOwners({ application }, { logger: silent, settings: { ownerIds: [] } });
  assert.deepEqual(resolved.ids, []);
  for (const user of ['u1', 'u2', '']) {
    assert.equal(isOwner(interactionFor(user, application), []), false);
  }
});

test('a team member is an owner through isOwner, a non-member is not', async () => {
  const application = { owner: { ownerId: 'team-owner', members: teamMembers('member-a') }, fetch: async () => application };
  assert.equal(isOwner(interactionFor('member-a', application), []), true);
  assert.equal(isOwner(interactionFor('team-owner', application), []), true);
  assert.equal(isOwner(interactionFor('outsider', application), []), false);
  // And an administrator is still not an owner.
  const admin = { user: { id: 'guild-admin' }, memberPermissions: { has: () => true }, client: { application } };
  assert.equal(isOwner(admin, []), false);
});

test('the owner registry keeps a frozen snapshot that callers cannot edit', () => {
  const registry = createOwnerRegistry({ ids: ['a'], verified: false, kind: 'unknown' });
  const first = registry.ids;
  first.push('intruder');
  assert.deepEqual(registry.ids, ['a'], 'the returned array is a copy');

  const snapshot = registry.update({ ids: ['b', 'a', 'b'], verified: true, kind: 'team' });
  assert.deepEqual(snapshot.ids, ['a', 'b']);
  assert.equal(Object.isFrozen(snapshot.ids), true);
  assert.equal(registry.verified, true);
  assert.equal(registry.kind, 'team');
});

test('applicationOwnerIds handles partial payloads without throwing', () => {
  assert.deepEqual(applicationOwnerIds(null), { ids: [], kind: 'unknown' });
  assert.deepEqual(applicationOwnerIds({}), { ids: [], kind: 'unknown' });
  assert.deepEqual(applicationOwnerIds({ owner: {} }), { ids: [], kind: 'unknown' });
  assert.deepEqual(applicationOwnerIds({ owner: { id: '' } }), { ids: [], kind: 'unknown' });
  assert.deepEqual(applicationOwnerIds({ owner: { members: [] } }), { ids: [], kind: 'unknown' });
  const arrayTeam = applicationOwnerIds({ owner: { members: [{ user: { id: 'x' } }, { id: 'y' }] } });
  assert.deepEqual(arrayTeam.ids.sort(), ['x', 'y']);
  assert.equal(arrayTeam.kind, 'team');
});
