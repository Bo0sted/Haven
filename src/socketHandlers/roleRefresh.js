'use strict';

// Pushing changed roles and permissions to the people who hold them, live,
// so nobody has to reconnect to see what they may now do. Made once by
// setupSocketHandlers and shared by the role handlers (roles.js) and server
// template imports.

const { sync } = require('../channelMembership');

module.exports = function createRoleRefresh(ctx) {
  const {
    io, db, state, isOwner, isAdministrator, getUserEffectiveLevel,
    getUserPermissions, getUserGlobalPermissions, getUserRoles,
    emitOnlineUsers, getEnrichedChannels, onRolesChanged, cutOff
  } = ctx;

  function pushChannelList(userId) {
    for (const [, s] of io.sockets.sockets) {
      if (s.user && s.user.id === userId) {
        s.emit('channels-list', getEnrichedChannels(userId, s.user.isAdmin, (room) => s.join(room)));
      }
    }
  }

  // The live side of a change in who is in which channel, as given by
  // src/channelMembership.js: out of the rooms and calls of what they lost,
  // and a fresh list, which joins the rooms of what they gained.
  function follow(changes, reason) {
    for (const [userId, theirs] of Map.groupBy(changes, c => c.userId)) {
      cutOff?.(userId, theirs.filter(c => !c.joined).map(c => c.code), reason);
      pushChannelList(userId);
    }
  }

  // Someone's roles or settings changed, and with them what they see and what
  // they may do in each channel.
  function syncChannels(userId) {
    follow(sync(db, { userId }));
    pushChannelList(userId);
  }
  function syncEveryone() {
    const changes = sync(db);
    follow(changes);
    const done = new Set(changes.map(c => c.userId));
    for (const id of new Set([...io.sockets.sockets.values()].filter(s => s.user).map(s => s.user.id))) if (!done.has(id)) pushChannelList(id);
  }

  // ── Notify helper: push one user's recomputed role state to their sockets ──
  // Recomputes from the DB, so it's correct whether the change was to the
  // user's role ASSIGNMENTS (assign/revoke/promote) or to the PERMISSIONS of a
  // role they already hold (update-role / reset-roles-to-default).
  function pushUserRoleState(userId) {
    onRolesChanged?.(userId);
    const sockets = [...io.sockets.sockets.values()].filter(s => s.user && s.user.id === userId);
    if (!sockets.length) return;
    const now = {
      roles: getUserRoles(userId),
      effectiveLevel: getUserEffectiveLevel(userId),
      isOwner: isOwner(userId),
      isAdmin: isAdministrator(userId),
    };
    const permissions = getUserPermissions(userId), globalPermissions = getUserGlobalPermissions(userId);
    for (const s of sockets) {
      Object.assign(s.user, now);
      // The admin-only live updates (secrets among them) follow the role.
      if (now.isAdmin) s.join('admins'); else s.leave('admins');
      s.emit('roles-updated', { ...now, permissions, globalPermissions });
    }
  }

  // The order changed, so everyone's rank may have.
  function refreshEveryone() {
    const ids = new Set([...io.sockets.sockets.values()].filter(s => s.user && !s.user.isBot).map(s => s.user.id));
    for (const id of ids) pushUserRoleState(id);
    for (const [code] of state.channelUsers) emitOnlineUsers(code);
  }

  // A role's permissions or looks changed. Everyone online gets fresh member
  // lists (badges and ordering), and each holder of the roles gets their own
  // recomputed permission set: the payload-less roles-updated broadcast only
  // nudges open Role Management screens, so without this a moderator granted
  // e.g. ban_ip kept their old permissions until they reconnected. Used by
  // update-role and by server template imports.
  function refreshRoleHolders(roleIds) {
    for (const [code] of state.channelUsers) { emitOnlineUsers(code); }
    for (const roleId of roleIds) {
      const affected = db.prepare('SELECT DISTINCT user_id FROM user_roles WHERE role_id = ?').all(roleId);
      for (const row of affected) pushUserRoleState(row.user_id);
    }
    syncEveryone();
  }

  // The same for what Everyone may do. Offline people too, as it can open
  // every channel or close them again.
  function refreshAllMembers() {
    for (const [code] of state.channelUsers) emitOnlineUsers(code);
    for (const { id } of db.prepare('SELECT id FROM users WHERE COALESCE(is_guest, 0) = 0').all()) pushUserRoleState(id);
    syncEveryone();
  }

  return { pushChannelList, follow, syncChannels, syncEveryone, pushUserRoleState, refreshRoleHolders, refreshEveryone, refreshAllMembers };
};
