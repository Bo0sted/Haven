'use strict';

// ── Role gate ───────────────────────────────────────────
// A channel's role_gate is JSON {mode:'any'|'all', roles:[ids]}. Empty or
// malformed means no gate. Roles held server-wide count, and so does a
// channel-scoped grant of the same role inside this very channel.
// Who passes it is decided in src/access.js.
function parseRoleGate(raw) {
  if (!raw) return null;
  try {
    const g = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const roles = Array.isArray(g && g.roles)
      ? [...new Set(g.roles.map(n => parseInt(n, 10)).filter(n => Number.isInteger(n) && n > 0))]
      : [];
    if (!roles.length) return null;
    return { mode: g.mode === 'all' ? 'all' : 'any', roles };
  } catch { return null; } // malformed JSON is documented above as "no gate"
}

module.exports = { parseRoleGate };
