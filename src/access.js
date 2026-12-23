'use strict';

// The one place that decides who may do what, and who gets into a channel.
// Everything else asks: socket handlers through socketHandlers/permissions.js,
// the PostgreSQL ones through asyncPermissions.js, other code through here.
// Nothing else should read the permission tables to make a decision, or the
// answers drift apart.
//
// Each yield is one read, so the same rules answer on both databases.
const { runSync, runAsync } = require('./db/transactionSteps');
const { parseRoleGate } = require('./roleGate');
const { OWNER_RANK } = require('./roleOrder');
const administrators = require('./administrators');
const everyone = require('./everyone');
const { CHANNEL_ONLY, NEEDS, PART_OF, READ_ONLY } = require('./permissionRules');

const NOT_MEMBER = 'Not a member of this channel';
const NO_ACCESS = 'You no longer have access to this channel';

// A failed read of the per-user overrides (user_role_perms) means an explicit
// deny cannot be ruled out, so it counts as one. The read runs on every
// permission check, so the log line is limited to once a minute.
let _overrideReadWarnedAt = 0;
function warnOverrideRead(where, err) {
  const now = Date.now();
  if (now - _overrideReadWarnedAt < 60 * 1000) return;
  _overrideReadWarnedAt = now;
  console.error(`[permissions] ${where}: override read failed, denying:`, err && err.message);
}

// ── A channel's access list (channel_access) ────────────
// Lines for one person, one role, or Everyone (neither), each a yes or a no
// for one permission. A sub-channel uses its parent's list until it gets one
// of its own (access_synced). In SQL, with the channel as c:
const LIST_OF = 'CASE WHEN c.access_synced = 1 AND c.parent_channel_id IS NOT NULL THEN c.parent_channel_id ELSE c.id END';

// What the lines that apply to someone add up to, for a yes and a no alike:
// what is set on the person comes before any role, here and then server-wide
// (own, null for nothing), of their roles the highest one with a line decides,
// and Everyone comes last. Null when nothing here decides. For one person
// (below) and for whole channels at once (channelMembership.js).
function listAnswer(lines, own = null, guest = false) {
  const person = lines.find(l => l.user_id != null);
  if (person) return { allowed: !!person.allowed, by: 'person' };
  if (own !== null) return { allowed: !!own, by: 'exception' };
  // Groups share the lowest place, and there a yes beats a no.
  const role = lines.filter(l => l.role_id != null).sort((a, b) => b.level - a.level || b.allowed - a.allowed)[0];
  if (role) return { allowed: !!role.allowed, by: 'role', roleId: role.role_id };
  const everyone = lines.find(l => l.role_id == null);
  // What Everyone is given in a channel is for members, not guests.
  return everyone && !(guest && everyone.allowed) ? { allowed: !!everyone.allowed, by: 'everyone' } : null;
}

// Whether someone may see a channel. See All Channels gets past what Everyone
// may not see, but not past a no for the person or their role.
function maySee(lines, seesAll) {
  if (listAnswer(lines)?.allowed ?? true) return true;
  return seesAll && (listAnswer(lines.filter(l => l.role_id != null || l.user_id != null))?.allowed ?? true);
}

// The lines that apply to a person: theirs, their roles' and Everyone's.
// Takes the user id twice.
const MINE = `(a.user_id = ? OR (a.user_id IS NULL AND (a.role_id IS NULL
  OR a.role_id IN (SELECT ur.role_id FROM user_roles ur WHERE ur.user_id = ? AND ur.channel_id IS NULL))))`;

function rules(db) {
  // Where a role given in a channel used to count: that channel and its
  // sub-channels. So for a channel, this is itself and its parent.
  function* getChannelRoleChain(channelId) {
    if (!channelId) return [];
    const ch = yield db.prepare('SELECT id, parent_channel_id FROM channels WHERE id = ?').get(channelId);
    return ch && ch.parent_channel_id ? [channelId, ch.parent_channel_id] : [channelId];
  }

  function* isOwner(userId) {
    return !!(yield db.prepare('SELECT is_admin FROM users WHERE id = ?').get(userId))?.is_admin;
  }

  // Passes every permission check (src/administrators.js).
  function* isAdministrator(userId) {
    return !!(yield db.prepare(administrators.ONE).get(userId));
  }

  // Someone's rank: the place of their highest role (src/roleOrder.js). The
  // same in every channel.
  function* getUserEffectiveLevel(userId) {
    if (yield* isOwner(userId)) return OWNER_RANK;
    const row = yield db.prepare(`
      SELECT MAX(r.level) AS level FROM roles r
      JOIN user_roles ur ON r.id = ur.role_id
      WHERE ur.user_id = ? AND ur.channel_id IS NULL AND r.scope = 'server'
    `).get(userId);
    return Math.max(0, (row && row.level) || 0);
  }

  const isGuest = function* (userId) {
    return !!(yield db.prepare('SELECT is_guest FROM users WHERE id = ?').get(userId))?.is_guest;
  };

  // What is set on the person server-wide for one permission: 0 no, 1 yes,
  // null nothing. No wins. (#5433)
  function* ownSetting(userId, permission) {
    const row = yield db.prepare(`
      SELECT allowed FROM user_role_perms WHERE user_id = ? AND permission = ? AND channel_id IS NULL ORDER BY allowed ASC LIMIT 1
    `).get(userId, permission);
    return row ? row.allowed : null;
  }

  // The lines about someone in a channel's access list. Null for a DM, which
  // has no list.
  function* channelLines(userId, permission, channelId) {
    const ch = yield db.prepare(`SELECT c.is_dm, ${LIST_OF} AS list_id FROM channels c WHERE c.id = ?`).get(channelId);
    if (!ch) return [];
    if (ch.is_dm) return null;
    return yield db.prepare(`
      SELECT a.role_id, a.user_id, a.allowed, r.level FROM channel_access a LEFT JOIN roles r ON r.id = a.role_id
      WHERE a.channel_id = ? AND a.permission = ? AND ${MINE}
    `).all(ch.list_id, permission, userId, userId);
  }

  // What someone may do server-wide: what is set on them, then Everyone and
  // their roles, which only add.
  function* serverWide(userId, permission) {
    const own = yield* ownSetting(userId, permission);
    if (own === 0 || own === 1) return own === 1;
    if (yield db.prepare(everyone.HOLDS).get(userId, permission)) return true;
    return !!(yield db.prepare(`
      SELECT 1 AS yes FROM role_permissions rp
      JOIN roles r ON rp.role_id = r.id
      JOIN user_roles ur ON r.id = ur.role_id
      WHERE ur.user_id = ? AND rp.permission = ? AND rp.allowed = 1 AND ur.channel_id IS NULL AND r.scope = 'server'
      LIMIT 1
    `).get(userId, permission));
  }

  // One permission by itself, and what decided it. The first that has an
  // answer: what is set on the person, the channel's access list, then what
  // Everyone and their roles may do server-wide.
  function* ruling(userId, permission, channelId, lines) {
    const channelOnly = CHANNEL_ONLY.includes(permission);
    const guest = yield* isGuest(userId);
    if (permission === 'see_channel') {
      // A guest is let into single channels (the guest_channels setting).
      if (guest) return { allowed: !!(yield db.prepare('SELECT 1 AS yes FROM channel_members WHERE channel_id = ? AND user_id = ?').get(channelId, userId)), by: 'guest' };
      const answer = listAnswer(lines) || { allowed: true, by: 'default' };
      return answer.allowed || !maySee(lines, yield* serverWide(userId, 'view_all_channels')) ? answer : { allowed: true, by: 'view_all_channels' };
    }
    const answer = listAnswer(lines, channelOnly ? null : yield* ownSetting(userId, permission), guest)
      || (channelOnly ? { allowed: true, by: 'default' } : { allowed: yield* serverWide(userId, permission), by: 'server' });
    // Read-Only Override answers a channel that is read-only for Everyone,
    // not a no for the person or their role.
    if (!answer.allowed && answer.by === 'everyone' && READ_ONLY.includes(permission)
        && (yield* userHasPermission(userId, 'read_only_override', channelId))) return { allowed: true, by: 'read_only_override' };
    return answer;
  }

  // What a permission comes to for someone where the channel's list says
  // nothing about it, by itself. For the channel's permission settings.
  function* neutral(userId, permission, channelId) {
    if (yield* isAdministrator(userId)) return { allowed: true, by: 'administrator' };
    return yield* ruling(userId, permission, channelId, []);
  }

  // Whether someone may do something, and why: { allowed, by, roleId, perm }.
  // by 'needs' means it takes another permission (perm) that they don't have,
  // 'part' that it comes with a larger one.
  function* explain(userId, permission, channelId = null) {
    if (yield* isAdministrator(userId)) return { allowed: true, by: 'administrator' };
    if (permission === 'administrator') return { allowed: false, by: 'server' };
    try {
      const lines = channelId ? yield* channelLines(userId, permission, channelId) : [];
      // Being in a DM is all it takes to read and write there.
      if (!lines && CHANNEL_ONLY.includes(permission)) return { allowed: true, by: 'dm' };
      if (!channelId && CHANNEL_ONLY.includes(permission)) return { allowed: false, by: 'server' };
      if (permission !== 'see_channel' && lines && channelId && !(yield* userHasPermission(userId, 'see_channel', channelId))) {
        return { allowed: false, by: 'needs', perm: 'see_channel' };
      }
      const answer = yield* ruling(userId, permission, channelId, lines || []);
      const larger = PART_OF[permission];
      if (!answer.allowed && larger && (yield* userHasPermission(userId, larger, channelId))) return { allowed: true, by: 'part', perm: larger };
      const needs = answer.allowed && NEEDS[permission];
      if (!needs || (!channelId && needs.every(p => CHANNEL_ONLY.includes(p)))) return answer;
      for (const p of needs) if (yield* userHasPermission(userId, p, channelId)) return answer;
      return { allowed: false, by: 'needs', perm: needs[needs.length - 1] };
    } catch (err) {
      // Fail closed: carrying on without the lists could ignore a no.
      warnOverrideRead('userHasPermission', err);
      return { allowed: false, by: 'error' };
    }
  }

  function* userHasPermission(userId, permission, channelId = null) {
    return (yield* explain(userId, permission, channelId)).allowed;
  }

  // Whether a permission was taken from this person, for the few things that
  // are allowed unless it was.
  function* isDenied(userId, permission, channelId = null) {
    if (yield* isAdministrator(userId)) return false;
    try {
      const lines = (channelId && (yield* channelLines(userId, permission, channelId))) || [];
      return !(listAnswer(lines, yield* ownSetting(userId, permission), yield* isGuest(userId))?.allowed ?? true);
    } catch (err) {
      warnOverrideRead('isDenied', err);
      return true;
    }
  }

  // The same for a whole list at once: without what lacks something it needs,
  // and with what comes along with a larger one.
  function withRelated(held) {
    const perms = new Set(held);
    for (const [perm, larger] of Object.entries(PART_OF)) if (perms.has(larger)) perms.add(perm);
    return [...perms].filter(p => !NEEDS[p] || NEEDS[p].some(n => CHANNEL_ONLY.includes(n) || perms.has(n)));
  }

  // Only what they hold server-wide: what they may hand out, and what shows
  // the buttons that act on the whole server (#5433).
  function* getUserGlobalPermissions(userId) {
    return (yield* isAdministrator(userId)) ? ['*'] : withRelated(yield* heldServerWide(userId));
  }

  // What Everyone, their roles and what is set on them come to, each
  // permission by itself.
  function* heldServerWide(userId) {
    const rows = yield db.prepare(`
      SELECT DISTINCT rp.permission FROM role_permissions rp
      JOIN roles r ON rp.role_id = r.id
      JOIN user_roles ur ON r.id = ur.role_id
      WHERE ur.user_id = ? AND rp.allowed = 1 AND ur.channel_id IS NULL AND r.scope = 'server'
    `).all(userId);
    const perms = new Set([...rows, ...(yield db.prepare(everyone.HELD).all(userId))].map(r => r.permission));
    try {
      const own = yield db.prepare('SELECT permission, allowed FROM user_role_perms WHERE user_id = ? AND channel_id IS NULL ORDER BY allowed DESC').all(userId);
      for (const o of own) {
        if (o.allowed === 1) perms.add(o.permission);
        else if (o.allowed === 0) perms.delete(o.permission);
      }
    } catch (err) {
      // Fail closed: role perms without their deny overrides could over-grant,
      // and callers use this list to decide what someone may hand out.
      warnOverrideRead('permission list', err);
      return new Set();
    }
    return perms;
  }

  // What someone may do in single channels, where that is not what they may do
  // server-wide: a Map of channel id to { permission: true or false }. What
  // only channels decide is listed where it is a no. The same answers as
  // userHasPermission, for every channel in one go. A guest goes by the
  // channels they were put in, so see_channel is not theirs here.
  function* channelDifferences(userId) {
    const found = new Map();
    if (yield* isAdministrator(userId)) return found;
    const held = yield* heldServerWide(userId);
    const base = new Set([...withRelated(held), ...CHANNEL_ONLY]);
    const guest = yield* isGuest(userId);
    let own;
    try {
      // Sorted so that a no is what stays.
      own = new Map((yield db.prepare('SELECT permission, allowed FROM user_role_perms WHERE user_id = ? AND channel_id IS NULL ORDER BY allowed DESC').all(userId))
        .map(o => [o.permission, o.allowed]));
    } catch (err) {
      // The server-wide list is empty then too, so nothing is given anywhere.
      warnOverrideRead('channel differences', err);
      return found;
    }
    const lines = yield db.prepare(`
      SELECT c.id AS room, a.role_id, a.user_id, a.permission, a.allowed, r.level
      FROM channels c JOIN channel_access a ON a.channel_id = ${LIST_OF} LEFT JOIN roles r ON r.id = a.role_id
      WHERE c.is_dm = 0 AND ${MINE}
    `).all(userId, userId);
    for (const [room, inRoom] of Map.groupBy(lines, l => l.room)) {
      const byPerm = Map.groupBy(inRoom, l => l.permission);
      const ruled = (perm) => {
        const mine = byPerm.get(perm) || [];
        if (perm === 'see_channel') return guest || maySee(mine, held.has('view_all_channels'));
        const answer = listAnswer(mine, CHANNEL_ONLY.includes(perm) ? null : own.get(perm) ?? null, guest);
        if (answer && !answer.allowed && answer.by === 'everyone' && READ_ONLY.includes(perm)) return may('read_only_override');
        return answer ? answer.allowed : held.has(perm) || CHANNEL_ONLY.includes(perm);
      };
      const may = (perm) => {
        if (ruled(perm)) return !NEEDS[perm] || NEEDS[perm].some(may);
        return !!PART_OF[perm] && may(PART_OF[perm]);
      };
      const here = {};
      for (const perm of new Set([...byPerm.keys(), ...Object.keys(NEEDS), ...Object.keys(PART_OF)])) {
        if (may(perm) !== base.has(perm)) here[perm] = !base.has(perm);
      }
      if (Object.keys(here).length) found.set(room, here);
    }
    return found;
  }

  // Everything someone holds anywhere, server-wide and in single channels,
  // for the app's menus.
  function* getUserPermissions(userId) {
    const perms = new Set(yield* getUserGlobalPermissions(userId));
    for (const here of (yield* channelDifferences(userId)).values()) {
      for (const [perm, allowed] of Object.entries(here)) if (allowed) perms.add(perm);
    }
    return [...perms];
  }

  function* getUserRoles(userId) {
    return yield db.prepare(`
      SELECT DISTINCT r.id, r.name, r.level, r.scope, r.color, r.color2, r.color_shimmer, ur.channel_id
      FROM roles r
      JOIN user_roles ur ON r.id = ur.role_id
      WHERE ur.user_id = ?
      ORDER BY r.level DESC, r.id, ur.channel_id
    `).all(userId);
  }

  // The server-wide max_upload_mb is the floor for everyone; a role can raise
  // it for its holders, and the highest cap among a user's roles wins.
  function* getUserUploadMb(userId) {
    const base = parseInt((yield db.prepare("SELECT value FROM server_settings WHERE key = 'max_upload_mb'").get())?.value, 10) || 25;
    const row = yield db.prepare(`
      SELECT MAX(r.max_upload_mb) AS cap FROM roles r
      JOIN user_roles ur ON ur.role_id = r.id
      WHERE ur.user_id = ? AND ur.channel_id IS NULL AND r.max_upload_mb IS NOT NULL
    `).get(userId);
    return Math.max(base, parseInt(row?.cap, 10) || 0);
  }

  // A channel's required roles (src/roleGate.js). Held server-wide counts, and
  // so does the same role given in this very channel.
  function* roleGateAllows(userId, channel) {
    const gate = parseRoleGate(channel && channel.role_gate);
    if (!gate) return true;
    const rows = yield db.prepare('SELECT role_id FROM user_roles WHERE user_id = ? AND (channel_id IS NULL OR channel_id = ?)')
      .all(userId, channel.id || 0);
    const held = new Set(rows.map(r => r.role_id));
    return gate.mode === 'all' ? gate.roles.every(r => held.has(r)) : gate.roles.some(r => held.has(r));
  }

  function* refusal(user, channelId, administratorsEnter) {
    const ch = channelId ? yield db.prepare('SELECT id, is_dm FROM channels WHERE id = ?').get(channelId) : null;
    if (!ch) return 'Channel not found';
    if (administratorsEnter && user.isAdmin && !ch.is_dm) return null;
    // Locked on PostgreSQL, so nobody is removed between this and the write.
    const lock = db.sql ? db.sql.lock('share') : '';
    if (!(yield db.prepare(`SELECT 1 AS yes FROM channel_members WHERE channel_id = ? AND user_id = ?${lock}`).get(ch.id, user.id))) return NOT_MEMBER;
    return user.isAdmin || (yield* userHasPermission(user.id, 'see_channel', ch.id)) ? null : NO_ACCESS;
  }

  // Why this person can't open a channel, or null when they can: they are in
  // it and its access list still lets them see it. Administrators open every
  // channel except a DM they are not in. user: { id, isAdmin }.
  function* openRefusal(user, channelId) { return yield* refusal(user, channelId, true); }

  // The same for what takes being in the channel, administrators included,
  // such as posting and joining voice.
  function* memberRefusal(user, channelId) { return yield* refusal(user, channelId, false); }

  return {
    getChannelRoleChain, isOwner, isAdministrator, getUserEffectiveLevel, userHasPermission, explain, neutral, isDenied,
    getUserPermissions, getUserGlobalPermissions, channelDifferences, getUserRoles, getUserUploadMb, roleGateAllows, openRefusal, memberRefusal
  };
}

const answer = (run) => (db) => Object.fromEntries(
  Object.entries(rules(db)).map(([name, rule]) => [name, (...args) => run(rule(...args))]));

module.exports = { sync: answer(runSync), async: answer(runAsync), rules, listAnswer, maySee, LIST_OF };
