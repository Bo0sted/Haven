// Roles: the Roles page in the admin settings and the window for giving roles
// in one channel. The role menu itself is app-role-menu.js.

export default {

// ── Role Management ───────────────────────────────────
// ═══════════════════════════════════════════════════════

// Every role-editor emit that expects an ack goes through this wrapper. A
// server that predates an event never sends the ack, so the plain callback
// form waits forever and the UI does nothing: no toast, no error, nothing.
// That is exactly what happens on partially-updated self-hosts (new public/
// files served by an old server.js asked for an event it doesn't know yet).
// Surface it as an actionable error instead.
_roleEmit(event, payload, cb) {
  this.socket.timeout(10000).emit(event, payload, (err, res) => {
    if (err) { this._showToast(t('toasts.role_server_no_response'), 'error'); return; }
    if (typeof cb === 'function') cb(res);
  });
},

// The same as a promise, for a caller that waits for the answer either way.
_roleAsk(event, payload = {}) {
  return new Promise((done) => {
    this.socket.timeout(10000).emit(event, payload, (err, res) => done(err ? { error: t('toasts.role_server_no_response') } : res || {}));
  });
},

_initRoleManagement() {
  this._allRoles = [];
  document.getElementById('post-role-menu-btn')?.addEventListener('click', () => this._openRoleMenuBuilder());

  // Listen for role updates
  this.socket.on('roles-updated', () => this._loadRoles());

  // Reset roles to default
  document.getElementById('reset-roles-btn')?.addEventListener('click', async () => {
    if (!await this._confirm(t('settings.admin.roles_reset_confirm'))) return;
    this._roleEmit('reset-roles-to-default', {}, (res) => {
      if (res.error) { this._showToast(res.error, 'error'); return; }
      this._showToast(t('settings.admin.roles_reset_success'), 'success');
      this._loadRoles();
    });
  });

  // Donors "thank you" modal
  this._initDonorsModal();
},

_loadRoles(cb) {
  this._roleEmit('get-roles', {}, (res) => {
    if (res.error) return;
    this._allRoles = res.roles || [];
    this._renderRolesPreview();
    if (typeof cb === 'function') cb();
  });
},

_renderRolesPreview() {
  const reset = document.getElementById('reset-roles-btn');
  if (reset) reset.style.display = this.user?.isOwner ? '' : 'none';
  const container = document.getElementById('roles-list-preview');
  if (!container) return;
  if (this._allRoles.length === 0) {
    container.innerHTML = `<p class="muted-text">${t('settings.admin.roles_no_custom')}</p>`;
    return;
  }
  container.innerHTML = this._allRoles.map(r =>
    `<div class="role-preview-item">
      <span class="role-color-dot" style="background:${this._roleFill(r, '#aaa')}"></span>
      <span>${this._escapeHtml(r.name)}${r.auto_assign ? ` <span title="${t('settings.admin.role_form.auto_assign')}" style="font-size:0.625rem;opacity:0.6">⚡</span>` : ''}</span>
    </div>`
  ).join('');
  // Keep the "channel creator role" picker in sync with the role list (#5461)
  this._renderChannelCreatorRoleSelect();
},

// (#5461) Build the "Channel creator role" dropdown from the current roles and
// select the saved value. 'default' = highest channel-scoped role (pre-5461
// behavior), 'none' = no auto-grant, or a specific role id.
_renderChannelCreatorRoleSelect() {
  const sel = document.getElementById('channel-creator-role-select');
  if (!sel) return;
  const roles = this._allRoles || [];
  const saved = (this.serverSettings && typeof this.serverSettings.channel_creator_role === 'string')
    ? this.serverSettings.channel_creator_role.trim() : '';
  const value = (saved === '') ? 'default' : saved;

  sel.innerHTML =
    `<option value="default">${this._escapeHtml(t('settings.admin.channel_creator_role_default'))}</option>` +
    `<option value="none">${this._escapeHtml(t('settings.admin.channel_creator_role_none'))}</option>` +
    roles.map(r => `<option value="${r.id}">${this._escapeHtml(r.name)}</option>`).join('');

  // Fall back to Default if the saved role was since deleted.
  const has = Array.from(sel.options).some(o => o.value === String(value));
  sel.value = has ? String(value) : 'default';

  if (!this._ccrWired) {
    this._ccrWired = true;
    sel.addEventListener('change', () => {
      const v = sel.value; // 'default' | 'none' | '<roleId>'
      this.serverSettings = this.serverSettings || {};
      this.serverSettings.channel_creator_role = (v === 'default') ? '' : v;
      this.socket.emit('update-server-setting', { key: 'channel_creator_role', value: v });
    });
  }
},

// ═══════════════════════════════════════════════════════
// ── Channel Roles Modal ───────────────────────────────
// ═══════════════════════════════════════════════════════

_openChannelRolesModal(channelCode) {
  this._channelRolesCode = channelCode;
  this._channelRolesSelectedUser = null;
  this._channelRolesMembers = [];
  this._channelRolesChannelId = null;

  const modal = document.getElementById('channel-roles-modal');
  const ch = this.channels.find(c => c.code === channelCode);
  document.getElementById('channel-roles-channel-name').textContent = ch ? `# ${ch.name}` : '';
  document.getElementById('channel-roles-member-list').innerHTML = `<p class="channel-roles-no-members">${t('modals.common.loading')}</p>`;
  document.getElementById('channel-roles-actions').style.display = 'none';
  document.getElementById('channel-roles-edit-btn').style.display = this._hasGlobalPerm('manage_roles') ? '' : 'none';
  modal.style.display = 'flex';

  // Fetch members + roles and all available roles in parallel
  this._loadRoles(() => {
    this._roleEmit('get-channel-member-roles', { code: channelCode }, (res) => {
      if (res.error) {
        document.getElementById('channel-roles-member-list').innerHTML =
          `<p class="channel-roles-no-members">${this._escapeHtml(res.error)}</p>`;
        return;
      }
      this._channelRolesMembers = res.members || [];
      this._channelRolesChannelId = res.channelId;
      this._renderChannelRolesMembers();
      // Populate role dropdown
      document.getElementById('channel-roles-role-select').innerHTML = `<option value="">${t('settings.admin.roles_select_dropdown')}</option>` +
        this._allRoles.filter(r => this._canChangeRole(r, false)).map(r => `<option value="${r.id}">● ${this._escapeHtml(r.name)}</option>`).join('');
    });
  });
},

_renderChannelRolesMembers() {
  const list = document.getElementById('channel-roles-member-list');
  if (!this._channelRolesMembers.length) {
    list.innerHTML = `<p class="channel-roles-no-members">${t('settings.admin.roles_no_members')}</p>`;
    return;
  }

  // Sort alphabetically by display name
  const sorted = [...this._channelRolesMembers].sort((a, b) =>
    a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' })
  );

  list.innerHTML = sorted.map(m => {
    const sel = this._channelRolesSelectedUser === m.id ? ' selected' : '';
    const shapeClass = m.avatarShape === 'square' ? ' square' : '';
    // No avatar: the initial letter, as in the role assignment list, so no
    // login name is sent to an outside avatar service.
    const avatarHtml = m.avatar
      ? `<img class="channel-roles-member-avatar${shapeClass}" src="${this._escapeHtml(m.avatar)}" alt="">`
      : `<span class="channel-roles-member-avatar${shapeClass}" style="display:flex;align-items:center;justify-content:center;color:#fff;font-size:0.75rem;font-weight:600;background-color:${this._getUserColor(m.loginName || '')}">${this._escapeHtml((m.displayName || m.loginName || '?').charAt(0).toUpperCase())}</span>`;
    const badges = m.isAdmin
      ? `<span class="channel-roles-badge badge-admin"><span class="badge-dot" style="background:#e74c3c"></span>${t('settings.admin.badge_owner')}</span>`
      : (m.roles || []).map(r =>
          `<span class="channel-roles-badge"><span class="badge-dot" style="background:${this._roleFill(r, '#aaa')}"></span>${this._escapeHtml(r.name)}<span class="badge-scope">${r.scope === 'channel' ? `📌 ${t('settings.admin.roles_scope_channel')}` : `🌐 ${t('settings.admin.roles_scope_server')}`}</span><span class="revoke-btn" data-uid="${m.id}" data-rid="${r.roleId}" data-scope="${r.scope}" title="${t('settings.admin.roles_revoke')}">✕</span></span>`
        ).join('') || `<span class="channel-roles-no-role">${t('settings.admin.roles_no_roles')}</span>`;

    return `<div class="channel-roles-member${sel}" data-uid="${m.id}">
      ${avatarHtml}
      <div class="channel-roles-member-info">
        <span class="channel-roles-member-name">${this._escapeHtml(m.displayName)}</span>
        <span class="channel-roles-member-login">@${this._escapeHtml(m.loginName)}</span>
        <div class="channel-roles-member-badges">${badges}</div>
      </div>
    </div>`;
  }).join('');

  // Member click → select
  list.querySelectorAll('.channel-roles-member').forEach(el => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('.revoke-btn')) return; // handled below
      const uid = parseInt(el.dataset.uid);
      this._channelRolesSelectedUser = uid;
      this._renderChannelRolesMembers();
      this._showChannelRolesActions(uid);
    });
  });

  // Revoke button clicks
  list.querySelectorAll('.revoke-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const uid = parseInt(btn.dataset.uid);
      const rid = parseInt(btn.dataset.rid);
      const scope = btn.dataset.scope;
      const channelId = scope === 'channel' ? this._channelRolesChannelId : null;
      this._roleEmit('revoke-role', { userId: uid, roleId: rid, channelId });
      this._showToast(t('settings.admin.roles_revoked'), 'success');
      // Refresh after a short delay
      setTimeout(() => this._refreshChannelRoles(), 400);
    });
  });
},

_showChannelRolesActions(userId) {
  const panel = document.getElementById('channel-roles-actions');
  const member = this._channelRolesMembers.find(m => m.id === userId);
  if (!member) { panel.style.display = 'none'; return; }
  panel.style.display = '';
  document.getElementById('channel-roles-selected-name').textContent = member.displayName;

  const currentDiv = document.getElementById('channel-roles-current-roles');

  // The Owner needs no channel roles
  if (member.isAdmin && member.id === this.user.id) {
    currentDiv.innerHTML = `<span class="channel-roles-badge" style="background:rgba(231,76,60,0.2);color:#e74c3c"><span class="badge-dot" style="background:#e74c3c"></span>${t('settings.admin.badge_owner')}</span>`;
    const assignArea = panel.querySelector('.channel-roles-assign-area');
    if (assignArea) assignArea.style.display = 'none';
    return;
  }
  // Show assign area for non-self-admin targets
  const assignArea = panel.querySelector('.channel-roles-assign-area');
  if (assignArea) assignArea.style.display = '';

  if (member.isAdmin) {
    currentDiv.innerHTML = `<span class="channel-roles-badge badge-admin"><span class="badge-dot" style="background:#e74c3c"></span>${t('settings.admin.badge_owner')}</span>`;
  } else if (member.roles.length) {
    currentDiv.innerHTML = member.roles.map(r =>
      `<span class="channel-roles-badge"><span class="badge-dot" style="background:${this._roleFill(r, '#aaa')}"></span>${this._escapeHtml(r.name)} <span class="badge-scope">${r.scope === 'channel' ? `📌 ${t('settings.admin.roles_scope_channel')}` : `🌐 ${t('settings.admin.roles_scope_server')}`}</span></span>`
    ).join('');
  } else {
    currentDiv.innerHTML = `<span style="font-size:0.78rem;color:var(--text-muted)">${t('settings.admin.roles_no_assigned')}</span>`;
  }
},

_assignChannelRole() {
  const userId = this._channelRolesSelectedUser;
  if (!userId) return this._showToast(t('settings.admin.roles_select_member'), 'error');

  const roleId = parseInt(document.getElementById('channel-roles-role-select').value);
  if (!roleId) return this._showToast(t('settings.admin.roles_select_role'), 'error');

  const scopeVal = document.getElementById('channel-roles-scope-select').value;
  const channelId = scopeVal === 'channel' ? this._channelRolesChannelId : null;

  this._roleEmit('assign-role', { userId, roleId, channelId }, (res) => {
    if (res.error) return this._showToast(res.error, 'error');
    this._showToast(t('settings.admin.roles_assigned'), 'success');
    // Reset selection
    document.getElementById('channel-roles-role-select').value = '';
    // Refresh member list
    setTimeout(() => this._refreshChannelRoles(), 400);
  });
},

_refreshChannelRoles() {
  if (!this._channelRolesCode) return;
  this._roleEmit('get-channel-member-roles', { code: this._channelRolesCode }, (res) => {
    if (res.error) return;
    this._channelRolesMembers = res.members || [];
    this._renderChannelRolesMembers();
    // Re-select user if still valid
    if (this._channelRolesSelectedUser) {
      this._showChannelRolesActions(this._channelRolesSelectedUser);
    }
  });
},


};
