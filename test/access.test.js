'use strict';

// Who may do what is decided in one place (src/access.js), for both databases
// and for every handler. These pin its answers, and that nothing else starts
// deciding for itself.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { SqliteDatabase } = require('../src/db/sqlite');
const access = require('../src/access');

const OWNER = 1, ANN = 2, BOT = 3, GUEST = 4;
const LOBBY = 1, SUB = 2, OTHER = 3, DM = 4;
const HELPER = 1, MUTED = 2, ADMINS = 3;

function open() {
  const db = new SqliteDatabase(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, is_admin INTEGER DEFAULT 0, is_bot INTEGER DEFAULT 0, is_guest INTEGER DEFAULT 0);
    CREATE TABLE bans (user_id INTEGER);
    CREATE TABLE channels (id INTEGER PRIMARY KEY, parent_channel_id INTEGER, is_dm INTEGER DEFAULT 0, access_synced INTEGER DEFAULT 0);
    CREATE TABLE channel_members (channel_id INTEGER, user_id INTEGER);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, level INTEGER, scope TEXT);
    CREATE TABLE role_permissions (role_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE everyone_permissions (permission TEXT PRIMARY KEY);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER, channel_id INTEGER);
    CREATE TABLE channel_access (channel_id INTEGER, role_id INTEGER, user_id INTEGER, permission TEXT, allowed INTEGER);
    CREATE TABLE user_role_perms (user_id INTEGER, channel_id INTEGER, permission TEXT, allowed INTEGER);
    INSERT INTO users VALUES (1, 1, 0, 0), (2, 0, 0, 0), (3, 0, 1, 0), (4, 0, 0, 1);
    INSERT INTO channels VALUES (1, NULL, 0, 0), (2, 1, 0, 1), (3, NULL, 0, 0), (4, NULL, 1, 0);
    INSERT INTO roles VALUES (1, 2, 'server'), (2, 1, 'server'), (3, 3, 'server');
    INSERT INTO role_permissions VALUES (1, 'pin_message', 1), (3, 'administrator', 1);
    INSERT INTO everyone_permissions VALUES ('use_voice');
  `);
  const give = (user, role, channel = null) => db.prepare('INSERT INTO user_roles VALUES (?, ?, ?)').run(user, role, channel);
  const set = (user, permission, allowed, channel = null) => db.prepare('INSERT INTO user_role_perms VALUES (?, ?, ?, ?)').run(user, channel, permission, allowed);
  const join = (user, channel) => db.prepare('INSERT INTO channel_members VALUES (?, ?)').run(channel, user);
  // A line of a channel's access list, for a { role }, a { user } or everyone.
  const line = (channel, permission, allowed, { role = null, user = null } = {}) => db.prepare('INSERT INTO channel_access VALUES (?, ?, ?, ?, ?)').run(channel, role, user, permission, allowed);
  // SUB stops going by LOBBY's list.
  const setApart = () => db.prepare('UPDATE channels SET access_synced = 0 WHERE id = ?').run(SUB);
  // Asked the way both databases ask. They must agree.
  const now = access.sync(db), later = access.async(db.async);
  const ask = async (question, ...args) => {
    const answer = now[question](...args);
    assert.deepEqual(await later[question](...args), answer, `${question} differs between the databases`);
    return answer;
  };
  const may = (user, permission, channel, options) => ask('userHasPermission', user, permission, channel, options);
  return { db, give, set, join, line, setApart, ask, may };
}

test('what is set on the person decides, then roles and Everyone add up', async () => {
  const { give, set, may } = open();
  assert.equal(await may(ANN, 'use_voice'), true, 'Everyone');
  assert.equal(await may(BOT, 'use_voice'), true);
  assert.equal(await may(GUEST, 'use_voice'), false, 'guests have their own settings');
  assert.equal(await may(ANN, 'pin_message'), false);
  give(ANN, HELPER);
  assert.equal(await may(ANN, 'pin_message'), true, 'a role');
  set(ANN, 'pin_message', 0);
  set(ANN, 'use_voice', 0);
  assert.equal(await may(ANN, 'pin_message'), false, 'no on the person beats the role');
  assert.equal(await may(ANN, 'use_voice'), false, 'and Everyone');
  assert.equal(await may(OWNER, 'anything'), true);
});

test('a channel answers before the server does: the person, then roles, then Everyone', async () => {
  const { give, set, line, setApart, may, ask } = open();
  line(LOBBY, 'pin_message', 0);
  give(ANN, HELPER);
  assert.deepEqual([await may(ANN, 'pin_message', LOBBY), await may(ANN, 'pin_message', SUB), await may(ANN, 'pin_message', OTHER)], [false, false, true],
    'a sub-channel in sync goes by its parent');
  line(LOBBY, 'pin_message', 0, { role: MUTED });
  line(LOBBY, 'pin_message', 1, { role: HELPER });
  give(ANN, MUTED);
  assert.equal(await may(ANN, 'pin_message', LOBBY), true, 'between roles the higher one decides');
  line(LOBBY, 'pin_message', 0, { user: ANN });
  assert.equal(await may(ANN, 'pin_message', LOBBY), false, 'the person beats their roles');
  assert.equal(await may(ANN, 'pin_message', SUB), false);
  setApart();
  assert.equal(await may(ANN, 'pin_message', SUB), true, 'with its own list, nothing said for the parent counts');
  set(ANN, 'use_voice', 0);
  line(LOBBY, 'use_voice', 1);
  assert.deepEqual([await may(ANN, 'use_voice', LOBBY), await may(ANN, 'use_voice', OTHER)], [false, false], 'what is set on the person beats what a channel gives Everyone');
  line(LOBBY, 'use_voice', 1, { user: ANN });
  assert.deepEqual([await may(ANN, 'use_voice', LOBBY), await may(ANN, 'use_voice', OTHER)], [true, false], 'and what is set on them in the channel beats that');
  assert.equal(await may(GUEST, 'use_voice', LOBBY), false, 'what Everyone gets is not for guests');
  assert.deepEqual((await ask('getUserGlobalPermissions', ANN)).sort(), ['pin_message'], 'only this may be handed out');
  assert.equal(await ask('getUserEffectiveLevel', ANN), 2, 'and a channel gives no rank');
  assert.deepEqual([...await ask('channelDifferences', ANN)], [[LOBBY, { pin_message: false, use_voice: true }]],
    'the lists the app gets say the same');
});

test('the person beats their roles and the higher role beats the lower, for a yes and a no alike', async () => {
  const says = [null, 0, 1];
  for (const person of says) for (const server of says) for (const high of says) for (const low of says) for (const all of says) {
    const { db, give, set, line, may, ask } = open();
    // MUTED is the lower of the two, whichever came first.
    give(ANN, MUTED); give(ANN, HELPER);
    let see;
    for (const perm of ['see_channel', 'pin_message']) {
      if (low !== null) line(LOBBY, perm, low, { role: MUTED });
      if (high !== null) line(LOBBY, perm, high, { role: HELPER });
      if (all !== null) line(LOBBY, perm, all);
      if (person !== null) line(LOBBY, perm, person, { user: ANN });
      if (server !== null) set(ANN, perm, server);
      const role = high ?? low;
      // Seeing a channel is only for the channel to say.
      const expected = perm === 'see_channel' ? person ?? role ?? all ?? 1 : see ? person ?? server ?? role ?? all ?? 1 : 0;
      if (perm === 'see_channel') see = expected;
      const told = `${perm}: person ${person}, server-wide ${server}, higher role ${high}, lower role ${low}, Everyone ${all}`;
      assert.equal(await may(ANN, perm, LOBBY), !!expected, told);
      assert.equal(await may(ANN, perm, SUB), !!expected, `${told}, under it`);
      const here = (await ask('channelDifferences', ANN)).get(LOBBY)?.[perm] ?? (perm === 'see_channel' || (await ask('getUserGlobalPermissions', ANN)).includes(perm));
      if (see) assert.equal(here, !!expected, `${told}, as the app is told`);
    }
    db.close();
  }
});

test('someone let into a private channel is not let into one under it with its own list', async () => {
  const { set, line, setApart, may } = open();
  line(LOBBY, 'see_channel', 0); line(LOBBY, 'see_channel', 1, { user: ANN });
  assert.equal(await may(ANN, 'see_channel', SUB), true);
  setApart(); line(SUB, 'see_channel', 0);
  assert.equal(await may(ANN, 'see_channel', SUB), false);
  set(ANN, 'see_channel', 1);
  assert.equal(await may(ANN, 'see_channel', SUB), false, 'and nothing set server-wide says otherwise');
});

test('reading only: a no to posting stays in its channel, and Read-Only Override answers only that one', async () => {
  const { set, line, setApart, may } = open();
  line(LOBBY, 'send_messages', 0);
  const posts = async () => [await may(ANN, 'send_messages', LOBBY), await may(ANN, 'send_messages', SUB), await may(ANN, 'send_messages', OTHER)];
  assert.deepEqual(await posts(), [false, false, true]);
  setApart();
  assert.deepEqual(await posts(), [false, true, true]);
  set(ANN, 'read_only_override', 1);
  assert.equal(await may(ANN, 'send_messages', LOBBY), true);
  line(LOBBY, 'send_messages', 0, { user: ANN });
  assert.equal(await may(ANN, 'send_messages', LOBBY), false, 'not a no meant for the person');
  assert.equal(await may(OWNER, 'send_messages', LOBBY), true);
});

test('a permission is worth nothing without what it needs, and comes along with a larger one', async () => {
  const { give, set, line, may, ask, db } = open();
  const inLobby = async (...perms) => { const all = []; for (const p of perms) all.push(await may(ANN, p, LOBBY)); return all; };
  const told = async (perm) => (await ask('channelDifferences', ANN)).get(LOBBY)?.[perm];
  set(ANN, 'upload_files', 1);
  assert.deepEqual(await inLobby('send_messages', 'post_in_threads', 'create_threads', 'upload_files'), [true, true, true, true]);

  // Threads stay open where the channel is not, and files with them.
  line(LOBBY, 'send_messages', 0);
  assert.deepEqual(await inLobby('send_messages', 'post_in_threads', 'create_threads', 'upload_files'), [false, true, true, true]);
  line(LOBBY, 'post_in_threads', 0, { user: ANN });
  line(LOBBY, 'create_threads', 1, { user: ANN });
  assert.deepEqual(await inLobby('post_in_threads', 'create_threads', 'upload_files'), [false, false, false], 'a yes to new threads is remembered, not counted');
  assert.deepEqual([await told('create_threads'), await told('upload_files')], [false, false]);
  assert.equal(await may(ANN, 'upload_files'), true, 'in general they still may');
  assert.deepEqual(await ask('explain', ANN, 'create_threads', LOBBY), { allowed: false, by: 'needs', perm: 'post_in_threads' });

  // Someone who can't see the channel can do nothing there.
  give(ANN, HELPER);
  assert.equal(await may(ANN, 'pin_message', LOBBY), true);
  line(LOBBY, 'see_channel', 0);
  assert.deepEqual(await ask('explain', ANN, 'pin_message', LOBBY), { allowed: false, by: 'needs', perm: 'see_channel' });

  set(ANN, 'delete_message', 1); set(ANN, 'delete_lower_messages', 0);
  assert.equal(await may(ANN, 'delete_lower_messages', OTHER), true);
  set(ANN, 'manage_music_queue', 1);
  assert.equal(await may(ANN, 'manage_music_queue'), true);
  set(ANN, 'use_voice', 0);
  assert.equal(await may(ANN, 'manage_music_queue'), false);
  db.close();
});

test('the app has the same rules for its locks', async () => {
  const catalog = await import('../public/js/modules/perm-catalog.js');
  const { CHANNEL_ONLY, NEEDS, PART_OF } = require('../src/permissionRules');
  assert.deepEqual([catalog.CHANNEL_ONLY, catalog.NEEDS, catalog.PART_OF], [CHANNEL_ONLY, NEEDS, PART_OF]);
  assert.deepEqual([...catalog.CHANNEL_PERMS].sort(), [...require('../src/accessLists').CHANNEL_PERMS].sort());
});

test('View All Channels gets past what Everyone may not see, not past a no for the person', async () => {
  const { set, line, may, ask } = open();
  line(LOBBY, 'see_channel', 0);
  const sees = async () => [await may(ANN, 'see_channel', LOBBY), await may(ANN, 'see_channel', SUB), await may(ANN, 'see_channel', OTHER)];
  assert.deepEqual(await sees(), [false, false, true]);
  set(ANN, 'view_all_channels', 1);
  assert.deepEqual(await sees(), [true, true, true]);
  line(LOBBY, 'see_channel', 0, { user: ANN });
  assert.deepEqual(await sees(), [false, false, true]);
  assert.deepEqual([...await ask('channelDifferences', ANN)], [[LOBBY, { see_channel: false }], [SUB, { see_channel: false }]]);
});

test('Administrator passes everything, but only from a role held server-wide, by a member', async () => {
  const { db, give, ask, may } = open();
  give(ANN, ADMINS, LOBBY);
  assert.equal(await may(ANN, 'ban_user', LOBBY), false);
  for (const user of [ANN, BOT, GUEST]) give(user, ADMINS);
  assert.deepEqual([await may(ANN, 'ban_user'), await may(BOT, 'ban_user'), await may(GUEST, 'ban_user')], [true, false, false]);
  assert.deepEqual(await ask('getUserPermissions', ANN), ['*']);
  assert.equal(await may(BOT, 'administrator'), false);
  db.prepare('INSERT INTO bans VALUES (?)').run(ANN);
  assert.equal(await may(ANN, 'ban_user'), false);
});

test('opening a channel takes being in it and still being let in', async () => {
  const { give, join, line, ask } = open();
  const ann = { id: ANN, isAdmin: false }, owner = { id: OWNER, isAdmin: true }, guest = { id: GUEST, isAdmin: false };
  const both = async (user, channel) => [await ask('openRefusal', user, channel), await ask('memberRefusal', user, channel)];
  assert.deepEqual(await both(ann, LOBBY), Array(2).fill('Not a member of this channel'));
  join(ANN, LOBBY);
  join(GUEST, LOBBY);
  assert.deepEqual([await both(ann, LOBBY), await both(guest, LOBBY)], [[null, null], [null, null]]);
  line(LOBBY, 'see_channel', 0);
  assert.deepEqual(await both(ann, LOBBY), Array(2).fill('You no longer have access to this channel'));
  assert.deepEqual(await both(guest, LOBBY), [null, null], 'a guest goes by the channels they were put in');
  line(LOBBY, 'see_channel', 1, { role: HELPER });
  give(ANN, HELPER);
  assert.deepEqual(await both(ann, LOBBY), [null, null]);
  // An administrator opens every channel, but has to be in it to post, and a
  // DM is only for the people in it.
  assert.deepEqual(await both(owner, LOBBY), [null, 'Not a member of this channel']);
  assert.deepEqual(await both(owner, DM), Array(2).fill('Not a member of this channel'));
  for (const none of [99, null, undefined, 0]) assert.deepEqual(await both(owner, none), Array(2).fill('Channel not found'));
});

test('when what is set on a person or in a channel cannot be read, the answer is no', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { db, give, ask, may } = open();
  give(ANN, HELPER);
  db.exec('ALTER TABLE channel_access RENAME TO gone');
  assert.deepEqual([await may(ANN, 'pin_message', LOBBY), await may(ANN, 'see_channel', LOBBY), await may(ANN, 'pin_message')], [false, false, true]);
  db.exec('ALTER TABLE gone RENAME TO channel_access');
  db.exec('DROP TABLE user_role_perms');
  // Administrators are found by the same table, so ask past that.
  t.mock.method(db, 'prepare', ((prepare) => (sql) => (sql.includes('FROM users u WHERE u.id') ? { get: () => undefined } : prepare(sql)))(db.prepare.bind(db)));
  assert.equal(await may(ANN, 'pin_message'), false);
  assert.equal(await ask('isDenied', ANN, 'delete_own_messages'), true);
  assert.deepEqual(await ask('getUserPermissions', ANN), []);
});

test('nothing else reads the permission tables to decide for itself', () => {
  // These store, convert, copy or list permissions. If a new file has to be
  // added here, it should not be answering "may this person": ask access.js.
  const known = ['access.js', 'accessConversion.js', 'accessLists.js', 'administrators.js', 'channelMembership.js', 'database.js', 'db/postgres/001-schema.sql', 'db/postgres/001-seed.json',
    'db/postgres/schema.js', 'everyone.js', 'permissionThresholds.js', 'roleDefaults.js', 'roleOrder.js', 'routes/backup.js', 'serverTemplate.js',
    'socketHandlers/admin.js', 'socketHandlers/channelAccess.js', 'socketHandlers/channelList.js', 'socketHandlers/channelPermissions.js', 'socketHandlers/ferry.js', 'socketHandlers/permExceptions.js', 'socketHandlers/roleViews.js', 'socketHandlers/roles.js'];
  const root = path.join(__dirname, '..', 'src');
  const found = fs.readdirSync(root, { recursive: true }).map(f => f.replaceAll('\\', '/'))
    .filter(f => /\.(js|sql|json)$/.test(f) && /\b(role_permissions|user_role_perms|everyone_permissions|channel_access)\b/.test(fs.readFileSync(path.join(root, f), 'utf8')));
  assert.deepEqual(found.filter(f => !known.includes(f)), []);
  assert.doesNotMatch(fs.readFileSync(path.join(root, '..', 'server.js'), 'utf8'), /role_permissions|user_role_perms|channel_access/);
});
