'use strict';

const { PermissionFlagsBits } = require('discord.js');

const { applicationOwnerIds } = require('./ownership');

const ADMIN_FLAG = PermissionFlagsBits?.Administrator ?? 8n;

function ownerIdSet(ownerIds) {
  if (ownerIds instanceof Set) return ownerIds;
  if (Array.isArray(ownerIds)) return new Set(ownerIds.map(String));
  return new Set();
}

/**
 * Is this interaction's author the bot owner?
 *
 * Two sources, both required to be *positive* evidence: the configured BOT_OWNER_IDS
 * list, and the application owner the API reported (a user, or a team's members).
 *
 * There is no fallback that grants access when the second source is missing. An
 * application whose owner could not be fetched, a team whose members did not
 * load and an empty owner list all mean "no owner here" - the check fails closed,
 * because the alternative is that an API error becomes an elevation.
 */
function isOwner(interaction, ownerIds = []) {
  const userId = String(interaction?.user?.id ?? '');
  if (!userId) return false;

  if (ownerIdSet(ownerIds).has(userId)) return true;

  // Same resolver the startup path uses, so the two can never disagree about
  // what a team-owned application looks like.
  const { ids } = applicationOwnerIds(interaction?.client?.application ?? null);
  return ids.includes(userId);
}

function isAdministrator(interaction) {
  const permissions = interaction?.memberPermissions ?? interaction?.member?.permissions;
  if (!permissions || typeof permissions.has !== 'function') return false;

  try {
    return permissions.has(ADMIN_FLAG) || permissions.has('Administrator');
  } catch {
    return false;
  }
}

/**
 * Model switching is allowed only for the bot owner(s) or a guild admin,
 * enforced here in application code and not only via Discord permissions.
 */
function canManageModels(interaction, ownerIds = []) {
  return isOwner(interaction, ownerIds) || isAdministrator(interaction);
}

module.exports = {
  ADMIN_FLAG,
  canManageModels,
  isAdministrator,
  isOwner,
  ownerIdSet,
};
