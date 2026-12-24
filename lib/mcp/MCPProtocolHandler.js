'use strict';

const { SystemInstruction } = require('../SystemInstruction');
const { getMcpTools, isMcpToolCallAllowed } = require('../ToolSchema');
const {
  CONDITION_RESPONSE_SCHEMA,
  CONDITION_EVALUATOR_INSTRUCTION,
  IMAGE_CONDITION_EVALUATOR_INSTRUCTION
} = require('../ConditionTemplates');
const { normalizeAccessMode, buildServerSlug, SETTINGS_KEYS } = require('./MCPFeatureConfig');

const SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
];

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

/**
 * MCPProtocolHandler
 *
 * Implements the JSON-RPC 2.0 Model Context Protocol (MCP) server dispatcher
 * without external npm dependencies. Exposes Homey tools, dynamic instructions,
 * resources, and operational system prompts while keeping the native Saved Prompts
 * Library strictly isolated and enforcing active access-mode policies.
 */
class MCPProtocolHandler {

  /**
   * Creates a new MCPProtocolHandler instance.
   *
   * @public
   * @param {import('homey')} homey - The Homey app instance.
   * @param {import('../HomeyMCPAdapter').HomeyMCPAdapter} mcpAdapter - Shared MCP adapter singleton.
   * @example
   * const handler = new MCPProtocolHandler(this.homey, this.mcpAdapter);
   */
  constructor(homey, mcpAdapter) {
    this.homey = homey;
    this.mcpAdapter = mcpAdapter;
  }

  /**
   * Handles a single JSON-RPC 2.0 MCP message or notification.
   *
   * Returns `null` for valid JSON-RPC notifications (messages without an `id` field)
   * so HTTP transports can answer with `202 Accepted` and an empty body.
   *
   * @public
   * @param {object} message - Parsed JSON-RPC 2.0 request or notification object.
   * @param {object} [context={}] - Transport metadata (e.g. `{ transport: 'http' | 'cloud' }`).
   * @returns {Promise<?object>} JSON-RPC 2.0 response object, or `null` for notifications.
   * @example
   * const response = await handler.handleMessage({ jsonrpc: '2.0', id: 1, method: 'ping' });
   */
  async handleMessage(message, context = {}) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return this._errorResponse(null, -32600, 'Invalid Request: expected a JSON-RPC 2.0 object');
    }

    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || message.method.trim().length === 0) {
      return this._errorResponse(message.id ?? null, -32600, 'Invalid Request: missing valid jsonrpc "2.0" and method');
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined && message.id !== null;
    const id = hasId ? message.id : null;
    const method = message.method;
    const params = (message.params && typeof message.params === 'object') ? message.params : {};

    // Handle notifications (no id -> return null so transport responds with 202 Accepted)
    if (!hasId) {
      if (method === 'notifications/initialized' || method === 'notifications/cancelled' || method.startsWith('notifications/')) {
        this._log(`Received notification: ${method} (transport=${context.transport || 'unknown'})`);
        return null;
      }
      this._log(`Received id-less request for method ${method}, ignoring response`);
      return null;
    }

    try {
      switch (method) {
        case 'initialize':
          return this._successResponse(id, await this._handleInitialize(params));
        case 'ping':
          return this._successResponse(id, {});
        case 'tools/list':
          return this._successResponse(id, this._handleToolsList());
        case 'tools/call':
          return this._successResponse(id, await this._handleToolsCall(params));
        case 'resources/list':
          return this._successResponse(id, this._handleResourcesList());
        case 'resources/read':
          return await this._handleResourcesRead(id, params);
        case 'prompts/list':
          return this._successResponse(id, this._handlePromptsList());
        case 'prompts/get':
          return await this._handlePromptsGet(id, params);
        default:
          return this._errorResponse(id, -32601, `Method not found: ${method}`);
      }
    } catch (error) {
      this._error(`Unhandled error dispatching method ${method}:`, error.message);
      return this._errorResponse(id, -32603, error.message || 'Internal JSON-RPC error');
    }
  }

  // ── Private Handlers ────────────────────────────────────────────────────────

  /**
   * Handles MCP `initialize` handshake and negotiates protocol version and capabilities.
   *
   * @private
   * @param {object} params - Client initialize parameters.
   * @returns {Promise<object>} MCP InitializeResult payload.
   */
  async _handleInitialize(params) {
    const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
      ? requestedVersion
      : DEFAULT_PROTOCOL_VERSION;

    const accessMode = this._getAccessMode();
    const version = this.homey?.manifest?.version || this.homey?.app?.manifest?.version || '1.0.0';
    const homeIdentity = await this._getHomeIdentity();
    const serverName = buildServerSlug(homeIdentity.homeName, 'homey-gemini-mcp');
    const serverTitle = homeIdentity.homeName && homeIdentity.homeName !== 'Homey Pro'
      ? `Homey Pro — ${homeIdentity.homeName}`
      : 'Homey Pro';

    this._log(`Client initialize negotiated protocol=${protocolVersion}, accessMode=${accessMode}, home=${homeIdentity.homeName}`);

    return {
      protocolVersion,
      capabilities: {
        tools: { listChanged: true },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false }
      },
      serverInfo: {
        name: serverName,
        title: serverTitle,
        version: String(version)
      },
      instructions: SystemInstruction.buildForMCP(this.homey, { accessMode, homeIdentity })
    };
  }

  /**
   * Handles MCP `tools/list` filtered by the current access profile.
   *
   * @private
   * @returns {{ tools: Array<object> }} MCP tools list result.
   */
  _handleToolsList() {
    const accessMode = this._getAccessMode();
    return {
      tools: getMcpTools({ accessMode })
    };
  }

  /**
   * Handles MCP `tools/call`, enforcing access mode checks and translating multimodal images.
   *
   * @private
   * @param {object} params - Tool call params (`{ name, arguments }`).
   * @returns {Promise<object>} MCP CallToolResult payload.
   */
  async _handleToolsCall(params) {
    const toolName = typeof params.name === 'string' ? params.name.trim() : '';
    const args = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
      ? params.arguments
      : {};

    if (!toolName) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'Missing required tool name' }) }],
        isError: true
      };
    }

    const accessMode = this._getAccessMode();
    const authCheck = isMcpToolCallAllowed(toolName, args, accessMode);
    if (!authCheck.allowed) {
      this._log(`Blocked tool call "${toolName}" under accessMode="${accessMode}"`);
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: false, error: authCheck.reason }) }],
        isError: true
      };
    }

    if (!this.mcpAdapter) {
      return {
        content: [{ type: 'text', text: JSON.stringify({ success: false, error: 'HomeyMCPAdapter is not initialized' }) }],
        isError: true
      };
    }

    this._log(`Executing tool: ${toolName} (accessMode=${accessMode})`);
    const result = await this.mcpAdapter.callTool(toolName, args);

    if (result && result._hasImage && result._imageData && result._imageMimeType) {
      const cleanResult = { ...result };
      const imageData = cleanResult._imageData;
      const mimeType = cleanResult._imageMimeType;
      delete cleanResult._imageData;
      delete cleanResult._imageMimeType;
      delete cleanResult._hasImage;
      cleanResult.image_info = 'Image attached as native MCP image content block';

      return {
        content: [
          { type: 'text', text: JSON.stringify(cleanResult) },
          { type: 'image', data: imageData, mimeType }
        ]
      };
    }

    const responseObj = {
      content: [{ type: 'text', text: JSON.stringify(result) }]
    };
    if (result && result.success === false) {
      responseObj.isError = true;
    }
    return responseObj;
  }

  /**
   * Returns the static list of operational MCP resources (never exposes Prompt Library).
   *
   * @private
   * @returns {{ resources: Array<object> }} MCP resources list result.
   */
  _handleResourcesList() {
    return {
      resources: [
        {
          uri: 'homey://instructions/system',
          name: 'Homey Smart Home System Instructions',
          description: 'Complete operational guidelines, flow DAG rules, card schema formats, and guard-rails.',
          mimeType: 'text/markdown'
        },
        {
          uri: 'homey://instructions/custom',
          name: 'User Custom Instructions',
          description: 'Personalized smart home directives configured by the user in Homey.',
          mimeType: 'text/markdown'
        },
        {
          uri: 'homey://instructions/condition-evaluator',
          name: 'Binary Condition Evaluator Rules',
          description: 'Strict YES/NO condition evaluation rules and output JSON schema for automation logic.',
          mimeType: 'text/markdown'
        },
        {
          uri: 'homey://context/environment',
          name: 'Homey Live Environment Context',
          description: 'Current local date/time, timezone, UTC offset, configured language, and active MCP settings.',
          mimeType: 'application/json'
        },
        {
          uri: 'homey://reference/device-classes',
          name: 'Homey Device Classes Reference',
          description: 'Reference catalog of supported Homey device classes and standard capabilities.',
          mimeType: 'application/json'
        },
        {
          uri: 'homey://flows/backups',
          name: 'Flow Backups Catalog',
          description: 'List of automatic backups created before flow modifications or deletions.',
          mimeType: 'application/json'
        },
        {
          uri: 'homey://schedules/pending',
          name: 'Pending Scheduled Commands',
          description: 'List of scheduled smart home commands waiting for future execution.',
          mimeType: 'application/json'
        }
      ]
    };
  }

  /**
   * Reads the contents of an operational MCP resource by URI.
   *
   * @private
   * @param {string|number} id - JSON-RPC request ID.
   * @param {object} params - Resource read parameters (`{ uri }`).
   * @returns {Promise<object>} JSON-RPC 2.0 response payload.
   */
  async _handleResourcesRead(id, params) {
    const uri = typeof params.uri === 'string' ? params.uri.trim() : '';
    if (!uri) {
      return this._errorResponse(id, -32602, 'Invalid params: missing resource uri');
    }

    const accessMode = this._getAccessMode();

    switch (uri) {
      case 'homey://instructions/system': {
        const homeIdentity = await this._getHomeIdentity();
        return this._successResponse(id, {
          contents: [{
            uri,
            mimeType: 'text/markdown',
            text: SystemInstruction.buildForMCP(this.homey, { accessMode, homeIdentity })
          }]
        });
      }

      case 'homey://instructions/custom': {
        const custom = this.homey?.settings?.get('gemini_custom_instructions') || '';
        return this._successResponse(id, {
          contents: [{
            uri,
            mimeType: 'text/markdown',
            text: custom.trim().length > 0 ? custom : '# Custom Instructions\nNo user custom instructions configured.'
          }]
        });
      }

      case 'homey://instructions/condition-evaluator': {
        const markdown = [
          '# Homey Binary Condition Evaluator',
          '',
          '## Text & Smart Home Condition Rules',
          CONDITION_EVALUATOR_INSTRUCTION,
          '',
          '## Image Condition Rules',
          IMAGE_CONDITION_EVALUATOR_INSTRUCTION,
          '',
          '## Expected Output JSON Schema',
          '```json',
          JSON.stringify(CONDITION_RESPONSE_SCHEMA, null, 2),
          '```'
        ].join('\n');
        return this._successResponse(id, {
          contents: [{ uri, mimeType: 'text/markdown', text: markdown }]
        });
      }

      case 'homey://context/environment': {
        const envCtx = SystemInstruction.getEnvironmentContext(this.homey);
        const custom = this.homey?.settings?.get('gemini_custom_instructions') || '';
        const homeIdentity = await this._getHomeIdentity();
        return this._successResponse(id, {
          contents: [{
            uri,
            mimeType: 'application/json',
            text: JSON.stringify({
              ...envCtx,
              home: {
                name: homeIdentity.homeName,
                rootZone: homeIdentity.rootZoneName,
                systemName: homeIdentity.systemName,
                homeyIdShort: homeIdentity.homeyIdShort,
                isPrimaryHome: homeIdentity.isPrimaryHome,
                serverSlug: homeIdentity.serverSlug
              },
              settings: {
                autoDocumentFlows: this.homey?.settings?.get('gemini_auto_document_flows') === true,
                includeHiddenGrouped: this.homey?.settings?.get('gemini_include_hidden_grouped') === true,
                hasCustomInstructions: Boolean(custom && custom.trim().length > 0),
                accessMode
              }
            }, null, 2)
          }]
        });
      }

      case 'homey://reference/device-classes': {
        const classes = this.mcpAdapter?.deviceClasses || { classes: {} };
        return this._successResponse(id, {
          contents: [{
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(classes, null, 2)
          }]
        });
      }

      case 'homey://flows/backups': {
        const backups = this.mcpAdapter?.flowManager
          ? await this.mcpAdapter.flowManager.listBackups()
          : { success: false, backups: [], error: 'FlowManager unavailable' };
        return this._successResponse(id, {
          contents: [{
            uri,
            mimeType: 'application/json',
            text: JSON.stringify(backups, null, 2)
          }]
        });
      }

      case 'homey://schedules/pending': {
        const schedules = this.mcpAdapter?.scheduler
          ? await this.mcpAdapter.scheduler.listScheduledCommands()
          : [];
        return this._successResponse(id, {
          contents: [{
            uri,
            mimeType: 'application/json',
            text: JSON.stringify({ count: schedules.length, schedules }, null, 2)
          }]
        });
      }

      default:
        return this._errorResponse(id, -32002, `Resource not found: ${uri}`);
    }
  }

  /**
   * Returns operational MCP prompt templates (strictly excludes user Saved Prompts Library).
   *
   * @private
   * @returns {{ prompts: Array<object> }} MCP prompts list result.
   */
  _handlePromptsList() {
    return {
      prompts: [
        {
          name: 'homey-assistant',
          description: 'Full Homey Pro smart home assistant context with custom user rules and live date/time.',
          arguments: [
            {
              name: 'request',
              description: 'The user smart home command, question, or automation task.',
              required: true
            }
          ]
        },
        {
          name: 'homey-evaluate-condition',
          description: 'Evaluate a binary YES/NO smart home condition using live Homey device states.',
          arguments: [
            {
              name: 'condition',
              description: 'Binary condition or polar yes/no question to evaluate.',
              required: true
            }
          ]
        },
        {
          name: 'homey-audit-flows',
          description: 'Perform a 3-step diagnostic audit of Homey Flows and Advanced Flows health.',
          arguments: [
            {
              name: 'scope',
              description: 'Optional folder name or flow name filter to audit.',
              required: false
            }
          ]
        }
      ]
    };
  }

  /**
   * Builds prompt messages for an operational MCP prompt template.
   *
   * @private
   * @param {string|number} id - JSON-RPC request ID.
   * @param {object} params - Prompt get parameters (`{ name, arguments }`).
   * @returns {Promise<object>} JSON-RPC 2.0 response payload.
   */
  async _handlePromptsGet(id, params) {
    const name = typeof params.name === 'string' ? params.name.trim() : '';
    const args = (params.arguments && typeof params.arguments === 'object') ? params.arguments : {};
    const accessMode = this._getAccessMode();
    const homeIdentity = await this._getHomeIdentity();
    const envCtx = SystemInstruction.getEnvironmentContext(this.homey);
    const systemPrompt = SystemInstruction.buildForMCP(this.homey, { accessMode, homeIdentity });
    const envLine = `[GENERAL CONTEXT: ${envCtx.localDateTime} | TZ: ${envCtx.userTimezone} UTC${envCtx.timezoneOffset} | Lang: ${envCtx.homeyLanguage}]`;

    switch (name) {
      case 'homey-assistant': {
        const request = typeof args.request === 'string' ? args.request.trim() : '';
        return this._successResponse(id, {
          description: 'Homey Smart Home Assistant prompt with live environment context',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `${systemPrompt}\n\n${envLine}\n\nUser Request: ${request || 'Help me inspect or control my Homey Pro smart home.'}`
              }
            }
          ]
        });
      }

      case 'homey-evaluate-condition': {
        const condition = typeof args.condition === 'string' ? args.condition.trim() : '';
        return this._successResponse(id, {
          description: 'Binary YES/NO condition evaluator over live Homey device state',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `${CONDITION_EVALUATOR_INSTRUCTION}\n\n${envLine}\n\nInspect live Homey devices/logs with MCP tools if needed, then evaluate this condition:\n${condition}`
              }
            }
          ]
        });
      }

      case 'homey-audit-flows': {
        const scope = typeof args.scope === 'string' && args.scope.trim().length > 0
          ? `Scope filter: ${args.scope.trim()}`
          : 'Audit all flows in Homey.';
        return this._successResponse(id, {
          description: 'Guided 3-step Homey Flow diagnostic audit',
          messages: [
            {
              role: 'user',
              content: {
                type: 'text',
                text: `${systemPrompt}\n\n${envLine}\n\nRun the 3-step Flow Health Audit:\n1. Call discover_flows(includeHealth=true) to identify broken or warning flows.\n2. Inspect each broken/warning flow using discover_flow_details.\n3. Report root causes clearly and propose repairs (wait for explicit confirmation before modifying any flow).\n${scope}`
              }
            }
          ]
        });
      }

      default:
        return this._errorResponse(id, -32602, `Unknown prompt: ${name}`);
    }
  }

  /**
   * Resolves the Homey instance identity for multi-Homey disambiguation.
   *
   * @private
   * @returns {Promise<object>} Identity object from `HomeyMCPAdapter.getHomeIdentity()`.
   */
  async _getHomeIdentity() {
    if (this.mcpAdapter && typeof this.mcpAdapter.getHomeIdentity === 'function') {
      return await this.mcpAdapter.getHomeIdentity();
    }
    return {
      homeName: 'Homey Pro',
      configuredHomeName: '',
      detectedHomeName: '',
      rootZoneName: null,
      systemName: null,
      homeyIdShort: null,
      isPrimaryHome: false,
      serverSlug: 'homey-pro'
    };
  }

  /**
   * Resolves the currently configured MCP access mode from Homey settings.
   *
   * @private
   * @returns {string} Active access mode (`'full'`, `'control_only'`, or `'read_only'`).
   */
  _getAccessMode() {
    return normalizeAccessMode(this.homey?.settings?.get(SETTINGS_KEYS.ACCESS_MODE));
  }

  /**
   * Formats a standard JSON-RPC 2.0 success payload.
   *
   * @private
   * @param {string|number} id - JSON-RPC request ID.
   * @param {*} result - Result object.
   * @returns {object} JSON-RPC 2.0 response.
   */
  _successResponse(id, result) {
    return {
      jsonrpc: '2.0',
      id,
      result
    };
  }

  /**
   * Formats a standard JSON-RPC 2.0 error payload.
   *
   * @private
   * @param {?string|number} id - JSON-RPC request ID or `null`.
   * @param {number} code - JSON-RPC error code.
   * @param {string} message - Human-readable error message.
   * @returns {object} JSON-RPC 2.0 error response.
   */
  _errorResponse(id, code, message) {
    return {
      jsonrpc: '2.0',
      id: id ?? null,
      error: {
        code,
        message
      }
    };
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
      this.homey.log(`[MCPProtocolHandler] ${message}`);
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
      this.homey.error('[MCPProtocolHandler]', ...args);
    }
  }
}

module.exports = { MCPProtocolHandler, SUPPORTED_PROTOCOL_VERSIONS };
