'use strict';

/**
 * Central feature gate for the external MCP server.
 * Enabled by default so the MCP server UI and runtime are included in standard builds
 * (the HTTP server itself remains stopped until the user turns it on in app settings).
 *
 * Can be force-disabled in tests or custom environments via `HOMEY_ENABLE_MCP_SERVER=false`.
 *
 * @constant {boolean}
 */
const MCP_SERVER_FEATURE_ENABLED = true;

/**
 * Default TCP port bound by the local MCP HTTP server.
 *
 * @constant {number}
 */
const DEFAULT_MCP_PORT = 3333;

/**
 * Minimum allowed TCP port for the MCP HTTP server.
 *
 * @constant {number}
 */
const MIN_MCP_PORT = 1024;

/**
 * Maximum allowed TCP port for the MCP HTTP server.
 *
 * @constant {number}
 */
const MAX_MCP_PORT = 65535;

/**
 * Supported MCP access permission profiles.
 *
 * @constant {Readonly<{ FULL: string, CONTROL_ONLY: string, READ_ONLY: string }>}
 */
const ACCESS_MODES = Object.freeze({
  FULL: 'full',
  CONTROL_ONLY: 'control_only',
  READ_ONLY: 'read_only'
});

/**
 * Default MCP access permission profile.
 *
 * @constant {string}
 */
const DEFAULT_ACCESS_MODE = ACCESS_MODES.FULL;

/**
 * Homey persistent settings keys reserved for the external MCP server.
 *
 * @constant {Readonly<{
 *   ENABLED: string,
 *   PORT: string,
 *   TOKEN: string,
 *   ACCESS_MODE: string,
 *   OAUTH_TOKENS: string,
 *   OAUTH_CLIENTS: string
 * }>}
 */
const SETTINGS_KEYS = Object.freeze({
  ENABLED: 'mcp_server_enabled',
  PORT: 'mcp_server_port',
  TOKEN: 'mcp_server_token',
  ACCESS_MODE: 'mcp_server_access_mode',
  HOME_NAME: 'mcp_server_home_name',
  IS_PRIMARY_HOME: 'mcp_server_is_primary_home',
  OAUTH_TOKENS: 'mcp_oauth_tokens',
  OAUTH_CLIENTS: 'mcp_oauth_clients'
});

/**
 * Determines whether the external MCP server feature is enabled at runtime.
 *
 * @public
 * @returns {boolean} `true` when enabled by default or via `HOMEY_ENABLE_MCP_SERVER=true`,
 *   unless explicitly disabled with `HOMEY_ENABLE_MCP_SERVER=false`.
 * @example
 * if (isMcpFeatureEnabled()) {
 *   await this._initializeMcpServer();
 * }
 */
function isMcpFeatureEnabled() {
  if (process.env.HOMEY_ENABLE_MCP_SERVER === 'false') {
    return false;
  }
  return MCP_SERVER_FEATURE_ENABLED === true || process.env.HOMEY_ENABLE_MCP_SERVER === 'true';
}

/**
 * Normalizes and validates an MCP access mode value.
 *
 * @public
 * @param {string} [mode] - Candidate access mode (`'full'`, `'control_only'`, or `'read_only'`).
 * @returns {string} Valid normalized access mode, defaulting to `'full'`.
 * @example
 * const mode = normalizeAccessMode('read_only'); // 'read_only'
 * const fallback = normalizeAccessMode('invalid'); // 'full'
 */
function normalizeAccessMode(mode) {
  if (typeof mode === 'string') {
    const trimmed = mode.trim().toLowerCase();
    if (trimmed === ACCESS_MODES.FULL || trimmed === ACCESS_MODES.CONTROL_ONLY || trimmed === ACCESS_MODES.READ_ONLY) {
      return trimmed;
    }
  }
  return DEFAULT_ACCESS_MODE;
}

/**
 * Normalizes and validates an MCP server TCP port number.
 *
 * @public
 * @param {number|string} [port] - Candidate port number (must be within 1024-65535).
 * @returns {number} Valid port integer, defaulting to `3333`.
 * @example
 * const port = normalizePort('3333'); // 3333
 * const fallback = normalizePort(80); // 3333
 */
function normalizePort(port) {
  const parsed = typeof port === 'number' ? port : parseInt(String(port || ''), 10);
  if (Number.isInteger(parsed) && parsed >= MIN_MCP_PORT && parsed <= MAX_MCP_PORT) {
    return parsed;
  }
  return DEFAULT_MCP_PORT;
}

/**
 * Normalizes a custom Homey/home display label configured for multi-Homey MCP setups.
 * Strips control characters, collapses whitespace, and caps length at 60 characters.
 *
 * @public
 * @param {string} [name] - Candidate home/instance display label.
 * @returns {string} Sanitized home label, or empty string if unset or blank.
 * @example
 * const label = normalizeHomeName('  Casa al Mare  '); // 'Casa al Mare'
 */
function normalizeHomeName(name) {
  if (typeof name !== 'string') {
    return '';
  }
  return name.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

/**
 * Converts a home or hub label into a safe lowercase slug suitable for MCP `serverInfo.name`
 * and JSON client configuration keys (`mcp_config.json`).
 *
 * @public
 * @param {string} [homeName] - Human-readable home name (e.g. `'Casa al Mare'`).
 * @param {string} [fallback='homey-pro'] - Fallback slug when `homeName` is blank or generic.
 * @returns {string} Safe kebab-case identifier (e.g. `'homey-casa-al-mare'`).
 * @example
 * const slug = buildServerSlug('Casa al Mare'); // 'homey-casa-al-mare'
 * const def = buildServerSlug(''); // 'homey-pro'
 */
function buildServerSlug(homeName, fallback = 'homey-pro') {
  const clean = normalizeHomeName(homeName);
  if (!clean) {
    return fallback;
  }
  const ascii = clean
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!ascii || ascii === 'homey' || ascii === 'homey-pro') {
    return fallback;
  }

  const prefixed = ascii.startsWith('homey-') ? ascii : `homey-${ascii}`;
  return prefixed.slice(0, 40).replace(/-+$/, '') || fallback;
}

module.exports = {
  MCP_SERVER_FEATURE_ENABLED,
  DEFAULT_MCP_PORT,
  MIN_MCP_PORT,
  MAX_MCP_PORT,
  ACCESS_MODES,
  DEFAULT_ACCESS_MODE,
  SETTINGS_KEYS,
  isMcpFeatureEnabled,
  normalizeAccessMode,
  normalizePort,
  normalizeHomeName,
  buildServerSlug
};
