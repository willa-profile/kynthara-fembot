'use strict';

/**
 * Application owner resolution.
 *
 * A bot is owned either by a single user or by a team. discord.js represents the
 * two differently: a `User` with an `id` for a user-owned application, and a
 * `Team` with `ownerId` plus a `members` collection for a team-owned one. The
 * owner data is also *not* present until `application.fetch()` has run.
 *
 * The rule everywhere below is the same: an owner list is only ever built from
 * data the API actually returned. A failed fetch, a missing `owner` field or an
 * empty collection produces no owner at all - it never falls back to "everyone
 * is an owner", because a failure to verify is not a grant.
 *
 * @typedef {{ ids: string[], verified: boolean, kind: 'user'|'team'|'unknown'|'none', error: string|null }} OwnerResolution
 */

function addId(ids, value) {
  const id = String(value ?? '').trim();
  if (id) ids.add(id);
}

/**
 * Reads whatever owner shape `application.owner` has.
 *
 * Handles a `User` (`id`), a `Team` (`ownerId` + `members`, as a Collection or a
 * plain array) and a partial object where only some of those exist.
 * @param {object|null} application
 * @returns {{ ids: string[], kind: OwnerResolution['kind'] }}
 */
function applicationOwnerIds(application) {
  const owner = application?.owner ?? null;
  if (!owner) return { ids: [], kind: 'unknown' };

  const ids = new Set();
  let kind = 'unknown';

  // User-owned application: the owner is the user itself.
  addId(ids, owner.id);
  if (owner.id) kind = 'user';
  // Some payloads carry the owner id on a wrapper rather than the user.
  addId(ids, owner.ownerId);

  // Team-owned application: the team has a collection of members.
  const members = owner.members;
  if (members && typeof members.values === 'function') {
    for (const member of members.values()) {
      addId(ids, member?.user?.id ?? member?.id);
      kind = 'team';
    }
  } else if (Array.isArray(members)) {
    for (const member of members) {
      addId(ids, member?.user?.id ?? member?.id);
      kind = 'team';
    }
  }
  if (kind === 'unknown' && ids.size > 0) kind = 'team';

  return { ids: [...ids], kind };
}

/**
 * Fetches the application once and resolves its owners.
 *
 * Never throws: a restart must not be taken down by an API failure, and a caller
 * needs to know whether the answer is trustworthy rather than whether the call
 * succeeded. `verified` is true only when the fetch worked *and* at least one
 * owner id came back from it.
 *
 * @param {{application?: object, applicationFetch?: Function}|null} client
 * @param {{logger?: object, settings?: object}} options
 * @returns {Promise<OwnerResolution>}
 */
async function resolveApplicationOwners(client, { logger = null, settings = {} } = {}) {
  const configured = Array.isArray(settings.ownerIds) ? settings.ownerIds : [];
  const application = client?.application ?? null;
  if (!application) {
    return { ids: [], verified: false, kind: 'none', error: 'application-unavailable', configured };
  }

  let error = null;
  const fetchApplication = typeof client?.application?.fetch === 'function'
    ? client.application.fetch.bind(client.application)
    : null;

  if (fetchApplication) {
    try {
      const fetched = await fetchApplication();
      if (fetched && typeof fetched === 'object' && !client.application.owner) {
        // A fetch that returns the application without assigning `owner` still
        // carries the same field; prefer it over the stale reference.
        if (fetched.owner !== undefined) client.application.owner = fetched.owner;
      }
    } catch (caught) {
      // The API is down or the token lost a scope. Owner ids from configuration
      // still apply; the application's own owner simply stays unknown.
      error = String(caught?.code ?? caught?.status ?? caught?.message ?? 'application-fetch-failed').slice(0, 120);
      logger?.warn?.(`Could not fetch application owner data (${error}); only configured owner ids apply.`);
    }
  }

  const { ids, kind } = applicationOwnerIds(application);
  // A team that failed to load its members is not the same as a team with no
  // members: in both cases nothing is granted, and both are reported honestly.
  const verified = !error && ids.length > 0;
  if (!error && ids.length === 0) {
    logger?.warn?.('Application owner metadata is unavailable; only configured owner ids apply.');
  }

  return { ids, verified, kind, error, configured };
}

/**
 * A stable, read-only snapshot of the resolved owners for `getOwnerIds()`.
 * Cached so a command does not re-read a mutable object on every interaction.
 */
function createOwnerRegistry(initial = { ids: [] }) {
  let snapshot = Object.freeze({ ids: Object.freeze([...(initial.ids ?? [])]), verified: Boolean(initial.verified), kind: initial.kind ?? 'unknown' });
  return {
    get ids() {
      return [...snapshot.ids];
    },
    get verified() {
      return snapshot.verified;
    },
    get kind() {
      return snapshot.kind;
    },
    update(resolution = {}) {
      snapshot = Object.freeze({
        ids: Object.freeze([...new Set((resolution.ids ?? []).map((id) => String(id)))].sort()),
        verified: Boolean(resolution.verified),
        kind: resolution.kind ?? 'unknown',
      });
      return snapshot;
    },
  };
}

module.exports = {
  applicationOwnerIds,
  createOwnerRegistry,
  resolveApplicationOwners,
};
