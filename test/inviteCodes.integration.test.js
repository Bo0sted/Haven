'use strict';

// Channel codes stopped being a way in. Old ones became invite links, and
// only invite links bring anyone into a channel.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');
const { createHarness, wait } = require('./socketServerHarness');
const { setPrivate } = require('../src/accessLists');
const { keepOut } = require('../src/channelMembership');

const h = createHarness(3795, 'invite-codes');
test.before(() => h.start());
test.after(() => h.stop());

const open = (dir, fn) => { const db = new Database(path.join(dir, 'haven.db')); db.pragma('busy_timeout = 5000'); try { return fn(db); } finally { db.close(); } };

test('old codes turn into invite links once, and only the ones that let people in', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haven-invites-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const start = () => execFileSync(process.execPath, ['-e', "require('./src/database').initDatabase()"],
    { cwd: path.join(__dirname, '..'), env: { ...process.env, HAVEN_DATA_DIR: dir }, stdio: 'pipe' });
  start();
  open(dir, (db) => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invite_codes').get().n, 0, 'a new server starts without links');
    // Back to how an older server looks.
    db.prepare("DELETE FROM server_settings WHERE key = 'channel_codes_converted'").run();
    const add = db.prepare('INSERT INTO channels (id, name, code, is_private, is_dm, parent_channel_id, code_visibility, code_mode, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    add.run(1, 'general', 'aaaa0001', 0, 0, null, 'public', 'static', null);
    add.run(2, 'staff', 'aaaa0002', 1, 0, null, 'public', 'static', null);
    add.run(3, 'hidden', 'aaaa0003', 0, 0, null, 'private', 'static', null);
    add.run(4, 'sub', 'aaaa0004', 0, 0, 1, 'public', 'static', null);
    add.run(5, 'dm', 'aaaa0005', 0, 1, null, 'public', 'static', null);
    add.run(6, 'changing', 'aaaa0006', 0, 0, null, 'public', 'dynamic', null);
    add.run(7, 'event', 'aaaa0007', 0, 0, null, 'public', 'static', '2030-01-02T03:04:05.000Z');
    const set = db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)');
    set.run('server_code', 'bbbb0001'); set.run('vanity_code', 'my-server');
  });
  start();
  const links = (db) => db.prepare('SELECT code, label, channels, enabled, max_uses, expires_at, created_by, old_code FROM invite_codes ORDER BY code').all();
  const plain = { enabled: 1, max_uses: 0, expires_at: null, created_by: null, old_code: 1 };
  open(dir, (db) => {
    assert.deepEqual(links(db), [
      { code: 'aaaa0001', label: '#general', channels: '[1]', ...plain },
      { code: 'aaaa0007', label: '#event', channels: '[7]', ...plain, expires_at: '2030-01-02 03:04:05' },
      { code: 'bbbb0001', label: 'Server code', channels: '', ...plain },
      { code: 'my-server', label: 'Custom link', channels: '', ...plain },
    ]);
    assert.deepEqual(db.prepare('SELECT id FROM channels WHERE is_private = 1 ORDER BY id').all().map((r) => r.id), [2, 3], 'a hidden code meant private');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM server_settings WHERE key IN ('server_code', 'vanity_code')").get().n, 0);
    db.prepare("DELETE FROM invite_codes WHERE code = 'aaaa0001'").run();
  });
  start();
  open(dir, (db) => assert.equal(links(db).length, 3, 'a deleted link stays deleted'));
});

test('only an invite link opens a channel, and making links is all Invite Users covers', async (t) => {
  const admin = await h.register('admin');
  const ann = await h.register('ann');
  const bob = await h.register('bob');
  const cat = await h.register('cat');
  const A = await h.connect(admin.token), N = await h.connect(ann.token), B = await h.connect(bob.token), C = await h.connect(cat.token);
  const db = new Database(path.join(h.dataDir, 'haven.db'));
  db.pragma('busy_timeout = 5000');
  t.after(() => { db.close(); for (const s of [A, N, B, C]) s.disconnect(); });
  const channel = db.prepare('INSERT INTO channels (name, code, created_by, is_private, parent_channel_id) VALUES (?, ?, ?, ?, ?)');
  const make = (name, code, priv = 0, parent = null) => Number(channel.run(name, code, admin.id, priv, parent).lastInsertRowid);
  const town = make('town', 'cafe0001'), sub = make('town-sub', 'cafe0002', 0, town), hush = make('town-hush', 'cafe0003', 1, town);
  const vault = make('vault', 'cafe0004', 1), home = make('home', 'cafe0005');
  const join = db.prepare('INSERT OR IGNORE INTO channel_members (channel_id, user_id) VALUES (?, ?)');
  for (const u of [admin, ann, bob, cat]) join.run(home, u.id);
  join.run(town, ann.id);
  for (const id of [vault, hush]) setPrivate(db, id, true);
  for (const id of [town, sub]) keepOut(db, id);
  const isIn = (user, id) => !!db.prepare('SELECT 1 FROM channel_members WHERE channel_id = ? AND user_id = ?').get(id, user.id);
  const redeem = async (sock, code) => {
    const answer = Promise.race([h.next(sock, 'error-msg', () => true, 3000), h.next(sock, 'toast', (d) => /Invite accepted/.test(d.message), 3000).then((d) => d && d.message)]);
    sock.emit('join-channel', { code });
    return answer;
  };
  const makeLink = async (sock, data) => {
    const list = h.next(sock, 'invite-codes-list', (l) => l.some((i) => i.label === data.label));
    sock.emit('create-invite-code', { maxUses: 0, expiresInHours: 0, ...data });
    return (await list).find((i) => i.label === data.label);
  };

  const wrong = await redeem(B, 'ffffffff');
  for (const code of ['cafe0001', 'cafe0002', 'cafe0003', 'cafe0004']) assert.equal(await redeem(B, code), wrong, 'a channel code answers like a wrong one');
  for (const id of [town, sub, hush, vault]) assert.ok(!isIn(bob, id));

  // Any member of a new server may make a link, to channels they can open.
  for (const id of [vault, hush, 99999]) {
    const refused = h.next(N, 'error-msg', () => true);
    N.emit('create-invite-code', { label: 'no', channels: [town, id], maxUses: 0 });
    assert.match(await refused, /channels you can open/);
  }
  const own = h.next(B, 'error-msg', () => true);
  B.emit('create-invite-code', { label: 'own', channels: [town], maxUses: 0 });
  assert.match(await own, /channels you can open/, 'nobody lets themselves in');
  const link = await makeLink(N, { label: 'anns', channels: [town], maxUses: 1 });
  const widen = h.next(N, 'error-msg', () => true);
  N.emit('update-invite-code', { id: link.id, channels: [town, vault] });
  assert.match(await widen, /channels you can open/);
  // The admin may put anything on it, which still opens no private channel.
  A.emit('update-invite-code', { id: link.id, channels: [town, vault, hush] });
  await wait(200);
  N.emit('update-invite-code', { id: link.id, label: 'anns', channels: [town, vault, hush] });
  await wait(200);
  assert.equal(db.prepare('SELECT channels FROM invite_codes WHERE id = ?').get(link.id).channels, JSON.stringify([town, vault, hush]), 'what is on it may stay');
  assert.equal(link.created_by_name, 'ann');
  const opened = h.next(B, 'channel-joined', () => true);
  assert.match(await redeem(B, link.code), /joined 2 channels/);
  assert.equal((await opened).code, 'cafe0001', 'a link to one channel opens it');
  assert.ok(isIn(bob, town) && isIn(bob, sub));
  assert.ok(!isIn(bob, vault) && !isIn(bob, hush));
  assert.match(await redeem(C, link.code), /use limit/);
  assert.match(await redeem(B, link.code), /accepted/, 'opening it again takes no further use');

  // Someone else's link stays out of reach, and so do the channel's members.
  const admins = await makeLink(A, { label: 'admins', channels: [town] });
  const mine = h.next(N, 'invite-codes-list', () => true);
  N.emit('get-invite-codes');
  assert.deepEqual((await mine).map((i) => i.label), ['anns']);
  N.emit('update-invite-code', { id: admins.id, enabled: false });
  N.emit('delete-invite-code', { id: admins.id });
  await wait(200);
  assert.equal(db.prepare('SELECT enabled FROM invite_codes WHERE id = ?').get(admins.id).enabled, 1);
  for (const [event, data] of [['add-all-members', {}], ['add-channel-members', { userIds: [cat.id] }], ['update-channel-members', { add: [], remove: [bob.id] }]]) {
    assert.ok((await h.ask(N, event, { code: 'cafe0001', ...data })).error, `${event} is refused`);
  }
  assert.ok(isIn(bob, town) && !isIn(cat, town));

  // A link switched off opens nothing, not even for someone who used it.
  A.emit('update-invite-code', { id: link.id, enabled: false });
  await wait(200);
  assert.match(await redeem(B, link.code), /disabled/);

  // A guest keeps to the channels opened to guests.
  db.prepare('UPDATE users SET is_guest = 1 WHERE id = ?').run(cat.id);
  const G = await h.connect(cat.token);
  assert.match(await redeem(G, admins.code), /Guests/);
  G.disconnect();
  assert.ok(!isIn(cat, town));

  // An old code brings members into its channel, but never replaces the registration token.
  const set = db.prepare('INSERT OR REPLACE INTO server_settings (key, value) VALUES (?, ?)');
  set.run('registration_token_enabled', 'true'); set.run('registration_token', 'let-me-in-please'); set.run('invites_bypass_registration_token', 'true');
  const signUp = async (username, inviteCode) => (await fetch(`http://localhost:${h.port ?? 3795}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'testpass123', eulaVersion: '2.0', ageVerified: true, inviteCode }),
  })).status;
  db.prepare('INSERT INTO invite_codes (code, channels, old_code) VALUES (?, ?, 1)').run('cafe0001', `[${town}]`);
  assert.equal(await signUp('eve', 'cafe0001'), 403);
  assert.equal(await signUp('dan', admins.code), 200);
});
