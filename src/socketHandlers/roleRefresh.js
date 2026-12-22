'use strict';

// Pushing changed roles and permissions to the people who hold them, live,
// so nobody has to reconnect to see what they may now do. Made once by
// setupSocketHandlers and shared by the role handlers (roles.js) and server
// template imports.

module.exports = function createRoleRefresh(ctx) {
  const {
    io, db, state, userHasPermission, isOwner, isAdministrator, getUserEffectiveLevel,
    getUserPermissions, getUserGlobalPermissions, getUserRoles,
    roleGateAllows, syncRoleGateMemberships, emitOnlineUsers, getEnrichedChannels, onRolesChanged, cutOff
  } = ctx;

  function pushChannelList(userId) {
    for (const [, s] of io.sockets.sockets) {
      if (s.user && s.user.id === userId) {
        s.emit('channels-list', getEnrichedChannels(userId, s.user.isAdmin, (room) => s.join(room)));
      }
    }
  }

  // ── Helper: undo view_all_channels auto-joins ───────────
  // Granting the permission writes a real membership row for every channel, so
  // losing it has to take those rows back. Without this, demoting a mod leaves
  // them sitting in every private channel on the server, which is the opposite
  // of what demoting someone means. No-ops when they still hold the permission
  // through some other role, and never touches memberships they got another
  // way. (#5512)
  function syncSeeAllMemberships(userId) {
    const row = db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId);
    if (row && row.is_admin) return;
    if (userHasPermission(userId, 'view_all_channels')) return;

    const losing = db.prepare(`
      SELECT c.code FROM channel_members cm
      JOIN channels c ON c.id = cm.channel_id
      WHERE cm.user_id = ? AND cm.auto_all_channels = 1
    `).all(userId);
    if (!losing.length) return;

    db.prepare('DELETE FROM channel_members WHERE user_id = ? AND auto_all_channels = 1').run(userId);

    // Leaving the rooms and calls matters as much as the rows do: a socket
    // still in channel:<code> keeps receiving live messages from a channel
    // the user can no longer open.
    cutOff?.(userId, losing.map(ch => ch.code), 'You no longer have access to this channel');
    pushChannelList(userId);
  }

  // Role-gated channels: a role change can open or close them for this user.
  // Holding the required roles is membership (#5649), so the rows follow the
  // roles; then leave the rooms they lost and push a fresh list either way.
  function syncRoleGateRooms(userId) {
    const gated = db.prepare('SELECT id, code, role_gate FROM channels WHERE role_gate IS NOT NULL').all();
    if (!gated.length || isAdministrator(userId)) return;
    try { syncRoleGateMemberships({ userId }); } catch (err) { console.error('role gate membership sync failed:', err.message); }
    const lost = gated.filter(ch => !roleGateAllows(userId, ch)).map(ch => ch.code);
    cutOff?.(userId, lost, 'This channel needs a role you do not hold');
    pushChannelList(userId);
  }

  // Which channels someone is in follows what they may see: every channel
  // while they hold View All Channels or Administrator, and out again of the
  // ones that added once they do not.
  function syncChannels(userId) {
    if (userHasPermission(userId, 'view_all_channels')) pushChannelList(userId);
    else syncSeeAllMemberships(userId);
    syncRoleGateRooms(userId);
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
      for (const row of affected) { pushUserRoleState(row.user_id); syncChannels(row.user_id); }
    }
  }

  return { pushChannelList, syncChannels, pushUserRoleState, refreshRoleHolders, refreshEveryone };
};
