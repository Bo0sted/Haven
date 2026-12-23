// Roles: the Roles page in the admin settings. The role menu itself is
// app-role-menu.js.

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
// select the saved value. 'default' = the usual permissions for a creator,
// 'none' = nothing extra, or the role whose permissions they get in it.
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

};
