'use strict';

const http = require('http');
const crypto = require('crypto');
const { MCPOAuthProvider } = require('./MCPOAuthProvider');
const { SETTINGS_KEYS, normalizePort } = require('./MCPFeatureConfig');

const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
const SSE_HEARTBEAT_MS = 25 * 1000; // 25 seconds
const AUTH_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const AUTH_BLOCK_MS = 15 * 60 * 1000; // 15 minutes
const AUTH_MAX_FAILURES = 10;

/**
 * MCPHttpServer
 *
 * Native Node.js HTTP server (`http.createServer({ requireHostHeader: false })`)
 * implementing MCP Streamable HTTP (`/mcp`, `/mcp/:token`), legacy SSE (`/sse`,
 * `/messages`), OAuth 2.1 + PKCE routes, CORS preflight, brute-force rate limiting,
 * and deterministic cleanup on shutdown.
 */
class MCPHttpServer {

  /**
   * Creates a new MCPHttpServer instance.
   *
   * @public
   * @param {import('homey')} homey - The Homey app instance.
   * @param {import('./MCPProtocolHandler').MCPProtocolHandler} protocolHandler - MCP JSON-RPC dispatcher.
   * @example
   * const server = new MCPHttpServer(this.homey, this.mcpProtocolHandler);
   */
  constructor(homey, protocolHandler) {
    this.homey = homey;
    this.protocolHandler = protocolHandler;

    /** @type {?http.Server} */
    this._server = null;

    /** @type {?number} */
    this._port = null;

    /** @type {?string} */
    this._lastError = null;

    /** @type {Set<import('net').Socket>} */
    this._sockets = new Set();

    /** @type {Map<string, { createdAt: number, lastSeenAt: number }>} */
    this._sessions = new Map();

    /** @type {Map<string, { res: import('http').ServerResponse, sessionId: ?string }>} */
    this._sseClients = new Map();

    /** @type {Map<string, { count: number, firstFailAt: number, blockedUntil: number }>} */
    this._authFailures = new Map();

    /** @type {?NodeJS.Timeout} */
    this._heartbeatInterval = null;

    /** @type {{ requestsServed: number, startedAt: ?string }} */
    this._stats = {
      requestsServed: 0,
      startedAt: null
    };

    /** @type {MCPOAuthProvider} */
    this.oauthProvider = new MCPOAuthProvider(homey, {
      getMasterToken: () => this._getMasterToken(),
      isIpRateLimited: (ip) => this._isIpRateLimited(ip),
      recordAuthFailure: (ip) => this._recordAuthFailure(ip),
      resetAuthFailure: (ip) => this._resetAuthFailure(ip)
    });
  }

  /**
   * Starts the HTTP server on `0.0.0.0` at the specified port.
   * Gracefully records bind errors (such as `EADDRINUSE`) without crashing the app.
   *
   * @public
   * @param {number} [port=3333] - TCP port to bind (`0` allows ephemeral port in tests).
   * @returns {Promise<{ running: boolean, port: ?number, error: ?string }>} Server startup result.
   * @example
   * const res = await server.start(3333);
   */
  async start(port = 3333) {
    if (this._server) {
      await this.stop();
    }

    const targetPort = port === 0 ? 0 : normalizePort(port);
    this._lastError = null;

    return new Promise((resolve) => {
      const server = http.createServer({ requireHostHeader: false }, (req, res) => {
        this._handleRequest(req, res).catch((err) => {
          this._error('Unhandled error in HTTP request handler:', err.message);
          if (!res.headersSent) {
            this._sendJson(res, 500, { error: 'Internal server error' });
          } else {
            res.end();
          }
        });
      });

      server.on('connection', (socket) => {
        this._sockets.add(socket);
        socket.on('close', () => {
          this._sockets.delete(socket);
        });
      });

      const onError = (err) => {
        this._lastError = err.message || String(err);
        this._error(`Failed to start server on port ${targetPort}: ${this._lastError}`);
        this._server = null;
        this._port = null;
        resolve({ running: false, port: null, error: this._lastError });
      };

      server.once('error', onError);

      server.listen(targetPort, '0.0.0.0', () => {
        server.removeListener('error', onError);
        server.on('error', (runtimeErr) => {
          this._lastError = runtimeErr.message || String(runtimeErr);
          this._error(`Server runtime error: ${this._lastError}`);
        });

        const addr = server.address();
        this._server = server;
        this._port = typeof addr === 'object' && addr ? addr.port : targetPort;
        this._stats.startedAt = new Date().toISOString();

        this._startHeartbeat();
        this._log(`MCP HTTP Server listening on 0.0.0.0:${this._port}`);
        resolve({ running: true, port: this._port, error: null });
      });
    });
  }

  /**
   * Stops the HTTP server and closes all active SSE streams, sockets, and timers.
   *
   * @public
   * @returns {Promise<void>}
   * @example
   * await server.stop();
   */
  async stop() {
    if (this._heartbeatInterval) {
      clearInterval(this._heartbeatInterval);
      this._heartbeatInterval = null;
    }

    for (const [clientId, client] of this._sseClients.entries()) {
      try {
        client.res.end();
      } catch (_) {
        // Ignore already-closed stream errors
      }
      this._sseClients.delete(clientId);
    }

    this._sessions.clear();

    for (const socket of this._sockets) {
      try {
        socket.destroy();
      } catch (_) {
        // Ignore socket destroy errors
      }
    }
    this._sockets.clear();

    if (this._server) {
      const serverToClose = this._server;
      this._server = null;
      this._port = null;
      await new Promise((resolve) => {
        serverToClose.close(() => {
          this._log('MCP HTTP Server stopped');
          resolve();
        });
      });
    }

    this.oauthProvider.cleanup();
  }

  /**
   * Returns whether the HTTP server is currently listening.
   *
   * @public
   * @returns {boolean}
   * @example
   * if (server.isRunning()) { ... }
   */
  isRunning() {
    return Boolean(this._server && this._server.listening);
  }

  /**
   * Returns the bound TCP port, or `null` if not listening.
   *
   * @public
   * @returns {?number}
   * @example
   * const port = server.getPort();
   */
  getPort() {
    return this.isRunning() ? this._port : null;
  }

  /**
   * Returns the most recent server bind/runtime error message, if any.
   *
   * @public
   * @returns {?string}
   * @example
   * const err = server.getLastError();
   */
  getLastError() {
    return this._lastError;
  }

  /**
   * Returns lightweight runtime metrics for the settings dashboard.
   *
   * @public
   * @returns {{ requestsServed: number, startedAt: ?string, activeSessions: number, sseClients: number }}
   * @example
   * const stats = server.getStats();
   */
  getStats() {
    return {
      requestsServed: this._stats.requestsServed,
      startedAt: this._stats.startedAt,
      activeSessions: this._sessions.size,
      sseClients: this._sseClients.size
    };
  }

  /**
   * Revokes all active OAuth tokens issued by the integrated provider.
   *
   * @public
   * @returns {void}
   * @example
   * server.revokeOAuthTokens();
   */
  revokeOAuthTokens() {
    this.oauthProvider.revokeAllTokens();
  }

  /**
   * Broadcasts `notifications/tools/list_changed` to all connected SSE clients
   * (for example when the user changes `mcp_server_access_mode` in settings).
   *
   * @public
   * @returns {void}
   * @example
   * server.notifyToolsListChanged();
   */
  notifyToolsListChanged() {
    if (this._sseClients.size === 0) {
      return;
    }
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed'
    });
    for (const client of this._sseClients.values()) {
      try {
        client.res.write(`event: message\ndata: ${payload}\n\n`);
      } catch (_) {
        // Closed streams will be cleaned up on 'close'
      }
    }
  }

  // ── Private Request Handling ────────────────────────────────────────────────

  /**
   * Main HTTP request router.
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @returns {Promise<void>}
   */
  async _handleRequest(req, res) {
    this._applyCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const host = req.headers.host || 'localhost';
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', `http://${host}`);
    } catch (_) {
      this._sendJson(res, 400, { error: 'Invalid request URL' });
      return;
    }

    const pathname = parsedUrl.pathname;
    const method = req.method;
    const clientIp = this._getClientIp(req);

    // Health check (unauthenticated, no sensitive data)
    if (method === 'GET' && pathname === '/health') {
      this._sendJson(res, 200, { status: 'ok', server: 'homey-gemini-mcp' });
      return;
    }

    // OAuth 2.1 discovery, DCR, consent UI, and token exchange routes
    const readBodyFn = () => this._readBody(req);
    const oauthHandled = await this.oauthProvider.handleRequest(req, res, parsedUrl, readBodyFn, clientIp);
    if (oauthHandled) {
      return;
    }

    // Streamable HTTP routes: /mcp and /mcp/:token
    let pathToken = null;
    let isMcpEndpoint = false;
    if (pathname === '/mcp' || pathname === '/mcp/') {
      isMcpEndpoint = true;
    } else if (pathname.startsWith('/mcp/')) {
      const candidate = pathname.slice('/mcp/'.length).replace(/\/+$/, '');
      if (candidate && !candidate.includes('/')) {
        isMcpEndpoint = true;
        pathToken = decodeURIComponent(candidate);
      }
    }

    if (isMcpEndpoint) {
      if (!this._authenticateRequest(req, res, pathToken, clientIp)) {
        return;
      }

      if (method === 'POST') {
        await this._handleStreamablePost(req, res);
        return;
      }
      if (method === 'GET') {
        this._handleStreamableGet(req, res);
        return;
      }
      if (method === 'DELETE') {
        this._handleStreamableDelete(req, res);
        return;
      }

      this._sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    // Legacy SSE endpoints (/sse and /messages)
    if (method === 'GET' && pathname === '/sse') {
      const queryToken = parsedUrl.searchParams.get('token') || null;
      if (!this._authenticateRequest(req, res, queryToken, clientIp)) {
        return;
      }
      this._handleLegacySseGet(req, res, queryToken);
      return;
    }

    if (method === 'POST' && pathname === '/messages') {
      const queryToken = parsedUrl.searchParams.get('token') || null;
      if (!this._authenticateRequest(req, res, queryToken, clientIp)) {
        return;
      }
      await this._handleLegacyMessagesPost(req, res, parsedUrl);
      return;
    }

    this._sendJson(res, 404, { error: 'Not found' });
  }

  /**
   * Handles Streamable HTTP `POST /mcp` (JSON-RPC requests, notifications, and batches).
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @returns {Promise<void>}
   */
  async _handleStreamablePost(req, res) {
    let rawBody;
    try {
      rawBody = await this._readBody(req);
    } catch (err) {
      this._sendJson(res, err.statusCode || 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err.message }
      });
      return;
    }

    let payload;
    try {
      payload = rawBody ? JSON.parse(rawBody) : null;
    } catch (_) {
      this._sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' }
      });
      return;
    }

    const sessionId = this._resolveOrCreateSession(req);
    this._stats.requestsServed++;

    if (Array.isArray(payload)) {
      const responses = [];
      for (const item of payload) {
        const result = await this.protocolHandler.handleMessage(item, { transport: 'http', sessionId });
        if (result !== null) {
          responses.push(result);
        }
      }
      if (responses.length === 0) {
        res.writeHead(202, {
          'Content-Length': '0',
          'Mcp-Session-Id': sessionId
        });
        res.end();
        return;
      }
      this._sendJson(res, 200, responses, { 'Mcp-Session-Id': sessionId });
      return;
    }

    const response = await this.protocolHandler.handleMessage(payload, { transport: 'http', sessionId });
    if (response === null) {
      res.writeHead(202, {
        'Content-Length': '0',
        'Mcp-Session-Id': sessionId
      });
      res.end();
      return;
    }

    this._sendJson(res, 200, response, { 'Mcp-Session-Id': sessionId });
  }

  /**
   * Handles Streamable HTTP `GET /mcp` for optional server-to-client SSE streams.
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @returns {void}
   */
  _handleStreamableGet(req, res) {
    const accept = String(req.headers.accept || '').toLowerCase();
    if (!accept.includes('text/event-stream')) {
      this._sendJson(res, 405, { error: 'Use Accept: text/event-stream for SSE or POST for JSON-RPC' });
      return;
    }

    const sessionId = this._resolveOrCreateSession(req);
    this._openSseStream(req, res, sessionId);
  }

  /**
   * Handles Streamable HTTP `DELETE /mcp` session termination.
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @returns {void}
   */
  _handleStreamableDelete(req, res) {
    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId === 'string' && sessionId) {
      this._sessions.delete(sessionId);
      for (const [clientId, client] of this._sseClients.entries()) {
        if (client.sessionId === sessionId) {
          try {
            client.res.end();
          } catch (_) {
            // Ignore stream close errors
          }
          this._sseClients.delete(clientId);
        }
      }
    }
    res.writeHead(204);
    res.end();
  }

  /**
   * Handles Legacy SSE connection (`GET /sse`).
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {?string} queryToken - Optional query token to propagate to endpoint event.
   * @returns {void}
   */
  _handleLegacySseGet(req, res, queryToken) {
    const sessionId = crypto.randomUUID();
    this._sessions.set(sessionId, { createdAt: Date.now(), lastSeenAt: Date.now() });
    this._openSseStream(req, res, sessionId);

    const tokenParam = queryToken ? `&token=${encodeURIComponent(queryToken)}` : '';
    const endpointUrl = `/messages?sessionId=${encodeURIComponent(sessionId)}${tokenParam}`;
    res.write(`event: endpoint\ndata: ${endpointUrl}\n\n`);
  }

  /**
   * Handles Legacy SSE message submissions (`POST /messages`).
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {URL} parsedUrl - Parsed URL object.
   * @returns {Promise<void>}
   */
  async _handleLegacyMessagesPost(req, res, parsedUrl) {
    const sessionId = parsedUrl.searchParams.get('sessionId') || '';
    const clientEntry = Array.from(this._sseClients.values()).find(c => c.sessionId === sessionId);
    if (!clientEntry) {
      this._sendJson(res, 404, { error: 'Unknown or expired SSE session' });
      return;
    }

    let rawBody;
    try {
      rawBody = await this._readBody(req);
    } catch (err) {
      this._sendJson(res, err.statusCode || 400, { error: err.message });
      return;
    }

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch (_) {
      this._sendJson(res, 400, { error: 'Invalid JSON payload' });
      return;
    }

    this._stats.requestsServed++;
    const response = await this.protocolHandler.handleMessage(payload, { transport: 'sse', sessionId });
    if (response !== null) {
      try {
        clientEntry.res.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      } catch (_) {
        // Client disconnected concurrently
      }
    }

    res.writeHead(202, { 'Content-Length': '0' });
    res.end();
  }

  /**
   * Opens and tracks an SSE response stream.
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {string} sessionId - Associated MCP session identifier.
   * @returns {void}
   */
  _openSseStream(req, res, sessionId) {
    const clientId = crypto.randomUUID();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Mcp-Session-Id': sessionId
    });
    res.write(': connected\n\n');

    this._sseClients.set(clientId, { res, sessionId });

    const cleanup = () => {
      this._sseClients.delete(clientId);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  /**
   * Authenticates an incoming MCP HTTP request via Bearer token (Master or OAuth),
   * `X-MCP-Token` header, or URL token, applying constant-time comparison and IP rate limiting.
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {?string} pathToken - Token extracted from `/mcp/:token` or `?token=`.
   * @param {string} clientIp - Caller IP address.
   * @returns {boolean} `true` if authorized; otherwise sends 401/429 and returns `false`.
   */
  _authenticateRequest(req, res, pathToken, clientIp) {
    if (this._isIpRateLimited(clientIp)) {
      this._sendJson(res, 429, { error: 'Too many authentication failures. Please try again later.' });
      return false;
    }

    const masterToken = this._getMasterToken();
    const authHeader = String(req.headers.authorization || '');
    const customTokenHeader = typeof req.headers['x-mcp-token'] === 'string' ? req.headers['x-mcp-token'].trim() : '';

    let bearerToken = '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      bearerToken = authHeader.slice(7).trim();
    }

    const isMasterMatch =
      Boolean(masterToken) && (
        (bearerToken && this._constantTimeEqual(bearerToken, masterToken)) ||
        (customTokenHeader && this._constantTimeEqual(customTokenHeader, masterToken)) ||
        (pathToken && this._constantTimeEqual(pathToken, masterToken))
      );

    const isOAuthMatch = Boolean(bearerToken && this.oauthProvider.validateAccessToken(bearerToken));

    if (isMasterMatch || isOAuthMatch) {
      this._resetAuthFailure(clientIp);
      return true;
    }

    this._recordAuthFailure(clientIp);
    const issuer = this.oauthProvider.resolveIssuer(req);
    this._sendJson(
      res,
      401,
      { error: 'Unauthorized: valid MCP token required' },
      { 'WWW-Authenticate': `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"` }
    );
    return false;
  }

  /**
   * Resolves an existing `Mcp-Session-Id` or allocates a new session entry.
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @returns {string} Session identifier.
   */
  _resolveOrCreateSession(req) {
    const incoming = req.headers['mcp-session-id'];
    if (typeof incoming === 'string' && incoming.trim()) {
      const id = incoming.trim();
      const existing = this._sessions.get(id);
      if (existing) {
        existing.lastSeenAt = Date.now();
      } else {
        this._sessions.set(id, { createdAt: Date.now(), lastSeenAt: Date.now() });
      }
      return id;
    }
    const sessionId = crypto.randomUUID();
    this._sessions.set(sessionId, { createdAt: Date.now(), lastSeenAt: Date.now() });
    return sessionId;
  }

  /**
   * Reads the HTTP request body up to `MAX_BODY_BYTES`.
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @returns {Promise<string>} Raw UTF-8 body string.
   */
  _readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let totalBytes = 0;
      let rejected = false;

      req.on('data', (chunk) => {
        if (rejected) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_BODY_BYTES) {
          rejected = true;
          const err = new Error('Payload too large');
          err.statusCode = 413;
          reject(err);
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (!rejected) {
          resolve(Buffer.concat(chunks).toString('utf8'));
        }
      });

      req.on('error', (err) => {
        if (!rejected) {
          rejected = true;
          reject(err);
        }
      });
    });
  }

  /**
   * Starts the SSE keepalive heartbeat timer.
   *
   * @private
   * @returns {void}
   */
  _startHeartbeat() {
    if (this._heartbeatInterval) {
      clearInterval(this._heartbeatInterval);
    }
    this._heartbeatInterval = setInterval(() => {
      for (const client of this._sseClients.values()) {
        try {
          client.res.write(': ping\n\n');
        } catch (_) {
          // Ignore write failures on disconnected clients
        }
      }
    }, SSE_HEARTBEAT_MS);
    if (typeof this._heartbeatInterval.unref === 'function') {
      this._heartbeatInterval.unref();
    }
  }

  /**
   * Checks whether an IP address is currently blocked due to repeated auth failures.
   *
   * @private
   * @param {string} ip - Caller IP address.
   * @returns {boolean}
   */
  _isIpRateLimited(ip) {
    const entry = this._authFailures.get(ip);
    if (!entry) return false;
    const now = Date.now();
    if (entry.blockedUntil > now) {
      return true;
    }
    if (entry.blockedUntil > 0 && entry.blockedUntil <= now) {
      this._authFailures.delete(ip);
    }
    return false;
  }

  /**
   * Records an authentication failure for an IP and applies temporary blocking after threshold.
   *
   * @private
   * @param {string} ip - Caller IP address.
   * @returns {void}
   */
  _recordAuthFailure(ip) {
    const now = Date.now();
    let entry = this._authFailures.get(ip);
    if (!entry || (now - entry.firstFailAt) > AUTH_WINDOW_MS) {
      entry = { count: 1, firstFailAt: now, blockedUntil: 0 };
      this._authFailures.set(ip, entry);
      return;
    }
    entry.count++;
    if (entry.count >= AUTH_MAX_FAILURES) {
      entry.blockedUntil = now + AUTH_BLOCK_MS;
      this._log(`Rate-limiting IP after ${entry.count} consecutive auth failures`);
    }
  }

  /**
   * Clears authentication failure counters after a successful login from an IP.
   *
   * @private
   * @param {string} ip - Caller IP address.
   * @returns {void}
   */
  _resetAuthFailure(ip) {
    this._authFailures.delete(ip);
  }

  /**
   * Extracts a normalized IP identifier for rate-limiting.
   *
   * @private
   * @param {import('http').IncomingMessage} req - Incoming HTTP request.
   * @returns {string} IP string.
   */
  _getClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      return forwarded.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
  }

  /**
   * Applies permissive CORS headers required by web-based MCP hosts and tools.
   *
   * @private
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @returns {void}
   */
  _applyCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-MCP-Token, Mcp-Session-Id, Mcp-Protocol-Version');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  }

  /**
   * Reads the current master MCP secret token from Homey settings.
   *
   * @private
   * @returns {?string}
   */
  _getMasterToken() {
    const token = this.homey?.settings?.get(SETTINGS_KEYS.TOKEN);
    return (typeof token === 'string' && token.length > 0) ? token : null;
  }

  /**
   * Constant-time string comparison helper.
   *
   * @private
   * @param {string} a - Candidate string.
   * @param {string} b - Reference secret string.
   * @returns {boolean}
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
   * Sends a JSON HTTP response with optional extra headers.
   *
   * @private
   * @param {import('http').ServerResponse} res - HTTP response stream.
   * @param {number} statusCode - HTTP status code.
   * @param {*} body - Serializable JSON payload.
   * @param {object} [extraHeaders={}] - Optional HTTP headers.
   * @returns {void}
   */
  _sendJson(res, statusCode, body, extraHeaders = {}) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders
    });
    res.end(JSON.stringify(body));
  }

  /**
   * Logs an informational message using Homey's structured logger.
   *
   * @private
   * @param {string} message - Informational message.
   * @returns {void}
   */
  _log(message) {
    if (this.homey && typeof this.homey.log === 'function') {
      this.homey.log(`[MCPHttpServer] ${message}`);
    }
  }

  /**
   * Logs an error message using Homey's structured error logger.
   *
   * @private
   * @param {...*} args - Error details.
   * @returns {void}
   */
  _error(...args) {
    if (this.homey && typeof this.homey.error === 'function') {
      this.homey.error('[MCPHttpServer]', ...args);
    }
  }
}

module.exports = { MCPHttpServer };
