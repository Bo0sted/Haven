// Every permission in the order the role menu shows them, and the starting
// points for a new role. Names and explanations are in the locale files.
// Mirrors VALID_ROLE_PERMS in socketHandlers/helpers.js.
export const PERM_GROUPS = [
  { key: 'server', perms: ['administrator', 'manage_server', 'manage_roles', 'promote_user', 'view_audit_log', 'manage_bots', 'use_ferry'] },
  { key: 'people', perms: ['invite_users', 'kick_user', 'mute_user', 'ban_user', 'ban_ip', 'view_all_members', 'view_channel_members', 'manage_display_names', 'manage_badges'] },
  { key: 'channels', perms: ['create_channel', 'create_temp_channel', 'view_all_channels', 'manage_channel_settings', 'rename_channel', 'rename_sub_channel', 'set_channel_topic', 'manage_sub_channels', 'delete_channel', 'manage_webhooks', 'read_only_override'] },
  { key: 'text', perms: ['view_history', 'edit_own_messages', 'delete_own_messages', 'upload_files', 'send_self_destruct', 'mention_everyone', 'highlight_messages', 'skip_slow_mode', 'skip_link_filter', 'delete_message', 'delete_lower_messages', 'move_messages', 'pin_message', 'archive_messages'] },
  { key: 'voice', perms: ['use_voice', 'use_tts', 'manage_music_queue'] },
  { key: 'content', perms: ['manage_emojis', 'manage_stickers', 'manage_soundboard', 'manage_tags'] },
];

export const permName = (perm) => t(`permissions.${perm}`);
export const permHint = (perm) => t(`permission_hints.${perm}`);

const MEMBER = ['edit_own_messages', 'delete_own_messages', 'send_self_destruct', 'upload_files', 'use_voice', 'use_tts', 'view_history', 'view_channel_members'];

export const ROLE_TEMPLATES = [
  { key: 'member', color: '#95a5a6', perms: MEMBER },
  { key: 'moderator', color: '#3498db',
    perms: [...MEMBER, 'delete_message', 'delete_lower_messages', 'pin_message', 'archive_messages', 'kick_user', 'mute_user', 'ban_user',
      'rename_channel', 'rename_sub_channel', 'set_channel_topic', 'manage_sub_channels', 'manage_channel_settings', 'create_channel', 'create_temp_channel',
      'invite_users', 'mention_everyone', 'view_all_members', 'manage_music_queue', 'promote_user', 'read_only_override', 'view_audit_log'] },
  { key: 'helper', color: '#2ecc71',
    perms: [...MEMBER, 'delete_lower_messages', 'pin_message', 'mute_user', 'set_channel_topic', 'create_temp_channel', 'invite_users', 'manage_music_queue'] },
  { key: 'trusted', color: '#f1c40f', perms: [...MEMBER, 'create_temp_channel', 'invite_users', 'manage_music_queue'] },
  { key: 'event_host', color: '#9b59b6',
    perms: [...MEMBER, 'create_temp_channel', 'set_channel_topic', 'mention_everyone', 'manage_music_queue', 'manage_soundboard'] },
  { key: 'media_poster', color: '#e67e22', perms: MEMBER, maxUploadMb: 100 },
];
