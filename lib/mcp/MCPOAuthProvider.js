'use strict';

const crypto = require('crypto');
const { SETTINGS_KEYS } = require('./MCPFeatureConfig');

const AUTH_CODE_TTL_MS = 120 * 1000; // 120 seconds
const CSRF_NONCE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const ACCESS_TOKEN_TTL_SEC = 24 * 60 * 60; // 24 hours
const REFRESH_TOKEN_TTL_SEC = 90 * 24 * 60 * 60; // 90 days
const MAX_REGISTERED_CLIENTS = 50;
const MAX_OAUTH_TOKENS = 30;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

/**
 * MCPOAuthProvider
 *
 * Self-contained, zero-dependency OAuth 2.1 + PKCE (`S256`) + Dynamic Client Registration
 * (RFC 7591 / RFC 8414 / RFC 9728) provider for remote MCP connectors (such as Claude.ai,
 * ChatGPT, and future Google Gemini apps) connecting through an HTTPS tunnel.
 */
class MCPOAuthProvider {

  /**
   * Creates a new MCPOAuthProvider instance.
   *
   * @public
   * @param {import('homey')} homey - The Homey app instance.
   * @param {object} [options={}] - Integration callbacks from the HTTP server.
   * @param {function(): ?string} [options.getMasterToken] - Callback returning the current MCP secret token.
   * @param {function(string): boolean} [options.isIpRateLimited] - Rate-limit check callback by IP.
   * @param {function(string): void} [options.recordAuthFailure] - Records a failed auth attempt by IP.
   * @param {function(string): void} [options.resetAuthFailure] - Clears failed auth history for an IP.
   * @example
   * const oauth = new MCPOAuthProvider(homey, { getMasterToken: () => token });
   */
  constructor(homey, options = {}) {
    this.homey = homey;
    this._getMasterToken = options.getMasterToken || (() => this.homey?.settings?.get(SETTINGS_KEYS.TOKEN) || null);
    this._isIpRateLimited = options.isIpRateLimited || (() => false);
    this._recordAuthFailure = options.recordAuthFailure || (() => {});
    this._resetAuthFailure = options.resetAuthFailure || (() => {});

    /** @type {Map<string, object>} Short-lived authorization codes */
    this._authCodes = new Map();

    /** @type {Map<string, number>} Short-lived CSRF form nonces -> expiry timestamp */
    this._csrfNonces = new Map();

    this._cleanupInterval = setInterval(() => this._pruneExpiredMemoryState(), CLEANUP_INTERVAL_MS);
    if (typeof this._cleanupInterval.unref === 'function') {
      this._cleanupInterval.unref();
    }
  }

  /**
   * Resolves the external base issuer URL from proxy headers or the HTTP Host header.
   *
   * @public
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @returns {string} Base issuer URL (without trailing slash).
   * @example
   * const issuer = oauthProvider.resolveIssuer(req); // 'https://homey.example.com'
   */
  resolveIssuer(req) {
    const rawProto = req?.headers?.['x-forwarded-proto'];
    const proto = typeof rawProto === 'string' && rawProto.trim()
      ? rawProto.split(',')[0].trim().toLowerCase()
      : 'http';

    const rawHost = req?.headers?.['x-forwarded-host'] || req?.headers?.host || 'localhost';
    const host = String(rawHost).split(',')[0].trim();

    return `${proto}://${host}`;
  }

  /**
   * Attempts to handle OAuth 2.1 discovery, registration, authorization, or token HTTP routes.
   *
   * @public
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {URL} parsedUrl - Parsed request URL.
   * @param {function(): Promise<string>} readBodyFn - Async helper returning the raw request body string.
   * @param {string} clientIp - Normalized caller IP address for rate-limiting.
   * @returns {Promise<boolean>} `true` if the route belonged to OAuth and was handled; `false` otherwise.
   * @example
   * const handled = await oauth.handleRequest(req, res, parsedUrl, readBodyFn, ip);
   */
  async handleRequest(req, res, parsedUrl, readBodyFn, clientIp) {
    const pathname = parsedUrl.pathname;
    const method = req.method;

    if (method === 'GET' && (pathname === '/.well-known/oauth-protected-resource' || pathname === '/.well-known/oauth-protected-resource/mcp')) {
      const issuer = this.resolveIssuer(req);
      this._sendJson(res, 200, {
        resource: `${issuer}/mcp`,
        authorization_servers: [issuer],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp:tools']
      });
      return true;
    }

    if (method === 'GET' && pathname === '/.well-known/oauth-authorization-server') {
      const issuer = this.resolveIssuer(req);
      this._sendJson(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['mcp:tools']
      });
      return true;
    }

    if (method === 'POST' && pathname === '/oauth/register') {
      await this._handleRegister(res, readBodyFn);
      return true;
    }

    if (method === 'GET' && pathname === '/oauth/authorize') {
      this._handleAuthorizeGet(res, parsedUrl.searchParams);
      return true;
    }

    if (method === 'POST' && pathname === '/oauth/authorize') {
      await this._handleAuthorizePost(res, readBodyFn, clientIp);
      return true;
    }

    if (method === 'POST' && pathname === '/oauth/token') {
      await this._handleTokenPost(req, res, readBodyFn);
      return true;
    }

    return false;
  }

  /**
   * Validates an OAuth Bearer access token against active persisted grants in constant time.
   *
   * @public
   * @param {string} token - Candidate Bearer access token.
   * @returns {boolean} `true` if the token is active and not expired.
   * @example
   * const ok = oauthProvider.validateAccessToken(bearerToken);
   */
  validateAccessToken(token) {
    if (!token || typeof token !== 'string') {
      return false;
    }
    const tokens = this._loadStoredTokens();
    const now = Date.now();
    let matched = false;
    let needsPrune = false;

    const activeTokens = [];
    for (const entry of tokens) {
      if (!entry || !entry.accessTokenExpiresAt || entry.refreshTokenExpiresAt <= now) {
        needsPrune = true;
        continue;
      }
      activeTokens.push(entry);
      if (entry.accessTokenExpiresAt > now && this._constantTimeEqual(token, entry.accessToken)) {
        matched = true;
      }
    }

    if (needsPrune) {
      this._saveStoredTokens(activeTokens);
    }

    return matched;
  }

  /**
   * Revokes all active OAuth tokens, authorization codes, and CSRF nonces immediately.
   * Called automatically whenever the user regenerates the master MCP secret token.
   *
   * @public
   * @returns {void}
   * @example
   * oauthProvider.revokeAllTokens();
   */
  revokeAllTokens() {
    this._authCodes.clear();
    this._csrfNonces.clear();
    this._saveStoredTokens([]);
    this._log('All OAuth tokens and authorization codes revoked');
  }

  /**
   * Releases timers and in-memory state held by the OAuth provider.
   *
   * @public
   * @returns {void}
   * @example
   * oauthProvider.cleanup();
   */
  cleanup() {
    if (this._cleanupInterval) {
      clearInterval(this._cleanupInterval);
      this._cleanupInterval = null;
    }
    this._authCodes.clear();
    this._csrfNonces.clear();
  }

  // ── Private OAuth Endpoint Handlers ─────────────────────────────────────────

  /**
   * Handles RFC 7591 Dynamic Client Registration (`POST /oauth/register`).
   *
   * @private
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {function(): Promise<string>} readBodyFn - Raw body reader.
   * @returns {Promise<void>}
   */
  async _handleRegister(res, readBodyFn) {
    let payload;
    try {
      const raw = await readBodyFn();
      payload = raw ? JSON.parse(raw) : {};
    } catch (err) {
      this._sendJson(res, 400, { error: 'invalid_client_metadata', error_description: 'Invalid JSON payload' });
      return;
    }

    const redirectUris = Array.isArray(payload.redirect_uris) ? payload.redirect_uris : [];
    if (redirectUris.length === 0 || !redirectUris.every(uri => this._isValidRedirectUri(uri))) {
      this._sendJson(res, 400, {
        error: 'invalid_redirect_uri',
        error_description: 'redirect_uris must be a non-empty array of valid https:// or localhost http:// URLs'
      });
      return;
    }

    const clientId = `mcp_client_${crypto.randomBytes(16).toString('hex')}`;
    const clientName = typeof payload.client_name === 'string' && payload.client_name.trim()
      ? payload.client_name.trim().slice(0, 120)
      : 'MCP Client';

    const clients = this._loadStoredClients();
    clients.push({
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      created_at: Date.now()
    });
    while (clients.length > MAX_REGISTERED_CLIENTS) {
      clients.shift();
    }
    this._saveStoredClients(clients);

    this._log(`Registered dynamic OAuth client: ${clientName} (id=***${clientId.slice(-6)})`);

    this._sendJson(res, 201, {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    });
  }

  /**
   * Serves the localized HTML OAuth 2.1 consent page (`GET /oauth/authorize`).
   *
   * @private
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {URLSearchParams} params - Query parameters.
   * @returns {void}
   */
  _handleAuthorizeGet(res, params) {
    const validation = this._validateAuthorizeParams(params);
    if (!validation.valid) {
      this._sendHtml(res, 400, this._renderErrorPage(validation.error));
      return;
    }

    const csrfNonce = this._issueCsrfNonce();
    const html = this._renderConsentPage({
      ...validation.data,
      csrfNonce,
      errorMessage: null
    });
    this._sendHtml(res, 200, html);
  }

  /**
   * Processes the submitted OAuth 2.1 consent form (`POST /oauth/authorize`).
   *
   * @private
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {function(): Promise<string>} readBodyFn - Raw body reader.
   * @param {string} clientIp - Caller IP address for rate-limiting.
   * @returns {Promise<void>}
   */
  async _handleAuthorizePost(res, readBodyFn, clientIp) {
    let form;
    try {
      const raw = await readBodyFn();
      form = new URLSearchParams(raw);
    } catch (err) {
      this._sendHtml(res, 400, this._renderErrorPage(this._t('mcp_oauth.error_invalid_request', 'Invalid authorization request.')));
      return;
    }

    const validation = this._validateAuthorizeParams(form);
    if (!validation.valid) {
      this._sendHtml(res, 400, this._renderErrorPage(validation.error));
      return;
    }

    if (this._isIpRateLimited(clientIp)) {
      const newNonce = this._issueCsrfNonce();
      this._sendHtml(res, 429, this._renderConsentPage({
        ...validation.data,
        csrfNonce: newNonce,
        errorMessage: this._t('mcp_oauth.error_rate_limited', 'Too many failed attempts. Please try again later.')
      }));
      return;
    }

    const csrfNonce = form.get('csrf_nonce') || '';
    if (!this._consumeCsrfNonce(csrfNonce)) {
      const newNonce = this._issueCsrfNonce();
      this._sendHtml(res, 400, this._renderConsentPage({
        ...validation.data,
        csrfNonce: newNonce,
        errorMessage: this._t('mcp_oauth.error_invalid_request', 'Session expired. Please try again.')
      }));
      return;
    }

    const submittedToken = String(form.get('secret_token') || '').trim();
    const masterToken = this._getMasterToken();

    if (!masterToken || !this._constantTimeEqual(submittedToken, masterToken)) {
      this._recordAuthFailure(clientIp);
      this._log(`Failed OAuth consent attempt from IP (token mismatch)`);
      const newNonce = this._issueCsrfNonce();
      this._sendHtml(res, 401, this._renderConsentPage({
        ...validation.data,
        csrfNonce: newNonce,
        errorMessage: this._t('mcp_oauth.error_invalid_token', 'Invalid MCP secret token.')
      }));
      return;
    }

    this._resetAuthFailure(clientIp);

    const code = crypto.randomBytes(32).toString('base64url');
    this._authCodes.set(code, {
      clientId: validation.data.clientId,
      redirectUri: validation.data.redirectUri,
      codeChallenge: validation.data.codeChallenge,
      scope: validation.data.scope,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS
    });

    const redirectTarget = new URL(validation.data.redirectUri);
    redirectTarget.searchParams.set('code', code);
    if (validation.data.state) {
      redirectTarget.searchParams.set('state', validation.data.state);
    }

    this._log(`Issued OAuth authorization code for client ***${validation.data.clientId.slice(-6)}`);

    res.writeHead(302, {
      Location: redirectTarget.toString(),
      'Cache-Control': 'no-store'
    });
    res.end();
  }

  /**
   * Handles OAuth 2.1 token exchange and refresh grants (`POST /oauth/token`).
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {function(): Promise<string>} readBodyFn - Raw body reader.
   * @returns {Promise<void>}
   */
  async _handleTokenPost(req, res, readBodyFn) {
    let params;
    try {
      const raw = await readBodyFn();
      const contentType = String(req.headers['content-type'] || '').toLowerCase();
      if (contentType.includes('application/json')) {
        const json = raw ? JSON.parse(raw) : {};
        params = new URLSearchParams();
        for (const [k, v] of Object.entries(json)) {
          if (v !== undefined && v !== null) {
            params.set(k, String(v));
          }
        }
      } else {
        params = new URLSearchParams(raw);
      }
    } catch (err) {
      this._sendJson(res, 400, { error: 'invalid_request', error_description: 'Malformed token request body' });
      return;
    }

    const grantType = params.get('grant_type');

    if (grantType === 'authorization_code') {
      const code = params.get('code') || '';
      const clientId = params.get('client_id') || '';
      const redirectUri = params.get('redirect_uri') || '';
      const codeVerifier = params.get('code_verifier') || '';

      const record = this._authCodes.get(code);
      this._authCodes.delete(code); // Single-use enforcement

      if (!record || record.expiresAt <= Date.now()) {
        this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'Authorization code is invalid or expired' });
        return;
      }

      if (record.clientId !== clientId || record.redirectUri !== redirectUri) {
        this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'client_id or redirect_uri mismatch' });
        return;
      }

      if (!codeVerifier) {
        this._sendJson(res, 400, { error: 'invalid_request', error_description: 'Missing code_verifier' });
        return;
      }

      const computedChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
      if (!this._constantTimeEqual(computedChallenge, record.codeChallenge)) {
        this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
        return;
      }

      const issued = this._issueTokenPair(clientId, record.scope);
      this._sendJson(res, 200, issued);
      return;
    }

    if (grantType === 'refresh_token') {
      const refreshToken = params.get('refresh_token') || '';
      if (!refreshToken) {
        this._sendJson(res, 400, { error: 'invalid_request', error_description: 'Missing refresh_token' });
        return;
      }

      const now = Date.now();
      const stored = this._loadStoredTokens();
      let matchedIndex = -1;
      for (let i = 0; i < stored.length; i++) {
        if (stored[i].refreshTokenExpiresAt > now && this._constantTimeEqual(refreshToken, stored[i].refreshToken)) {
          matchedIndex = i;
          break;
        }
      }

      if (matchedIndex === -1) {
        this._sendJson(res, 400, { error: 'invalid_grant', error_description: 'Refresh token is invalid or expired' });
        return;
      }

      const oldEntry = stored[matchedIndex];
      stored.splice(matchedIndex, 1);
      this._saveStoredTokens(stored);

      const issued = this._issueTokenPair(oldEntry.clientId, oldEntry.scope);
      this._sendJson(res, 200, issued);
      return;
    }

    this._sendJson(res, 400, { error: 'unsupported_grant_type', error_description: 'Supported grant types: authorization_code, refresh_token' });
  }

  // ── Private Helpers ─────────────────────────────────────────────────────────

  /**
   * Validates authorize endpoint parameters (`response_type`, `client_id`, `redirect_uri`, PKCE `S256`).
   *
   * @private
   * @param {URLSearchParams} params - Query or form parameters.
   * @returns {{ valid: boolean, data?: object, error?: string }} Validation outcome.
   */
  _validateAuthorizeParams(params) {
    const responseType = params.get('response_type');
    const clientId = (params.get('client_id') || '').trim();
    const redirectUri = (params.get('redirect_uri') || '').trim();
    const codeChallenge = (params.get('code_challenge') || '').trim();
    const codeChallengeMethod = (params.get('code_challenge_method') || '').trim();
    const state = params.get('state') || '';
    const scope = (params.get('scope') || 'mcp:tools').trim();

    if (responseType !== 'code' || !clientId || !redirectUri || !codeChallenge || codeChallengeMethod !== 'S256') {
      return {
        valid: false,
        error: this._t('mcp_oauth.error_invalid_request', 'Missing or invalid OAuth 2.1 PKCE parameters (response_type=code and code_challenge_method=S256 required).')
      };
    }

    if (!this._isValidRedirectUri(redirectUri)) {
      return {
        valid: false,
        error: this._t('mcp_oauth.error_invalid_request', 'Invalid redirect_uri.')
      };
    }

    const clients = this._loadStoredClients();
    const registeredClient = clients.find(c => c.client_id === clientId);
    if (registeredClient && Array.isArray(registeredClient.redirect_uris) && !registeredClient.redirect_uris.includes(redirectUri)) {
      return {
        valid: false,
        error: this._t('mcp_oauth.error_invalid_request', 'redirect_uri does not match registered client metadata.')
      };
    }

    return {
      valid: true,
      data: {
        clientId,
        clientName: registeredClient?.client_name || clientId,
        redirectUri,
        codeChallenge,
        state,
        scope
      }
    };
  }

  /**
   * Issues and persists an access/refresh token pair.
   *
   * @private
   * @param {string} clientId - OAuth client ID.
   * @param {string} scope - Granted scope string.
   * @returns {object} Standard OAuth token endpoint JSON payload.
   */
  _issueTokenPair(clientId, scope) {
    const now = Date.now();
    const accessToken = crypto.randomBytes(32).toString('base64url');
    const refreshToken = crypto.randomBytes(32).toString('base64url');

    const stored = this._loadStoredTokens().filter(t => t && t.refreshTokenExpiresAt > now);
    stored.push({
      clientId,
      scope,
      accessToken,
      refreshToken,
      accessTokenExpiresAt: now + ACCESS_TOKEN_TTL_SEC * 1000,
      refreshTokenExpiresAt: now + REFRESH_TOKEN_TTL_SEC * 1000,
      createdAt: now
    });

    while (stored.length > MAX_OAUTH_TOKENS) {
      stored.shift();
    }
    this._saveStoredTokens(stored);

    this._log(`Issued OAuth token pair for client ***${clientId.slice(-6)} (access=***${accessToken.slice(-4)})`);

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope
    };
  }

  /**
   * Validates whether a redirect URI is a safe `https://` or localhost `http://` URL.
   *
   * @private
   * @param {string} uri - Candidate redirect URI.
   * @returns {boolean} `true` if allowed.
   */
  _isValidRedirectUri(uri) {
    if (typeof uri !== 'string' || !uri) {
      return false;
    }
    try {
      const parsed = new URL(uri);
      if (parsed.protocol === 'https:') {
        return true;
      }
      if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
        return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  /**
   * Renders the localized HTML OAuth 2.1 consent form with light/dark theme support.
   *
   * @private
   * @param {object} data - Form template values.
   * @returns {string} Rendered HTML document.
   */
  _renderConsentPage(data) {
    const title = this._t('mcp_oauth.title', 'Authorize MCP Client');
    const subtitle = this._t('mcp_oauth.subtitle', 'An external AI client is requesting access to your Homey Pro smart home.');
    const clientLabel = this._t('mcp_oauth.client_label', 'Client');
    const scopeLabel = this._t('mcp_oauth.scope_label', 'Permissions');
    const tokenLabel = this._t('mcp_oauth.token_label', 'Homey MCP Secret Token');
    const tokenPlaceholder = this._t('mcp_oauth.token_placeholder', 'Paste your MCP Secret Token from Homey app settings');
    const btnAuthorize = this._t('mcp_oauth.btn_authorize', 'Authorize');
    const btnCancel = this._t('mcp_oauth.btn_cancel', 'Cancel');

    const cancelUrl = new URL(data.redirectUri);
    cancelUrl.searchParams.set('error', 'access_denied');
    if (data.state) {
      cancelUrl.searchParams.set('state', data.state);
    }

    const errorHtml = data.errorMessage
      ? `<div class="error-box">${this._escapeHtml(data.errorMessage)}</div>`
      : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${this._escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #f5f5f7;
      --card: #ffffff;
      --text: #1c1c1e;
      --muted: #6e6e73;
      --border: rgba(0,0,0,0.12);
      --brand: #1f6ac1;
      --brand-hover: #1856a0;
      --err-bg: #fee2e2;
      --err-text: #b91c1c;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #1c1c1e;
        --card: #2c2c2e;
        --text: #f2f2f7;
        --muted: #aeaeb2;
        --border: rgba(255,255,255,0.14);
        --err-bg: rgba(239,68,68,0.18);
        --err-text: #fca5a5;
      }
    }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); display: flex; min-height: 100vh; align-items: center; justify-content: center; padding: 16px; box-sizing: border-box; }
    .card { width: 100%; max-width: 440px; background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 24px; box-shadow: 0 8px 24px rgba(0,0,0,0.08); }
    h1 { margin: 0 0 8px 0; font-size: 20px; }
    p.sub { margin: 0 0 18px 0; font-size: 14px; color: var(--muted); line-height: 1.45; }
    .meta { border: 1px solid var(--border); border-radius: 10px; padding: 12px; margin-bottom: 18px; font-size: 13px; }
    .meta-row { display: flex; justify-content: space-between; gap: 12px; margin-bottom: 6px; }
    .meta-row:last-child { margin-bottom: 0; }
    .meta-k { color: var(--muted); }
    .meta-v { font-weight: 600; word-break: break-all; text-align: right; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    input[type="password"] { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: transparent; color: var(--text); font-size: 14px; }
    .actions { display: flex; gap: 10px; margin-top: 18px; }
    button, a.btn-cancel { flex: 1; padding: 10px 14px; border-radius: 8px; font-size: 14px; font-weight: 600; text-align: center; text-decoration: none; cursor: pointer; border: none; }
    button.btn-auth { background: var(--brand); color: #ffffff; }
    button.btn-auth:hover { background: var(--brand-hover); }
    a.btn-cancel { background: transparent; border: 1px solid var(--border); color: var(--text); }
    .error-box { background: var(--err-bg); color: var(--err-text); border-radius: 8px; padding: 10px 12px; font-size: 13px; margin-bottom: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${this._escapeHtml(title)}</h1>
    <p class="sub">${this._escapeHtml(subtitle)}</p>
    ${errorHtml}
    <div class="meta">
      <div class="meta-row"><span class="meta-k">${this._escapeHtml(clientLabel)}</span><span class="meta-v">${this._escapeHtml(data.clientName)}</span></div>
      <div class="meta-row"><span class="meta-k">${this._escapeHtml(scopeLabel)}</span><span class="meta-v">${this._escapeHtml(data.scope)}</span></div>
    </div>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="response_type" value="code" />
      <input type="hidden" name="client_id" value="${this._escapeHtml(data.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${this._escapeHtml(data.redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${this._escapeHtml(data.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="S256" />
      <input type="hidden" name="state" value="${this._escapeHtml(data.state)}" />
      <input type="hidden" name="scope" value="${this._escapeHtml(data.scope)}" />
      <input type="hidden" name="csrf_nonce" value="${this._escapeHtml(data.csrfNonce)}" />
      <label for="secret_token">${this._escapeHtml(tokenLabel)}</label>
      <input id="secret_token" name="secret_token" type="password" autocomplete="off" required placeholder="${this._escapeHtml(tokenPlaceholder)}" />
      <div class="actions">
        <a class="btn-cancel" href="${this._escapeHtml(cancelUrl.toString())}">${this._escapeHtml(btnCancel)}</a>
        <button class="btn-auth" type="submit">${this._escapeHtml(btnAuthorize)}</button>
      </div>
    </form>
  </div>
</body>
</html>`;
  }

  /**
   * Renders a simple error HTML page for invalid authorize requests.
   *
   * @private
   * @param {string} errorMessage - Error description.
   * @returns {string} HTML string.
   */
  _renderErrorPage(errorMessage) {
    const title = this._t('mcp_oauth.title', 'Authorize MCP Client');
    return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>${this._escapeHtml(title)}</title></head>
<body style="font-family: sans-serif; padding: 32px; color: #b91c1c;">
  <h2>${this._escapeHtml(title)}</h2>
  <p>${this._escapeHtml(errorMessage)}</p>
</body>
</html>`;
  }

  /**
   * Generates and stores a short-lived CSRF nonce.
   *
   * @private
   * @returns {string} Random CSRF nonce.
   */
  _issueCsrfNonce() {
    const nonce = crypto.randomBytes(16).toString('hex');
    this._csrfNonces.set(nonce, Date.now() + CSRF_NONCE_TTL_MS);
    return nonce;
  }

  /**
   * Consumes and validates a single-use CSRF nonce.
   *
   * @private
   * @param {string} nonce - Submitted CSRF nonce.
   * @returns {boolean} `true` if valid and unexpired.
   */
  _consumeCsrfNonce(nonce) {
    if (!nonce || !this._csrfNonces.has(nonce)) {
      return false;
    }
    const expiresAt = this._csrfNonces.get(nonce);
    this._csrfNonces.delete(nonce);
    return expiresAt > Date.now();
  }

  /**
   * Prunes expired authorization codes and CSRF nonces from memory.
   *
   * @private
   * @returns {void}
   */
  _pruneExpiredMemoryState() {
    const now = Date.now();
    for (const [code, data] of this._authCodes.entries()) {
      if (!data || data.expiresAt <= now) {
        this._authCodes.delete(code);
      }
    }
    for (const [nonce, expiresAt] of this._csrfNonces.entries()) {
      if (expiresAt <= now) {
        this._csrfNonces.delete(nonce);
      }
    }
  }

  /**
   * Compares two strings using `crypto.timingSafeEqual` to prevent timing attacks.
   *
   * @private
   * @param {string} a - First string.
   * @param {string} b - Second string.
   * @returns {boolean} `true` if equal.
   */
  _constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') {
      return false;
    }
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length || bufA.length === 0) {
      return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
  }

  /**
   * Escapes special HTML characters to prevent XSS in consent pages.
   *
   * @private
   * @param {*} value - Input value.
   * @returns {string} Escaped string.
   */
  _escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Resolves a localized string via `homey.__` with fallback.
   *
   * @private
   * @param {string} key - Locale key.
   * @param {string} fallback - Fallback text.
   * @returns {string} Localized text.
   */
  _t(key, fallback) {
    try {
      const translated = this.homey?.__ ? this.homey.__(key) : null;
      return (translated && translated !== key) ? translated : fallback;
    } catch (_) {
      return fallback;
    }
  }

  /**
   * Loads persisted OAuth clients from Homey settings.
   *
   * @private
   * @returns {Array<object>}
   */
  _loadStoredClients() {
    const data = this.homey?.settings?.get(SETTINGS_KEYS.OAUTH_CLIENTS);
    return Array.isArray(data) ? data : [];
  }

  /**
   * Saves OAuth clients to Homey settings.
   *
   * @private
   * @param {Array<object>} clients - Client records.
   * @returns {void}
   */
  _saveStoredClients(clients) {
    if (this.homey?.settings?.set) {
      this.homey.settings.set(SETTINGS_KEYS.OAUTH_CLIENTS, clients);
    }
  }

  /**
   * Loads persisted OAuth tokens from Homey settings.
   *
   * @private
   * @returns {Array<object>}
   */
  _loadStoredTokens() {
    const data = this.homey?.settings?.get(SETTINGS_KEYS.OAUTH_TOKENS);
    return Array.isArray(data) ? data : [];
  }

  /**
   * Saves OAuth tokens to Homey settings.
   *
   * @private
   * @param {Array<object>} tokens - Token records.
   * @returns {void}
   */
  _saveStoredTokens(tokens) {
    if (this.homey?.settings?.set) {
      this.homey.settings.set(SETTINGS_KEYS.OAUTH_TOKENS, tokens);
    }
  }

  /**
   * Sends a JSON HTTP response.
   *
   * @private
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {number} statusCode - HTTP status code.
   * @param {object} data - Response body object.
   * @returns {void}
   */
  _sendJson(res, statusCode, data) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(JSON.stringify(data));
  }

  /**
   * Sends an HTML HTTP response.
   *
   * @private
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {number} statusCode - HTTP status code.
   * @param {string} html - HTML body.
   * @returns {void}
   */
  _sendHtml(res, statusCode, html) {
    res.writeHead(statusCode, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(html);
  }

  /**
   * Logs an informational message using Homey's structured logger.
   *
   * @private
   * @param {string} message - Informational text.
   * @returns {void}
   */
  _log(message) {
    if (this.homey && typeof this.homey.log === 'function') {
      this.homey.log(`[MCPOAuthProvider] ${message}`);
    }
  }
}

module.exports = { MCPOAuthProvider };
