'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Strict UUID v4/standard UUID pattern used to guard HomeyScript proxy calls.
 *
 * @type {RegExp}
 */
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Valid Homey Advanced Flow sticky note colors.
 *
 * @type {Set<string>}
 */
const VALID_NOTE_COLORS = new Set(['yellow', 'blue', 'green', 'orange', 'purple', 'red', 'grey']);

/**
 * Well-known Homey system manager aliases mapped to their canonical ownerUri.
 *
 * @type {Object<string, string>}
 */
const SYSTEM_MANAGER_URIS = {
  clock: 'homey:manager:cron',
  cron: 'homey:manager:cron',
  geolocation: 'homey:manager:geolocation',
  presence: 'homey:manager:presence',
  alarms: 'homey:manager:alarms',
  alarm: 'homey:manager:alarms',
  notifications: 'homey:manager:notifications',
  notification: 'homey:manager:notifications',
  logic: 'homey:manager:logic',
  mobile: 'homey:manager:mobile',
  system: 'homey:manager:system',
  flow: 'homey:manager:flow',
  weather: 'homey:manager:weather',
  energy: 'homey:manager:energy',
  'speech-output': 'homey:manager:speech-output',
  speech: 'homey:manager:speech-output',
  ledring: 'homey:manager:ledring'
};

/**
 * Time window in hours during which subsequent flow modifications will not overwrite
 * the initial backup. This prevents Gemini from overwriting a working flow backup
 * with broken intermediate configurations.
 *
 * @type {number}
 */
const BACKUP_PROTECTION_HOURS = 2;

/**
 * FlowManager
 *
 * Handles all Flow-related operations, including Standard Flows, Advanced Flows,
 * HomeyScript execution proxy, and backup management.
 */
class FlowManager {
  /**
   * Creates a new FlowManager instance.
   *
   * @public
   * @param {import('homey')} homey - The Homey app instance.
   * @param {Object} adapter - The parent HomeyMCPAdapter instance.
   */
  constructor(homey, adapter) {
    this.homey = homey;
    this.adapter = adapter;
    
    /** @type {?string} Cache for the HomeyScript proxy script ID */
    this._homeyScriptProxyId = null;
  }

  /**
   * Triggers a Homey Flow (standard or Advanced) by name.
   *
   * Uses the HomeyScript proxy to obtain the `homey.flow.start` scope
   * that third-party apps cannot request directly.
   *
   * @public
   * @param {string} flowName - Exact flow name (case-insensitive).
   * @param {Object} [args={}] - Optional arguments/tokens for Advanced Flows.
   * @returns {Promise<Object>} Result with `success`, `flowName`, `flowId`, `flowType`, `message`.
   * @example
   * const result = await flowManager.triggerFlow('Good Morning', { greeting: 'Hello' });
   */
  async triggerFlow(flowName, args = {}) {
    if (!flowName) {
      return { success: false, error: "Missing required parameter 'flowName'. Please specify the name of the Flow to trigger." };
    }

    await this.adapter.initialize();

    try {
      const standardFlows = await this.adapter.api.flow.getFlows();
      const advancedFlows = await this.adapter.api.flow.getAdvancedFlows();

      let flow = Object.values(standardFlows).find(f => f.name.toLowerCase() === flowName.toLowerCase());
      let flowType = 'standard';

      if (!flow) {
        flow = Object.values(advancedFlows).find(f => f.name.toLowerCase() === flowName.toLowerCase());
        flowType = 'advanced';
      }

      if (!flow) {
        const allFlows = [...Object.values(standardFlows), ...Object.values(advancedFlows)];
        return { success: false, error: `Flow "${flowName}" not found`, availableFlows: allFlows.map(f => f.name) };
      }

      this.homey.log(`[FlowManager] Found flow: ${flow.name}, type: ${flowType}, triggerable: ${flow.triggerable}, id: ${flow.id}`);

      if (flow.triggerable === false) {
        return {
          success: false,
          error: `Flow "${flow.name}" cannot be manually triggered. Only flows with a "This Flow is started" trigger card can be manually triggered.`,
          flowName: flow.name,
          flowId: flow.id,
          flowType
        };
      }

      this.homey.log(`[FlowManager] Triggering ${flowType} flow via HomeyScript proxy, id: ${flow.id}`);
      await this._triggerFlowViaHomeyScript(flow.id, flowType, args);

      return {
        success: true,
        flowName: flow.name,
        flowId: flow.id,
        flowType,
        triggeredWithArgs: args,
        message: `Successfully triggered ${flowType} flow "${flow.name}"`
      };

    } catch (err) {
      this.homey.error('[FlowManager] triggerFlow Error:', err.message);
      return { success: false, error: `Failed to trigger flow "${flowName}": ${err.message}` };
    }
  }

  /**
   * Lists Homey Flows (standard and/or Advanced) with optional filters and optional on-demand health auditing.
   *
   * @public
   * @param {boolean|null} [enabled=null] - Filter by enabled status; `null` returns all.
   * @param {string|null} [folder=null] - Filter by folder name, hierarchical path, or UUID (case-insensitive).
   * @param {string} [type='all'] - Filter by type: `'standard'`, `'advanced'`, or `'all'`.
   * @param {boolean} [includeHealth=false] - Whether to audit flow cards and include health diagnostics in the response.
   * @param {string|null} [healthFilter=null] - Optional health filter: `'all'`, `'broken'`, or `'healthy'`.
   * @returns {Promise<Object>} Result with `success`, `summary`, `flows`, `message`.
   * @example
   * const result = await flowManager.listFlows(true, 'Living Room', 'all', true, 'broken');
   */
  async listFlows(enabled = null, folder = null, type = 'all', includeHealth = false, healthFilter = null) {
    try {
      await this.adapter.initialize();

      const [standardFlows, advancedFlows, foldersMap] = await Promise.all([
        this.adapter.api.flow.getFlows(),
        this.adapter.api.flow.getAdvancedFlows(),
        this._getFoldersMap()
      ]);

      const shouldAuditHealth = includeHealth === true || (typeof healthFilter === 'string' && healthFilter.trim().length > 0 && healthFilter !== 'all');

      let devices = null;
      let apps = null;
      if (shouldAuditHealth) {
        [devices, apps] = await Promise.all([
          this.adapter.api.devices.getDevices().catch(() => ({})),
          this.adapter.api.apps.getApps().catch(() => ({}))
        ]);
      }

      let allFlows = [
        ...Object.values(standardFlows).map(f => ({ ...f, type: 'standard' })),
        ...Object.values(advancedFlows).map(f => ({ ...f, type: 'advanced' }))
      ];

      if (enabled !== null) allFlows = allFlows.filter(f => (f.enabled !== false) === enabled);
      if (folder) {
        const folderNeedle = String(folder).trim().toLowerCase();
        allFlows = allFlows.filter(f => {
          if (!f.folder) return false;
          if (String(f.folder).toLowerCase() === folderNeedle) return true;
          const folderInfo = foldersMap[f.folder];
          if (!folderInfo) return false;
          return (
            folderInfo.name.toLowerCase() === folderNeedle ||
            folderInfo.path.toLowerCase() === folderNeedle
          );
        });
      }
      if (type && type !== 'all') allFlows = allFlows.filter(f => f.type === type);

      let flowList = allFlows.map(f => {
        const folderInfo = f.folder ? foldersMap[f.folder] : null;
        const flowItem = {
          name: f.name,
          id: f.id,
          enabled: f.enabled !== false,
          triggerable: Boolean(f.triggerable),
          folder: f.folder || null,
          folderName: folderInfo ? folderInfo.path : null,
          type: f.type
        };

        if (f.type === 'advanced') {
          const directives = this._extractFlowNoteDirectives(f);
          if (directives.description) {
            flowItem.aiDescription = directives.description;
          }
          if (directives.locked) {
            flowItem.aiLocked = true;
          }
        }

        if (shouldAuditHealth) {
          const audit = this._auditFlowCards(f, f.type, devices, apps);
          flowItem.broken = audit.broken;
          if (audit.broken) {
            flowItem.issues = audit.issues;
          }
        }

        return flowItem;
      });

      let healthyCount = undefined;
      let brokenCount = undefined;

      if (shouldAuditHealth) {
        healthyCount = flowList.filter(f => !f.broken).length;
        brokenCount = flowList.filter(f => f.broken).length;

        const normalizedHealth = (healthFilter || '').toLowerCase().trim();
        if (normalizedHealth === 'broken') {
          flowList = flowList.filter(f => f.broken);
        } else if (normalizedHealth === 'healthy') {
          flowList = flowList.filter(f => !f.broken);
        }
      }

      const summary = {
        total: flowList.length,
        standard: flowList.filter(f => f.type === 'standard').length,
        advanced: flowList.filter(f => f.type === 'advanced').length,
        enabled: flowList.filter(f => f.enabled).length,
        disabled: flowList.filter(f => !f.enabled).length,
        ...(shouldAuditHealth ? { healthy: healthyCount, broken: brokenCount } : {})
      };

      let message = `Found ${flowList.length} flow(s) (${summary.standard} standard, ${summary.advanced} advanced)`;
      if (shouldAuditHealth) {
        message += ` — Health Audit: ${healthyCount} healthy, ${brokenCount} broken`;
      }

      return {
        success: true,
        summary,
        flows: flowList,
        message
      };

    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  /**
   * Returns detailed information about a specific Homey Flow.
   *
   * Searches both standard and Advanced Flows. If not found, suggests
   * similar flow names using partial string matching.
   *
   * @public
   * @param {string} flowName - Flow name to look up (case-insensitive).
   * @returns {Promise<Object>} Result with `success`, `flow` details, and `message`.
   * @example
   * const info = await flowManager.getFlowInfo('Good Morning');
   */
  async getFlowInfo(flowName) {
    if (!flowName) {
      return { success: false, error: "Missing required parameter 'flowName'. Please specify the name of the Flow." };
    }

    try {
      await this.adapter.initialize();

      const [standardFlows, advancedFlows, foldersMap] = await Promise.all([
        this.adapter.api.flow.getFlows(),
        this.adapter.api.flow.getAdvancedFlows(),
        this._getFoldersMap()
      ]);

      let flow = Object.values(standardFlows).find(f => f.name.toLowerCase() === flowName.toLowerCase());
      let flowType = 'standard';

      if (!flow) {
        flow = Object.values(advancedFlows).find(f => f.name.toLowerCase() === flowName.toLowerCase());
        flowType = 'advanced';
      }

      if (!flow) {
        const allFlows = [...Object.values(standardFlows), ...Object.values(advancedFlows)];
        const suggestion = this._suggestDeviceClass(flowName, allFlows.map(f => f.name));
        return {
          success: false,
          error: `Flow "${flowName}" not found.${suggestion ? ` Did you mean "${suggestion}"?` : ''} Call discover_flows to get all available flow names, then retry using one of the exact names in availableFlows.`,
          availableFlows: allFlows.map(f => f.name),
          suggestion: suggestion || null
        };
      }

      const folderInfo = flow.folder ? foldersMap[flow.folder] : null;
      const directives = flowType === 'advanced' ? this._extractFlowNoteDirectives(flow) : null;

      return {
        success: true,
        flow: {
          name: flow.name,
          id: flow.id,
          enabled: flow.enabled !== false,
          triggerable: Boolean(flow.triggerable),
          folder: flow.folder || null,
          folderName: folderInfo ? folderInfo.path : null,
          type: flowType,
          ...(directives?.description ? { aiDescription: directives.description } : {}),
          ...(directives?.locked ? { aiLocked: true } : {})
        },
        message: `Flow "${flow.name}" is a ${flowType} flow, ${flow.enabled !== false ? 'enabled' : 'disabled'}`
      };

    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  /**
   * Lists all Flow Cards of a given type (action, trigger, condition) with optional filtering.
   * Supports physical devices (`deviceName` / `deviceId`), installed apps, and built-in system managers (`ownerUri`),
   * with automatic fallback resolution when a system manager or app name is passed via `deviceName`.
   *
   * @public
   * @param {string|Object} [optionsOrCardType='action'] - Type of flow card to retrieve, or destructured options object.
   * @param {string|null} [deviceName=null] - Filter by device, app, or system manager name (case-insensitive).
   * @param {string|null} [deviceId=null] - Filter by device UUID (fallback for ambiguous names).
   * @param {string|null} [ownerUri=null] - Filter by ownerUri for app/system manager cards (e.g. 'homey:manager:notifications').
   * @returns {Promise<Object>} Result with `success`, `count`, `cards`, and optional `deviceName` or `ownerUri`.
   * @example
   * const cards = await flowManager.discoverFlowCards({ cardType: 'action', ownerUri: 'homey:manager:notifications' });
   */
  async discoverFlowCards(optionsOrCardType = 'action', deviceName = null, deviceId = null, ownerUri = null) {
    let cardType = 'action';
    if (optionsOrCardType && typeof optionsOrCardType === 'object') {
      cardType = optionsOrCardType.cardType || 'action';
      deviceName = optionsOrCardType.deviceName || null;
      deviceId = optionsOrCardType.deviceId || null;
      ownerUri = optionsOrCardType.ownerUri || optionsOrCardType.filterByApp || optionsOrCardType.filterByUri || null;
    } else {
      cardType = optionsOrCardType;
    }

    if (!deviceName && !deviceId && !ownerUri) {
      return {
        success: false,
        error: `Missing filter: provide 'deviceName', 'deviceId', or 'ownerUri' when cardType='${cardType}' to avoid fetching too many results.`
      };
    }

    try {
      await this.adapter.initialize();
      let device = null;
      let resolvedOwnerUri = ownerUri || null;

      if (!resolvedOwnerUri && (deviceId || deviceName)) {
        try {
          const resolved = await this._resolveDevice(deviceName, deviceId);
          device = resolved.device;
        } catch (err) {
          if (err.ambiguous) {
            return {
              success: false,
              ambiguous: true,
              error: err.message,
              matches: err.matches
            };
          }

          // Smart fallback: resolve system manager aliases or installed app names if device lookup failed
          if (err.notFound && deviceName) {
            resolvedOwnerUri = await this._resolveOwnerUriByName(deviceName);
            if (!resolvedOwnerUri) {
              return { success: false, error: err.message };
            }
          } else {
            return { success: false, error: err.message };
          }
        }
      }

      let allCards;
      if (cardType === 'trigger') {
        allCards = await this.adapter.api.flow.getFlowCardTriggers();
      } else if (cardType === 'condition') {
        allCards = await this.adapter.api.flow.getFlowCardConditions();
      } else {
        allCards = await this.adapter.api.flow.getFlowCardActions();
      }

      const effectiveOwnerUri = device ? ('homey:device:' + device.id) : resolvedOwnerUri;
      const filteredCards = Object.values(allCards).filter(card => {
        if (device) return card.ownerUri === effectiveOwnerUri || card.ownerUri === device.uri;
        if (effectiveOwnerUri) return card.ownerUri === effectiveOwnerUri;
        return false;
      });

      const formatted = filteredCards.map(card => ({
        id: card.id,
        ownerUri: card.ownerUri,
        title: card.titleFormatted || card.title,
        args: card.args || [],
        ...(cardType === 'action' ? { tokens: card.tokens || [] } : {})
      }));

      return {
        success: true,
        cardType,
        ...(device ? { deviceName: device.name } : { ownerUri: effectiveOwnerUri }),
        count: formatted.length,
        cards: formatted
      };

    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  /**
   * Executes a specific Action Card on a device, app, or system manager via the HomeyScript proxy.
   *
   * @public
   * @param {string|null} [deviceName=null] - Device name hint (optional when `ownerUri` or non-device `cardId` is provided).
   * @param {string} cardId - Action card ID (mandatory).
   * @param {Object} [args={}] - Arguments required by the action card.
   * @param {string|null} [deviceId=null] - Optional device UUID.
   * @param {string|null} [ownerUri=null] - Optional owner URI for app or system manager action cards (e.g. 'homey:manager:notifications').
   * @returns {Promise<Object>} Result containing success status, tokens, and optional captured image.
   * @example
   * const res = await flowManager.runActionCard(null, 'homey:manager:notifications:create_notification', { text: 'Hello' }, null, 'homey:manager:notifications');
   */
  async runActionCard(deviceName, cardId, args = {}, deviceId = null, ownerUri = null) {
    let card = null;

    try {
      if (!cardId || typeof cardId !== 'string') {
        return { success: false, error: "Missing required parameter 'cardId'." };
      }

      await this.adapter.initialize();

      let device = null;
      let targetUri = ownerUri && typeof ownerUri === 'string' && ownerUri.trim().length > 0
        ? ownerUri.trim()
        : null;

      // Infer app/manager URI directly from cardId when targeting non-device cards
      if (!targetUri && (cardId.startsWith('homey:app:') || cardId.startsWith('homey:manager:'))) {
        const parts = cardId.split(':');
        if (parts.length >= 3) {
          targetUri = parts.slice(0, 3).join(':');
        }
      }

      if (!targetUri) {
        try {
          let targetId = deviceId;
          if (!targetId) {
            const deviceIdMatch = cardId.match(/^homey:device:([^:]+):/);
            if (deviceIdMatch) {
              targetId = deviceIdMatch[1];
            }
          }
          const resolved = await this._resolveDevice(deviceName, targetId);
          device = resolved.device;
          targetUri = 'homey:device:' + device.id;
        } catch (err) {
          if (err.ambiguous) {
            return {
              success: false,
              ambiguous: true,
              error: err.message,
              matches: err.matches
            };
          }
          // Try resolving app/system manager name if user passed it via deviceName
          if (err.notFound && deviceName) {
            targetUri = await this._resolveOwnerUriByName(deviceName);
          }
          if (!targetUri) {
            return { success: false, error: err.message };
          }
        }
      }

      const tempCard = { id: cardId, ownerUri: targetUri, args };
      await this._normalizeCardArgs(tempCard, 'runActionCard');
      args = tempCard.args || {};

      card = await this.adapter.api.flow.getFlowCardAction({ id: cardId, uri: targetUri });
      if (!card) {
        const hintTarget = device ? `deviceName="${device.name}"` : `ownerUri="${targetUri}"`;
        return {
          success: false,
          error: `Action card "${cardId}" not found for ${device ? `device "${device.name}"` : `owner "${targetUri}"`}. Call discover_flow_cards with cardType="action" and ${hintTarget} to get valid card IDs, then retry run_action_card.`
        };
      }

      if (card.args && Array.isArray(card.args)) {
        const requiredArgs = card.args.filter(a => a.required !== false);
        const missingArgs = [];

        for (const argDef of requiredArgs) {
          const val = args && args[argDef.name];
          const isToken = typeof val === 'string' && /^\[\[.+]]$/.test(val.trim());
          if (isToken) continue;

          const isEmpty = val === undefined || val === null || val === '' || val === 'null';
          if (isEmpty) {
            missingArgs.push({ name: argDef.name, type: argDef.type });
          }
        }

        if (missingArgs.length > 0) {
          const schemaHint = requiredArgs.map(a => `${a.name} (${a.type})`).join(', ');
          const missing = missingArgs.map(a => `${a.name} (${a.type})`).join(', ');
          const issueDetails = `Action card "${cardId}" is missing required arguments: [${missing}]. Full schema: { ${schemaHint} }`;
          this.homey.log(`[FlowManager:runActionCard] Pre-execution validation failed: ${issueDetails}`);
          return {
            success: false,
            error: `Cannot run action card: missing required arguments. Fix all issues and retry: ${issueDetails}`
          };
        }
      }

      const hasImageToken = card.tokens && card.tokens.some(t => t.type === 'image');

      this.homey.log(`[FlowManager:runActionCard] Running action card via HomeyScript proxy: ${cardId} (uri=${targetUri})`);
      const actionResult = await this._runActionCardViaHomeyScript(cardId, targetUri, args);

      const targetLabel = device ? device.name : targetUri;
      const response = {
        success: true,
        message: `Executed action "${card.titleFormatted || card.title}" on ${targetLabel}`
      };

      if (actionResult && typeof actionResult === 'object') {
        response.tokens = actionResult;
      }

      const returnTokenValues = actionResult && typeof actionResult.returnTokens === 'object'
        ? Object.values(actionResult.returnTokens)
        : [];
      const returnedImageToken = returnTokenValues.find(
        t => t && typeof t === 'object' && typeof t.url === 'string' && t.url.length > 0 && (t.type === 'image' || hasImageToken)
      );

      if (returnedImageToken || (hasImageToken && device)) {
        this.homey.log('[FlowManager:runActionCard] Action card has image token, fetching image...');
        let imageData = null;

        if (returnedImageToken) {
          this.homey.log(`[FlowManager:runActionCard] Downloading image from returnToken URL: ${returnedImageToken.url}`);
          imageData = await this._downloadImageByUrl(
            returnedImageToken.url,
            returnedImageToken.id || null,
            returnedImageToken.lastUpdated || null
          );
        }

        if (!imageData && device) {
          await new Promise(resolve => setTimeout(resolve, 1000));
          imageData = await this._fetchDeviceImage(device.id);
        }

        if (imageData) {
          response._imageData = imageData.imageBase64;
          response._imageMimeType = imageData.mimeType;
          response._hasImage = true;
          this.homey.log(`[FlowManager:runActionCard] Image fetched successfully: ${imageData.imageId || 'returnToken'}`);
        } else {
          this.homey.log(`[FlowManager:runActionCard] No image found for action card ${cardId}`);
        }
      }

      return response;

    } catch (error) {
      this.homey.error('[FlowManager:runActionCard] Error:', error);

      const missingArgMatch = error.message && error.message.match(/Missing argument '([^']+)' for card '([^']+)'/);
      if (missingArgMatch && card && card.id === missingArgMatch[2]) {
        try {
          if (card.args && Array.isArray(card.args)) {
            const schemaHint = card.args.map(a => `${a.name} (type: ${a.type}${a.required === false ? ', optional' : ', required'})`).join(', ');
            const enrichedMessage = `${error.message}. Expected args for this card: { ${schemaHint} }. Current args sent: ${JSON.stringify(args)}. Fix this card and retry.`;
            return { success: false, error: enrichedMessage };
          }
        } catch (enrichErr) {
          this.homey.error('[FlowManager:runActionCard] Error enriching validation message:', enrichErr);
        }
      }

      return { success: false, error: error.message };
    }
  }

  /**
   * Creates, updates, deletes, duplicates, or restores a Standard Homey Flow.
   *
   * @public
   * @param {Object} args - Arguments forwarded from the MCP tool call.
   * @param {('create'|'update'|'delete'|'duplicate'|'restore')} args.action - Operation to execute (mandatory).
   * @param {string} [args.name] - Flow name (mandatory for `create`; optional for `update` and `duplicate`).
   * @param {string} [args.flowId] - Existing Flow UUID.
   * @param {string} [args.flowName] - Existing Flow name (case-insensitive).
   * @param {Object} [args.trigger] - Trigger card configuration.
   * @param {Array<Object>} [args.conditions] - Condition card configurations.
   * @param {Array<Object>} [args.actions] - Action card configurations.
   * @param {boolean} [args.enabled] - Whether the flow is enabled.
   * @param {?string} [args.folder] - Optional target folder name, hierarchical path, UUID, or empty/null for root.
   * @returns {Promise<Object>} Result with `success`, `flow`, and `message`.
   * @example
   * const res = await flowManager.manageFlow({ action: 'duplicate', flowName: 'Morning', name: 'Weekend Morning' });
   */
  async manageFlow(args) {
    const { action, name, flowId, flowName, trigger, conditions, actions, enabled, folder } = args || {};

    if (!action) {
      return { success: false, error: "Missing required parameter 'action'. Must be 'create', 'update', 'delete', 'duplicate', or 'restore'." };
    }

    if (trigger) {
      await this._normalizeCardArgs(trigger, 'manageFlow:trigger');
      delete trigger.ownerUri;
      delete trigger.uri;
    }
    if (conditions && Array.isArray(conditions)) {
      for (const cond of conditions) {
        if (cond) {
          await this._normalizeCardArgs(cond, 'manageFlow:condition');
          delete cond.ownerUri;
          delete cond.uri;
          if (cond.group === undefined || cond.group === null || cond.group === '') {
            cond.group = 'group1';
          }
        }
      }
    }
    if (actions && Array.isArray(actions)) {
      for (const act of actions) {
        if (act) {
          await this._normalizeCardArgs(act, 'manageFlow:action');
          delete act.ownerUri;
          delete act.uri;
        }
      }
    }

    try {
      await this.adapter.initialize();

      const _resolveStandardFlow = async (id, nameHint) => {
        const standardFlows = await this.adapter.api.flow.getFlows();
        if (id) {
          const f = standardFlows[id];
          if (!f) return { error: `Standard Flow with id "${id}" not found.` };
          return { flow: f };
        }
        if (!nameHint) return { error: "Provide 'flowId' or 'flowName' to identify the flow." };
        const f = Object.values(standardFlows).find(fl => fl.name.toLowerCase() === nameHint.toLowerCase());
        if (!f) {
          const advancedFlows = await this.adapter.api.flow.getAdvancedFlows();
          const adv = Object.values(advancedFlows).find(fl => fl.name.toLowerCase() === nameHint.toLowerCase());
          if (adv) return { error: `"${nameHint}" is an Advanced Flow. Advanced Flows cannot be modified via manage_flow.` };
          return { error: `Standard Flow "${nameHint}" not found. Call discover_flows to see available flows.` };
        }
        return { flow: f };
      };

      let resolvedFolderId;
      if (folder !== undefined) {
        const foldersMap = await this._getFoldersMap();
        const folderResolution = this._resolveFolderId(folder, foldersMap);
        if (folderResolution.error) {
          return { success: false, error: folderResolution.error };
        }
        resolvedFolderId = folderResolution.folderId;
      }

      if (action === 'create') {
        if (!name) return { success: false, error: "Missing required parameter 'name' for action='create'." };
        if (!trigger) return { success: false, error: "Missing required parameter 'trigger' for action='create'." };
        if (!actions || actions.length === 0) return { success: false, error: "Parameter 'actions' must contain at least one item for action='create'." };

        const cardsToValidate = {};
        if (trigger) {
          cardsToValidate['trigger'] = { ...trigger, type: 'trigger' };
        }
        if (conditions && Array.isArray(conditions)) {
          conditions.forEach((c, idx) => {
            if (c) cardsToValidate[`condition_${idx}`] = { ...c, type: 'condition' };
          });
        }
        if (actions && Array.isArray(actions)) {
          actions.forEach((a, idx) => {
            if (a) cardsToValidate[`action_${idx}`] = { ...a, type: 'action' };
          });
        }

        const validationIssues = await this._validateAdvancedFlowCards(cardsToValidate, 'manageFlow:create');
        if (validationIssues.length > 0) {
          const issueDetails = validationIssues.map(v => {
            const schemaHint = v.requiredArgs.map(a => `${a.name} (${a.type})`).join(', ');
            const missing = v.missingArgs.map(a => `${a.name} (${a.type})`).join(', ');
            return `Card "${v.cardId}" [key: ${v.cardKey}]: missing required args [${missing}]. Full schema: { ${schemaHint} }`;
          }).join('\n');
          this.homey.log(`[FlowManager:manageFlow] Pre-execution validation failed:\n${issueDetails}`);
          return {
            success: false,
            error: `Cannot create Standard Flow: one or more cards have missing required arguments. Fix all issues and retry in a single call:\n${issueDetails}`
          };
        }

        const flowObj = {
          name,
          enabled: enabled !== undefined ? Boolean(enabled) : true,
          trigger,
          conditions: conditions ?? [],
          actions
        };
        if (resolvedFolderId !== undefined) {
          flowObj.folder = resolvedFolderId;
        }

        this.homey.log(`[FlowManager:manageFlow] Creating flow: ${name}`);

        const base64Str = Buffer.from(JSON.stringify(flowObj)).toString('base64');
        const code = `return await Homey.flow.createFlow({ flow: JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")) });`;

        const created = await this._executeHomeyScript(code);
        return {
          success: true,
          flow: { id: created.id, name: created.name, enabled: created.enabled, folder: created.folder || null },
          message: `Standard Flow "${created.name}" created successfully (id: ${created.id})`
        };
      }

      if (action === 'update') {
        const { flow, error: resolveError } = await _resolveStandardFlow(flowId, flowName);
        if (resolveError) return { success: false, error: resolveError };
        this._assertValidUuid(flow.id, 'flow.id');

        const cardsToValidate = {};
        if (trigger !== undefined && trigger) {
          cardsToValidate['trigger'] = { ...trigger, type: 'trigger' };
        }
        if (conditions !== undefined && Array.isArray(conditions)) {
          conditions.forEach((c, idx) => {
            if (c) cardsToValidate[`condition_${idx}`] = { ...c, type: 'condition' };
          });
        }
        if (actions !== undefined && Array.isArray(actions)) {
          actions.forEach((a, idx) => {
            if (a) cardsToValidate[`action_${idx}`] = { ...a, type: 'action' };
          });
        }

        if (Object.keys(cardsToValidate).length > 0) {
          const validationIssues = await this._validateAdvancedFlowCards(cardsToValidate, 'manageFlow:update');
          if (validationIssues.length > 0) {
            const issueDetails = validationIssues.map(v => {
              const schemaHint = v.requiredArgs.map(a => `${a.name} (${a.type})`).join(', ');
              const missing = v.missingArgs.map(a => `${a.name} (${a.type})`).join(', ');
              return `Card "${v.cardId}" [key: ${v.cardKey}]: missing required args [${missing}]. Full schema: { ${schemaHint} }`;
            }).join('\n');
            this.homey.log(`[FlowManager:manageFlow] Pre-execution update validation failed:\n${issueDetails}`);
            return {
              success: false,
              error: `Cannot update Standard Flow: one or more cards have missing required arguments. Fix all issues and retry in a single call:\n${issueDetails}`
            };
          }
        }

        await this._writeBackup(flow.id, flow, 'standard');

        const updates = {};
        if (name !== undefined) updates.name = name;
        if (trigger !== undefined) updates.trigger = trigger;
        if (conditions !== undefined) updates.conditions = conditions;
        if (actions !== undefined) updates.actions = actions;
        if (enabled !== undefined) updates.enabled = Boolean(enabled);
        if (resolvedFolderId !== undefined) updates.folder = resolvedFolderId;

        this.homey.log(`[FlowManager:manageFlow] Updating flow id=${flow.id} with keys: ${Object.keys(updates).join(', ')}`);
        const updatedFlowObj = { ...flow, ...updates };

        const base64Str = Buffer.from(JSON.stringify(updatedFlowObj)).toString('base64');
        const code = `return await Homey.flow.updateFlow({ id: ${JSON.stringify(flow.id)}, flow: JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")) });`;

        const updated = await this._executeHomeyScript(code);
        return {
          success: true,
          flow: { id: updated.id, name: updated.name, enabled: updated.enabled, folder: updated.folder || null },
          message: `Standard Flow "${updated.name}" updated successfully`
        };
      }

      if (action === 'duplicate') {
        const { flow, error: resolveError } = await _resolveStandardFlow(flowId, flowName);
        if (resolveError) return { success: false, error: resolveError };

        const duplicatedFlowObj = {
          name: name || `${flow.name} (Copy)`,
          enabled: enabled !== undefined ? Boolean(enabled) : (flow.enabled !== false),
          trigger: JSON.parse(JSON.stringify(flow.trigger)),
          conditions: JSON.parse(JSON.stringify(flow.conditions || [])),
          actions: JSON.parse(JSON.stringify(flow.actions || []))
        };

        const targetFolder = resolvedFolderId !== undefined ? resolvedFolderId : (flow.folder || null);
        if (targetFolder) {
          duplicatedFlowObj.folder = targetFolder;
        }

        this.homey.log(`[FlowManager:manageFlow] Duplicating standard flow "${flow.name}" (id=${flow.id}) as "${duplicatedFlowObj.name}"`);
        const base64Str = Buffer.from(JSON.stringify(duplicatedFlowObj)).toString('base64');
        const code = `return await Homey.flow.createFlow({ flow: JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")) });`;

        const created = await this._executeHomeyScript(code);
        return {
          success: true,
          flow: { id: created.id, name: created.name, enabled: created.enabled, folder: created.folder || null },
          duplicatedFrom: { id: flow.id, name: flow.name },
          message: `Standard Flow "${flow.name}" duplicated successfully as "${created.name}" (id: ${created.id})`
        };
      }

      if (action === 'delete') {
        const { flow, error: resolveError } = await _resolveStandardFlow(flowId, flowName);
        if (resolveError) return { success: false, error: resolveError };
        this._assertValidUuid(flow.id, 'flow.id');

        await this._writeBackup(flow.id, flow, 'standard');

        this.homey.log(`[FlowManager:manageFlow] Deleting flow: ${flow.name} (id=${flow.id})`);
        await this._executeHomeyScript(`return await Homey.flow.deleteFlow({ id: ${JSON.stringify(flow.id)} });`);
        return {
          success: true,
          flow: { id: flow.id, name: flow.name },
          message: `Standard Flow "${flow.name}" deleted successfully`
        };
      }

      if (action === 'restore') {
        if (!flowId && !flowName) return { success: false, error: "Missing required parameter: 'flowId' or 'flowName' to restore." };
        
        let backupData = null;
        let originalId = flowId;
        
        if (flowId) {
          const backup = await this._readBackup(flowId);
          if (backup) {
            backupData = backup;
          } else if (flowName) {
            const res = await this._findBackupByName(flowName);
            if (res) {
              backupData = res.backup;
              originalId = res.originalId;
            }
          }
        } else if (flowName) {
          const res = await this._findBackupByName(flowName);
          if (res) {
            backupData = res.backup;
            originalId = res.originalId;
          }
        }

        if (!backupData) {
          return { success: false, error: `No backup found for flow ${flowId || flowName}.` };
        }

        if (backupData.type !== 'standard') {
          return { success: false, error: `Backup is of type ${backupData.type}. Please use manage_advanced_flow to restore this flow.` };
        }

        const flowToRestore = backupData.flow;
        const standardFlows = await this.adapter.api.flow.getFlows();
        const exists = Boolean(originalId && standardFlows[originalId]);

        const base64Str = Buffer.from(JSON.stringify(flowToRestore)).toString('base64');
        let restoredFlow;

        if (exists) {
          this._assertValidUuid(originalId, 'originalId');
          this.homey.log(`[FlowManager:manageFlow] Restoring existing flow id=${originalId}`);
          const code = `return await Homey.flow.updateFlow({ id: ${JSON.stringify(originalId)}, flow: JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")) });`;
          restoredFlow = await this._executeHomeyScript(code);
        } else {
          this.homey.log(`[FlowManager:manageFlow] Recreating deleted flow name="${flowToRestore.name}"`);
          const code = `return await Homey.flow.createFlow({ flow: JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")) });`;
          restoredFlow = await this._executeHomeyScript(code);
          
          await this._writeBackup(restoredFlow.id, restoredFlow, 'standard');
          await this._deleteBackupFile(originalId);
        }

        return {
          success: true,
          flow: { id: restoredFlow.id, name: restoredFlow.name, enabled: restoredFlow.enabled },
          message: `Standard Flow "${restoredFlow.name}" restored successfully`
        };
      }

      return { success: false, error: `Unknown action '${action}'. Must be 'create', 'update', 'delete', 'duplicate', or 'restore'.` };

    } catch (error) {
      this.homey.error('[FlowManager:manageFlow] Error:', error);

      const missingArgMatch = error.message && error.message.match(/Missing argument '([^']+)' for card '([^']+)'/);
      if (missingArgMatch) {
        const cardId = missingArgMatch[2];

        let offendingCard = null;
        let cardType = 'action';

        if (trigger && trigger.id === cardId) {
          offendingCard = trigger;
          cardType = 'trigger';
        } else if (conditions && Array.isArray(conditions)) {
          offendingCard = conditions.find(c => c && c.id === cardId);
          cardType = 'condition';
        } else if (actions && Array.isArray(actions)) {
          offendingCard = actions.find(a => a && a.id === cardId);
          cardType = 'action';
        }

        if (offendingCard) {
          try {
            const tempCard = { ...offendingCard };
            this._ensureCardUri(tempCard);
            let cardDef = null;
            if (cardType === 'trigger') {
              cardDef = await this.adapter.api.flow.getFlowCardTrigger({ id: tempCard.id, uri: tempCard.ownerUri }).catch(() => null);
            } else if (cardType === 'condition') {
              cardDef = await this.adapter.api.flow.getFlowCardCondition({ id: tempCard.id, uri: tempCard.ownerUri }).catch(() => null);
            } else {
              cardDef = await this.adapter.api.flow.getFlowCardAction({ id: tempCard.id, uri: tempCard.ownerUri }).catch(() => null);
            }
            if (cardDef && Array.isArray(cardDef.args)) {
              const schemaHint = cardDef.args.map(a => `${a.name} (type: ${a.type}${a.required === false ? ', optional' : ', required'})`).join(', ');
              const enrichedMessage = `${error.message}. Expected args for this card: { ${schemaHint} }. Current args sent: ${JSON.stringify(offendingCard.args)}. Fix this card and retry.`;
              return { success: false, error: enrichedMessage };
            }
          } catch (enrichErr) {
            this.homey.error('[FlowManager:manageFlow] Error enriching validation message:', enrichErr);
          }
        }
      }

      return { success: false, error: error.message };
    }
  }

  /**
   * Creates, updates, deletes, duplicates, or restores an Advanced Flow in Homey Pro.
   * Enforces deterministic `[AI:LOCK]` and `[AI:NO-DELETE]` note guard-rails, respects the
   * `gemini_auto_document_flows` setting for AI-generated notes, validates cards on both
   * create and update, and removes dangling graph edges on node deletion.
   *
   * @public
   * @param {Object} args - Arguments forwarded from the MCP tool call.
   * @param {('create'|'update'|'delete'|'duplicate'|'restore')} args.action - Operation to execute (mandatory).
   * @param {string} [args.name] - Flow name.
   * @param {string} [args.flowId] - Existing Advanced Flow UUID.
   * @param {string} [args.flowName] - Existing Advanced Flow name (case-insensitive).
   * @param {Array<Object>|Object} [args.cards] - Array (or legacy map) of card nodes.
   * @param {boolean} [args.enabled] - Whether the flow is enabled.
   * @param {?string} [args.folder] - Optional target folder name, hierarchical path, UUID, or empty/null for root.
   * @returns {Promise<Object>} Result with `success`, `flow`, and `message`.
   * @example
   * const res = await flowManager.manageAdvancedFlow({ action: 'duplicate', flowName: 'Night', name: 'Holiday Night' });
   */
  async manageAdvancedFlow(args) {
    let { action, name, flowId, flowName, cards, enabled, folder } = args || {};

    if (!action) {
      return { success: false, error: "Missing required parameter 'action'. Must be 'create', 'update', 'delete', 'duplicate', or 'restore'." };
    }

    if (Array.isArray(cards)) {
      const cardsMap = {};
      for (const card of cards) {
        if (card && typeof card === 'object') {
          const uuid = card.uuid || `card_${Math.random().toString(36).substring(2, 11)}`;
          const cardCopy = { ...card };
          delete cardCopy.uuid;
          cardsMap[uuid] = cardCopy;
        }
      }
      cards = cardsMap;
    }

    if (cards && typeof cards === 'object') {
      for (const key of Object.keys(cards)) {
        const card = cards[key];
        if (!card || typeof card !== 'object') {
          delete cards[key];
          continue;
        }

        delete card.x;
        delete card.y;

        if (card.type === 'note') {
          delete card.id;
          delete card.ownerUri;
          delete card.args;
          card.value = typeof card.value === 'string' ? card.value : String(card.value ?? '');
          const normalizedColor = typeof card.color === 'string' ? card.color.trim().toLowerCase() : '';
          if (normalizedColor && VALID_NOTE_COLORS.has(normalizedColor)) {
            card.color = normalizedColor;
          } else {
            card.color = /^\[AI(?::|\])/i.test(card.value.trim()) ? 'blue' : 'yellow';
          }
          continue;
        }

        if (card.type === 'any' || card.type === 'all' || card.type === 'start' || card.type === 'delay') {
          if (card.type === 'delay') {
            await this._normalizeCardArgs(card, 'manageAdvancedFlow');
          } else {
            delete card.args;
          }
          delete card.id;
          delete card.ownerUri;
          continue;
        }

        await this._normalizeCardArgs(card, 'manageAdvancedFlow');
        this._ensureCardUri(card);
      }
    }

    try {
      await this.adapter.initialize();

      const _resolveAdvancedFlow = async (id, nameHint) => {
        const advancedFlows = await this.adapter.api.flow.getAdvancedFlows();
        if (id) {
          const f = advancedFlows[id];
          if (!f) return { error: `Advanced Flow with id "${id}" not found.` };
          return { flow: f };
        }
        if (!nameHint) return { error: "Provide 'flowId' or 'flowName' to identify the flow." };
        const f = Object.values(advancedFlows).find(fl => fl.name.toLowerCase() === nameHint.toLowerCase());
        if (!f) {
          const standardFlows = await this.adapter.api.flow.getFlows();
          const std = Object.values(standardFlows).find(fl => fl.name.toLowerCase() === nameHint.toLowerCase());
          if (std) return { error: `"${nameHint}" is a Standard Flow. Standard Flows cannot be modified via manage_advanced_flow.` };
          return { error: `Advanced Flow "${nameHint}" not found. Call discover_flows to see available flows.` };
        }
        return { flow: f };
      };

      let resolvedFolderId;
      if (folder !== undefined) {
        const foldersMap = await this._getFoldersMap();
        const folderResolution = this._resolveFolderId(folder, foldersMap);
        if (folderResolution.error) {
          return { success: false, error: folderResolution.error };
        }
        resolvedFolderId = folderResolution.folderId;
      }

      const autoDocEnabled = this._isAutoDocNotesEnabled();

      if (action === 'create') {
        if (!name) return { success: false, error: "Missing required parameter 'name' for action='create'." };
        if (!cards || Object.keys(cards).length === 0) {
          return { success: false, error: "Missing required parameter 'cards' for action='create'. Must contain at least one node." };
        }

        for (const [uuid, card] of Object.entries(cards)) {
          delete card.action;
          if (!autoDocEnabled && card.type === 'note') {
            this.homey.log(`[FlowManager:manageAdvancedFlow] Stripped AI note card "${uuid}" because gemini_auto_document_flows is disabled.`);
            delete cards[uuid];
          }
        }

        if (Object.keys(cards).length === 0) {
          return { success: false, error: "Missing functional cards for action='create'." };
        }

        const finalizedCards = this._applyAdvancedFlowAutoLayout(cards);

        const validationIssues = await this._validateAdvancedFlowCards(finalizedCards, 'manageAdvancedFlow:create');
        if (validationIssues.length > 0) {
          const issueDetails = validationIssues.map(v => {
            const schemaHint = v.requiredArgs.map(a => `${a.name} (${a.type})`).join(', ');
            const missing = v.missingArgs.map(a => `${a.name} (${a.type})`).join(', ');
            return `Card "${v.cardId}" [key: ${v.cardKey}]: missing required args [${missing}]. Full schema: { ${schemaHint} }`;
          }).join('\n');
          this.homey.log(`[FlowManager:manageAdvancedFlow] Pre-execution validation failed:\n${issueDetails}`);
          return {
            success: false,
            error: `Cannot create Advanced Flow: one or more cards have missing required arguments. Fix all issues and retry in a single call:\n${issueDetails}`
          };
        }

        const advancedflow = {
          name,
          enabled: enabled !== undefined ? Boolean(enabled) : true,
          cards: finalizedCards
        };
        if (resolvedFolderId !== undefined) {
          advancedflow.folder = resolvedFolderId;
        }

        this.homey.log(`[FlowManager:manageAdvancedFlow] Creating advanced flow: ${name}`);

        const base64Str = Buffer.from(JSON.stringify(advancedflow)).toString('base64');
        const code = `return await Homey.flow.createAdvancedFlow({ advancedflow: JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")) });`;

        const created = await this._executeHomeyScript(code);
        return {
          success: true,
          flow: { id: created.id, name: created.name, enabled: created.enabled, folder: created.folder || null },
          message: `Advanced Flow "${created.name}" created successfully (id: ${created.id})`
        };
      }

      if (action === 'update') {
        const { flow, error: resolveError } = await _resolveAdvancedFlow(flowId, flowName);
        if (resolveError) return { success: false, error: resolveError };
        this._assertValidUuid(flow.id, 'flow.id');

        const directives = this._extractFlowNoteDirectives(flow);
        if (directives.locked) {
          this.homey.log(`[FlowManager:manageAdvancedFlow] Blocked update on locked flow "${flow.name}" (id=${flow.id})`);
          return {
            success: false,
            locked: true,
            error: `Cannot update Advanced Flow "${flow.name}": it is protected by an [AI:LOCK] note on its canvas. Inform the user that they must remove the [AI:LOCK] note manually in Homey first.`
          };
        }

        const updates = {};
        if (name !== undefined) updates.name = name;
        if (enabled !== undefined) updates.enabled = Boolean(enabled);
        if (resolvedFolderId !== undefined) updates.folder = resolvedFolderId;

        if (cards !== undefined) {
          const mergedCards = JSON.parse(JSON.stringify(flow.cards || {}));
          const deletedUuids = new Set();
          const cardsToValidate = {};

          for (const [uuid, cardNode] of Object.entries(cards)) {
            const cardAction = cardNode.action || (mergedCards[uuid] ? 'update' : 'create');
            delete cardNode.action;

            if (cardNode.type === 'note' && !autoDocEnabled) {
              if (cardAction === 'create' || !mergedCards[uuid]) {
                this.homey.log(`[FlowManager:manageAdvancedFlow] Ignored new AI note card "${uuid}" because gemini_auto_document_flows is disabled.`);
                continue;
              }
            }

            if (cardAction === 'delete') {
              delete mergedCards[uuid];
              deletedUuids.add(uuid);
            } else if (cardAction === 'update') {
              if (mergedCards[uuid]) {
                const existingArgs = mergedCards[uuid].args || {};
                const newArgs = cardNode.args || {};
                mergedCards[uuid] = {
                  ...mergedCards[uuid],
                  ...cardNode,
                  ...(mergedCards[uuid].type === 'note' || cardNode.type === 'note'
                    ? {}
                    : { args: { ...existingArgs, ...newArgs } })
                };
              } else {
                mergedCards[uuid] = cardNode;
              }
              cardsToValidate[uuid] = mergedCards[uuid];
            } else if (cardAction === 'create') {
              mergedCards[uuid] = cardNode;
              cardsToValidate[uuid] = mergedCards[uuid];
            }
          }

          if (deletedUuids.size > 0) {
            this._cleanupDanglingReferences(mergedCards, deletedUuids);
          }

          if (Object.keys(cardsToValidate).length > 0) {
            const validationIssues = await this._validateAdvancedFlowCards(cardsToValidate, 'manageAdvancedFlow:update');
            if (validationIssues.length > 0) {
              const issueDetails = validationIssues.map(v => {
                const schemaHint = v.requiredArgs.map(a => `${a.name} (${a.type})`).join(', ');
                const missing = v.missingArgs.map(a => `${a.name} (${a.type})`).join(', ');
                return `Card "${v.cardId}" [key: ${v.cardKey}]: missing required args [${missing}]. Full schema: { ${schemaHint} }`;
              }).join('\n');
              this.homey.log(`[FlowManager:manageAdvancedFlow] Pre-execution update validation failed:\n${issueDetails}`);
              return {
                success: false,
                error: `Cannot update Advanced Flow: one or more cards have missing required arguments. Fix all issues and retry in a single call:\n${issueDetails}`
              };
            }
          }

          const finalizedCards = this._applyAdvancedFlowAutoLayout(mergedCards);
          updates.cards = finalizedCards;
        }

        await this._writeBackup(flow.id, flow, 'advanced');

        this.homey.log(`[FlowManager:manageAdvancedFlow] Updating advanced flow id=${flow.id} with keys: ${Object.keys(updates).join(', ')}`);
        const updatedFlowObj = { ...flow, ...updates };

        const base64Str = Buffer.from(JSON.stringify(updatedFlowObj)).toString('base64');
        const code = `return await Homey.flow.updateAdvancedFlow({ id: ${JSON.stringify(flow.id)}, advancedflow: JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")) });`;

        const updated = await this._executeHomeyScript(code);
        return {
          success: true,
          flow: { id: updated.id, name: updated.name, enabled: updated.enabled, folder: updated.folder || null },
          message: `Advanced Flow "${updated.name}" updated successfully`
        };
      }

      if (action === 'duplicate') {
        const { flow, error: resolveError } = await _resolveAdvancedFlow(flowId, flowName);
        if (resolveError) return { success: false, error: resolveError };

        const duplicatedFlowObj = {
          name: name || `${flow.name} (Copy)`,
          enabled: enabled !== undefined ? Boolean(enabled) : (flow.enabled !== false),
          cards: JSON.parse(JSON.stringify(flow.cards || {}))
        };

        const targetFolder = resolvedFolderId !== undefined ? resolvedFolderId : (flow.folder || null);
        if (targetFolder) {
          duplicatedFlowObj.folder = targetFolder;
        }

        this.homey.log(`[FlowManager:manageAdvancedFlow] Duplicating advanced flow "${flow.name}" (id=${flow.id}) as "${duplicatedFlowObj.name}"`);
        const base64Str = Buffer.from(JSON.stringify(duplicatedFlowObj)).toString('base64');
        const code = `return await Homey.flow.createAdvancedFlow({ advancedflow: JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")) });`;

        const created = await this._executeHomeyScript(code);
        return {
          success: true,
          flow: { id: created.id, name: created.name, enabled: created.enabled, folder: created.folder || null },
          duplicatedFrom: { id: flow.id, name: flow.name },
          message: `Advanced Flow "${flow.name}" duplicated successfully as "${created.name}" (id: ${created.id})`
        };
      }

      if (action === 'delete') {
        const { flow, error: resolveError } = await _resolveAdvancedFlow(flowId, flowName);
        if (resolveError) return { success: false, error: resolveError };
        this._assertValidUuid(flow.id, 'flow.id');

        const directives = this._extractFlowNoteDirectives(flow);
        if (directives.locked) {
          this.homey.log(`[FlowManager:manageAdvancedFlow] Blocked delete on locked flow "${flow.name}" (id=${flow.id})`);
          return {
            success: false,
            locked: true,
            error: `Cannot delete Advanced Flow "${flow.name}": it is protected by an [AI:LOCK] note on its canvas. Inform the user that they must remove the [AI:LOCK] note manually in Homey first.`
          };
        }
        if (directives.noDelete) {
          this.homey.log(`[FlowManager:manageAdvancedFlow] Blocked delete on protected flow "${flow.name}" (id=${flow.id})`);
          return {
            success: false,
            protected: true,
            error: `Cannot delete Advanced Flow "${flow.name}": it is protected by an [AI:NO-DELETE] note on its canvas.`
          };
        }

        await this._writeBackup(flow.id, flow, 'advanced');

        this.homey.log(`[FlowManager:manageAdvancedFlow] Deleting advanced flow: ${flow.name} (id=${flow.id})`);
        await this._executeHomeyScript(`return await Homey.flow.deleteAdvancedFlow({ id: ${JSON.stringify(flow.id)} });`);
        return {
          success: true,
          flow: { id: flow.id, name: flow.name },
          message: `Advanced Flow "${flow.name}" deleted successfully`
        };
      }

      if (action === 'restore') {
        if (!flowId && !flowName) return { success: false, error: "Missing required parameter: 'flowId' or 'flowName' to restore." };
        
        let backupData = null;
        let originalId = flowId;
        
        if (flowId) {
          const backup = await this._readBackup(flowId);
          if (backup) {
            backupData = backup;
          } else if (flowName) {
            const res = await this._findBackupByName(flowName);
            if (res) {
              backupData = res.backup;
              originalId = res.originalId;
            }
          }
        } else if (flowName) {
          const res = await this._findBackupByName(flowName);
          if (res) {
            backupData = res.backup;
            originalId = res.originalId;
          }
        }

        if (!backupData) {
          return { success: false, error: `No backup found for flow ${flowId || flowName}.` };
        }

        if (backupData.type !== 'advanced') {
          return { success: false, error: `Backup is of type ${backupData.type}. Please use manage_flow to restore this flow.` };
        }

        const flowToRestore = backupData.flow;
        const advancedFlows = await this.adapter.api.flow.getAdvancedFlows();
        const existingFlow = originalId ? advancedFlows[originalId] : null;
        const exists = Boolean(existingFlow);

        if (exists) {
          const existingDirectives = this._extractFlowNoteDirectives(existingFlow);
          if (existingDirectives.locked) {
            this.homey.log(`[FlowManager:manageAdvancedFlow] Blocked restore overwrite on locked flow "${existingFlow.name}" (id=${originalId})`);
            return {
              success: false,
              locked: true,
              error: `Cannot restore over Advanced Flow "${existingFlow.name}": it is currently protected by an [AI:LOCK] note on its canvas.`
            };
          }
        }

        const base64Str = Buffer.from(JSON.stringify(flowToRestore)).toString('base64');
        let restoredFlow;

        if (exists) {
          this._assertValidUuid(originalId, 'originalId');
          this.homey.log(`[FlowManager:manageAdvancedFlow] Restoring existing advanced flow id=${originalId}`);
          const code = `return await Homey.flow.updateAdvancedFlow({ id: ${JSON.stringify(originalId)}, advancedflow: JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")) });`;
          restoredFlow = await this._executeHomeyScript(code);
        } else {
          this.homey.log(`[FlowManager:manageAdvancedFlow] Recreating deleted advanced flow name="${flowToRestore.name}"`);
          const code = `return await Homey.flow.createAdvancedFlow({ advancedflow: JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")) });`;
          restoredFlow = await this._executeHomeyScript(code);
          
          await this._writeBackup(restoredFlow.id, restoredFlow, 'advanced');
          await this._deleteBackupFile(originalId);
        }

        return {
          success: true,
          flow: { id: restoredFlow.id, name: restoredFlow.name, enabled: restoredFlow.enabled },
          message: `Advanced Flow "${restoredFlow.name}" restored successfully`
        };
      }

      return { success: false, error: `Unknown action '${action}'. Must be 'create', 'update', 'delete', 'duplicate', or 'restore'.` };

    } catch (error) {
      this.homey.error('[FlowManager:manageAdvancedFlow] Error:', error);

      const missingArgMatch = error.message && error.message.match(/Missing argument '([^']+)' for card '([^']+)'/);
      if (missingArgMatch && cards && typeof cards === 'object') {
        const cardId = missingArgMatch[2];
        const offendingCard = Object.values(cards).find(c => c && c.id === cardId);
        if (offendingCard) {
          try {
            this._ensureCardUri(offendingCard);
            const cardType = offendingCard.type || 'action';
            let cardDef = null;
            if (cardType === 'trigger') {
              cardDef = await this.adapter.api.flow.getFlowCardTrigger({ id: offendingCard.id, uri: offendingCard.ownerUri }).catch(() => null);
            } else if (cardType === 'condition') {
              cardDef = await this.adapter.api.flow.getFlowCardCondition({ id: offendingCard.id, uri: offendingCard.ownerUri }).catch(() => null);
            } else {
              cardDef = await this.adapter.api.flow.getFlowCardAction({ id: offendingCard.id, uri: offendingCard.ownerUri }).catch(() => null);
            }
            if (cardDef && Array.isArray(cardDef.args)) {
              const schemaHint = cardDef.args.map(a => `${a.name} (type: ${a.type}${a.required === false ? ', optional' : ', required'})`).join(', ');
              const enrichedMessage = `${error.message}. Expected args for this card: { ${schemaHint} }. Current args sent: ${JSON.stringify(offendingCard.args)}. Fix this card and retry.`;
              return { success: false, error: enrichedMessage };
            }
          } catch (enrichErr) {
            this.homey.error('[FlowManager:manageAdvancedFlow] Error enriching validation message:', enrichErr);
          }
        }
      }

      return { success: false, error: error.message };
    }
  }

  /**
   * Retrieves the complete internal structure of a Homey Flow (Standard or Advanced),
   * enriched with card health diagnostics, graph topology connections, folder metadata,
   * and parsed AI directives from Advanced Flow notes.
   *
   * @public
   * @param {string} [flowId] - Unique UUID of the flow. Optional if flowName is provided.
   * @param {string} [flowName] - Exact name of the flow (case-insensitive). Optional if flowId is provided.
   * @returns {Promise<Object>} Details of the flow with cleaned cards, topology, notes, and health parameters.
   * @example
   * const flowDetails = await flowManager.discoverFlowDetails('71f86318-107b-4c07-a766-e5094bd3440b');
   * // returns { success: true, type: 'advanced', flow: { ... } }
   */
  async discoverFlowDetails(flowId, flowName) {
    if (!flowId && !flowName) {
      return { success: false, error: "Provide either 'flowId' or 'flowName' to retrieve flow details." };
    }

    try {
      await this.adapter.initialize();

      const [standardFlows, advancedFlows, devices, apps, foldersMap] = await Promise.all([
        this.adapter.api.flow.getFlows(),
        this.adapter.api.flow.getAdvancedFlows(),
        this.adapter.api.devices.getDevices().catch(() => ({})),
        this.adapter.api.apps.getApps().catch(() => ({})),
        this._getFoldersMap()
      ]);

      let flow = null;
      let flowType = 'standard';

      if (flowId) {
        flow = standardFlows[flowId];
        if (!flow) {
          flow = advancedFlows[flowId];
          if (flow) flowType = 'advanced';
        }
      } else {
        flow = Object.values(standardFlows).find(f => f.name.toLowerCase() === flowName.toLowerCase());
        if (!flow) {
          flow = Object.values(advancedFlows).find(f => f.name.toLowerCase() === flowName.toLowerCase());
          if (flow) flowType = 'advanced';
        }
      }

      if (!flow) {
        const allNames = [
          ...Object.values(standardFlows).map(f => f.name),
          ...Object.values(advancedFlows).map(f => f.name)
        ];
        const suggestion = this._suggestDeviceClass(flowId || flowName, allNames);
        return {
          success: false,
          error: `Flow not found.${suggestion ? ` Did you mean "${suggestion}"?` : ''} Use discover_flows to obtain a valid flow ID or name.`,
          suggestion: suggestion || null
        };
      }

      this.homey.log(`[FlowManager:discoverFlowDetails] Inspecting ${flowType} flow: ${flow.name} (id=${flow.id})`);

      const folderInfo = flow.folder ? foldersMap[flow.folder] : null;
      const cleaned = flowType === 'standard'
        ? this._cleanStandardFlow(flow, devices, apps)
        : this._cleanAdvancedFlow(flow, devices, apps);

      cleaned.folder = flow.folder || null;
      cleaned.folderName = folderInfo ? folderInfo.path : null;
      cleaned.triggerable = Boolean(flow.triggerable);

      if (flowType === 'advanced') {
        const directives = this._extractFlowNoteDirectives(flow);
        if (directives.notes.length > 0 || directives.locked || directives.noDelete || directives.description || directives.rules.length > 0 || directives.audits.length > 0) {
          cleaned.aiDirectives = {
            locked: directives.locked,
            noDelete: directives.noDelete,
            description: directives.description,
            rules: directives.rules,
            audits: directives.audits
          };
        }
      }

      return {
        success: true,
        type: flowType,
        flow: cleaned,
        message: `Successfully retrieved details for ${flowType} Flow "${flow.name}"`
      };

    } catch (error) {
      this.homey.error('[FlowManager:discoverFlowDetails] Error:', error);
      return { success: false, error: error.message };
    }
  }

  // --- Private Methods ---

  /**
   * Ensures a HomeyScript proxy script exists and returns its ID.
   *
   * @private
   * @returns {Promise<{scriptId: string}>} Script ID.
   */
  async _ensureHomeyScriptProxy() {
    await this.adapter.initialize();

    if (!this._homeyScriptProxyId) {
      try {
        const response = await fetch(`${this.adapter._localUrl}/api/app/com.athom.homeyscript/script`, {
          method: 'GET',
          headers: { 'Authorization': `Bearer ${this.adapter._sessionToken}`, 'Content-Type': 'application/json' },
        });

        if (!response.ok) {
          if (response.status === 404) {
            throw new Error('HomeyScript app is NOT installed. Please tell the user that HomeyScript must be installed from the Homey App Store to enable flow triggering and advanced device actions.');
          }
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        const scripts = await response.json();
        const existing = Object.values(scripts).find(s => s.name === 'GeminiAI-FlowTrigger');
        if (existing) {
          this._homeyScriptProxyId = existing.id;
          this.homey.log('[FlowManager] Found existing HomeyScript proxy:', this._homeyScriptProxyId);
        }
      } catch (e) {
        if (e.message.includes('HomeyScript app is NOT installed')) throw e;
        this.homey.log('[FlowManager] Could not list HomeyScript scripts:', e.message);
      }

      if (!this._homeyScriptProxyId) {
        try {
          const response = await fetch(`${this.adapter._localUrl}/api/app/com.athom.homeyscript/script`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${this.adapter._sessionToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: 'GeminiAI-FlowTrigger',
              code: '// Flow trigger proxy for GeminiAI app\n// Do not delete — used by com.dimapp.geminiai\n',
            }),
          });

          if (!response.ok) {
            if (response.status === 404) {
              throw new Error('HomeyScript app is NOT installed. Please tell the user that HomeyScript must be installed from the Homey App Store to enable flow triggering and advanced device actions.');
            }
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
          }

          const newScript = await response.json();
          this._homeyScriptProxyId = newScript.id;
          this.homey.log('[FlowManager] Created HomeyScript proxy:', this._homeyScriptProxyId);
        } catch (e) {
          if (e.message.includes('HomeyScript app is NOT installed')) throw e;
          throw new Error(`Failed to create HomeyScript proxy script: ${e.message}`);
        }
      }
    }

    return { scriptId: this._homeyScriptProxyId };
  }

  /**
   * Triggers a flow via the HomeyScript proxy using strict UUID validation and Base64 payload encoding.
   *
   * @private
   * @param {string} flowId - The flow UUID (mandatory).
   * @param {('standard'|'advanced')} flowType - Flow type.
   * @param {Object} [args={}] - Optional flow arguments.
   * @returns {Promise<void>}
   */
  async _triggerFlowViaHomeyScript(flowId, flowType, args = {}) {
    this._assertValidUuid(flowId, 'flowId');
    const method = flowType === 'advanced' ? 'triggerAdvancedFlow' : 'triggerFlow';
    const payload = {
      id: flowId,
      args: args && Object.keys(args).length > 0 ? args : null
    };
    const base64Str = Buffer.from(JSON.stringify(payload)).toString('base64');
    const code = `const p = JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")); await Homey.flow.${method}({ id: p.id }, p.args);`;

    this.homey.log(`[FlowManager:_triggerFlowViaHomeyScript] Executing ${method} for id=${flowId}`);
    await this._executeHomeyScript(code);
  }

  /**
   * Executes a device, app, or system action card via the HomeyScript proxy using Base64 payload encoding.
   *
   * @private
   * @param {string} cardId - The action card ID (mandatory).
   * @param {string} ownerUri - Target owner URI (mandatory).
   * @param {Object} [args={}] - Action arguments.
   * @returns {Promise<*>} Result returned by `Homey.flow.runFlowCardAction`.
   */
  async _runActionCardViaHomeyScript(cardId, ownerUri, args = {}) {
    const payload = {
      id: cardId,
      uri: ownerUri,
      args: args && typeof args === 'object' ? args : {}
    };
    const base64Str = Buffer.from(JSON.stringify(payload)).toString('base64');
    const code = `const p = JSON.parse(Buffer.from("${base64Str}", "base64").toString("utf8")); return await Homey.flow.runFlowCardAction({ id: p.id, uri: p.uri, args: p.args });`;

    this.homey.log(`[FlowManager:_runActionCardViaHomeyScript] Executing action via HomeyScript: ${cardId} (uri=${ownerUri})`);
    return await this._executeHomeyScript(code);
  }

  /**
   * Fetches the device image.
   *
   * @private
   * @param {string} deviceId - Device UUID.
   * @returns {Promise<Object|null>} Image data.
   */
  async _fetchDeviceImage(deviceId) {
    try {
      await this.adapter.initialize();
      const devices = await this.adapter.api.devices.getDevices();
      const device = Object.values(devices).find(d => d.id === deviceId);

      if (!device) throw new Error(`Device ${deviceId} not found`);
      if (!device.images || device.images.length === 0) {
        this.homey.log(`[FlowManager] Device has no images array or empty`);
        return null;
      }

      const response = await fetch(`${this.adapter._localUrl}/api/manager/images/image`, {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${this.adapter._sessionToken}`, 'Content-Type': 'application/json' },
      });

      if (!response.ok) throw new Error(`Failed to fetch images: HTTP ${response.status}`);

      const allImages = await response.json();
      const deviceImageIds = device.images
        .filter(img => img.imageObj && img.imageObj.id)
        .map(img => img.imageObj.id);

      const deviceImages = Object.values(allImages).filter(img => deviceImageIds.includes(img.id));

      if (deviceImages.length === 0) {
        this.homey.log(`[FlowManager] No matching images found after filtering`);
        return null;
      }

      const latestImage = deviceImages.sort((a, b) => new Date(b.lastUpdated) - new Date(a.lastUpdated))[0];
      return await this._downloadImageByUrl(latestImage.url, latestImage.id, latestImage.lastUpdated);

    } catch (error) {
      this.homey.error(`[FlowManager] Error fetching device image:`, error);
      return null;
    }
  }

  /**
   * Downloads an image from a Homey image endpoint URL and encodes it as base64.
   *
   * @private
   * @param {string} imageUrl - Relative Homey API image path (e.g. `/api/image/<uuid>`) or absolute URL.
   * @param {?string} [imageId=null] - Optional image identifier metadata.
   * @param {?(string|number)} [lastUpdated=null] - Optional image timestamp metadata.
   * @returns {Promise<?{ imageBase64: string, mimeType: string, imageId: ?string, lastUpdated: ?(string|number) }>}
   *   Encoded image payload or `null` if download/validation fails.
   * @example
   * const data = await this._downloadImageByUrl('/api/image/abc-123', 'abc-123', 1796739976145);
   */
  async _downloadImageByUrl(imageUrl, imageId = null, lastUpdated = null) {
    try {
      if (!imageUrl || typeof imageUrl !== 'string') {
        return null;
      }

      await this.adapter.initialize();
      const isRelative = imageUrl.startsWith('/');
      const targetUrl = isRelative ? `${this.adapter._localUrl}${imageUrl}` : imageUrl;
      const headers = isRelative ? { 'Authorization': `Bearer ${this.adapter._sessionToken}` } : {};

      const imageResponse = await fetch(targetUrl, {
        method: 'GET',
        headers
      });

      if (!imageResponse.ok) {
        throw new Error(`Failed to download image: HTTP ${imageResponse.status}`);
      }

      const imageBuffer = await imageResponse.arrayBuffer();
      const bufferSize = imageBuffer.byteLength;

      const MAX_IMAGE_SIZE = 4 * 1024 * 1024;
      if (bufferSize > MAX_IMAGE_SIZE) {
        throw new Error(`Image too large: ${(bufferSize / 1024 / 1024).toFixed(2)} MB (max 4MB)`);
      }

      const imageBase64 = Buffer.from(imageBuffer).toString('base64');
      const mimeType = imageResponse.headers.get('content-type') || 'image/jpeg';

      this.homey.log(`[FlowManager:_downloadImageByUrl] Fetched image ${imageId || imageUrl}: ${(bufferSize / 1024).toFixed(2)} KB, type: ${mimeType}`);

      return { imageBase64, mimeType, imageId, lastUpdated };
    } catch (error) {
      this.homey.error('[FlowManager:_downloadImageByUrl] Error downloading image:', error.message || error);
      return null;
    }
  }

  /**
   * Resolves a device by ID or name.
   *
   * @private
   * @param {string} deviceName - Device name.
   * @param {string} deviceId - Device UUID.
   * @returns {Promise<Object>} Device response.
   */
  async _resolveDevice(deviceName, deviceId) {
    const devices = await this.adapter.api.devices.getDevices();
    const zones = await this.adapter.api.zones.getZones();
    const deviceList = Object.values(devices);

    if (deviceId) {
      const device = deviceList.find(d => d.id === deviceId);
      if (!device) {
        throw new Error(`Device with ID "${deviceId}" not found.`);
      }
      return { success: true, device };
    }

    if (!deviceName) {
      throw new Error("Missing required parameter: provide 'deviceName' or 'deviceId'.");
    }

    const matches = deviceList.filter(d => d.name.toLowerCase() === deviceName.toLowerCase());

    if (matches.length === 0) {
      const err = new Error(`Device "${deviceName}" not found.`);
      err.notFound = true;
      throw err;
    }

    if (matches.length > 1) {
      const err = new Error(`Multiple devices named "${deviceName}" found.`);
      err.ambiguous = true;
      err.matches = matches.map(d => ({
        name: d.name,
        id: d.id,
        zone: d.zone && zones[d.zone] ? zones[d.zone].name : 'Unknown'
      }));
      throw err;
    }

    return { success: true, device: matches[0] };
  }

  /**
   * Returns child zone IDs recursively.
   *
   * @private
   * @param {string} rootZoneId - Parent ID.
   * @param {Object} zones - Zones map.
   * @returns {string[]} IDs list.
   */
  _getAllChildZoneIds(rootZoneId, zones) {
    const ids = [rootZoneId];
    const children = Object.values(zones).filter(z => z.parent === rootZoneId);
    for (const child of children) {
      ids.push(...this._getAllChildZoneIds(child.id, zones));
    }
    return ids;
  }

  /**
   * Suggests closest device class.
   *
   * @private
   * @param {string} input - Term.
   * @param {string[]} available - Available terms.
   * @returns {string|null} Suggestion.
   */
  _suggestDeviceClass(input, available) {
    if (!input || !available || available.length === 0) return null;
    const inputLower = input.toLowerCase();

    const exact = available.find(cls => cls.toLowerCase() === inputLower);
    if (exact) return exact;

    const partial = available.find(cls =>
      cls.toLowerCase().includes(inputLower) || inputLower.includes(cls.toLowerCase())
    );
    return partial || null;
  }

  /**
   * Suggests capability.
   *
   * @private
   * @param {string} input - Capability term.
   * @param {string[]} available - Available capabilities.
   * @returns {string|null} Suggestion.
   */
  _suggestCapability(input, available) {
    if (!input || !available || available.length === 0) return null;
    const inputLower = input.toLowerCase();

    let match = available.find(cap => cap.toLowerCase().includes(inputLower));
    if (match) return match;

    match = available.find(cap => inputLower.includes(cap.toLowerCase()));
    if (match) return match;

    let minDistance = Infinity;
    let suggestion = null;
    for (const cap of available) {
      const distance = this._levenshteinDistance(inputLower, cap.toLowerCase());
      if (distance < minDistance && distance <= 3) {
        minDistance = distance;
        suggestion = cap;
      }
    }
    return suggestion;
  }

  /**
   * Calculates Levenshtein distance.
   *
   * @private
   * @param {string} a - String a.
   * @param {string} b - String b.
   * @returns {number} Distance.
   */
  _levenshteinDistance(a, b) {
    const matrix = [];
    for (let i = 0; i <= b.length; i++) matrix[i] = [i];
    for (let j = 0; j <= a.length; j++) matrix[0][j] = j;

    for (let i = 1; i <= b.length; i++) {
      for (let j = 1; j <= a.length; j++) {
        if (b.charAt(i - 1) === a.charAt(j - 1)) {
          matrix[i][j] = matrix[i - 1][j - 1];
        } else {
          matrix[i][j] = Math.min(
            matrix[i - 1][j - 1] + 1,
            matrix[i][j - 1] + 1,
            matrix[i - 1][j] + 1
          );
        }
      }
    }
    return matrix[b.length][a.length];
  }

  /**
   * Ensures missing card URIs are reconstructed.
   *
   * @private
   * @param {Object} card - Card object.
   * @returns {void}
   */
  _ensureCardUri(card) {
    if (!card || !card.id || typeof card.id !== 'string') return;
    if (card.ownerUri && typeof card.ownerUri === 'string' && card.ownerUri.trim().length > 0) return;

    const parts = card.id.split(':');
    if (parts.length > 1) {
      card.ownerUri = parts.slice(0, -1).join(':');
      this.homey.log(`[_ensureCardUri] Reconstructed missing ownerUri: "${card.ownerUri}" from card.id: "${card.id}"`);
    }
  }

  /**
   * Infers argument key based on card ID.
   *
   * @private
   * @param {string} cardId - Card ID.
   * @returns {string} Key name.
   */
  _inferFirstArgKey(cardId) {
    if (!cardId || typeof cardId !== 'string') return 'text';

    const id = cardId.toLowerCase();

    if (id.includes('echo-speak') || id.includes('echo_speak') || id.includes('say')) return 'message';
    if (id.includes('alexa-command') || id.endsWith(':command') || id.includes('alexa_command')) return 'command';
    if (id.includes('speak') && !id.includes('echo')) return 'message';
    if (id.includes('tts') || id.includes('text_to_speech')) return 'text';
    if (id.includes('com.dimapp.geminiai')) return 'prompt';
    if (id.includes('notification')) return 'text';
    if (id.includes('time_exactly') || id.includes('cron:time')) return 'time';
    if (id.includes('logic') && id.includes('set')) return 'value';

    return 'text';
  }

  /**
   * Normalizes card arguments dynamically.
   *
   * @private
   * @param {Object} card - Card object.
   * @param {string} contextLabel - Logging label.
   * @returns {Promise<void>}
   */
  async _normalizeCardArgs(card, contextLabel) {
    if (!card) return;
    if (card.args === null) {
      card.args = {};
    }
    if (card.args === undefined) return;

    if (typeof card.args === 'string') {
      const parsed = this._safeParseJsonArgs(card.args);
      if (parsed) {
        card.args = parsed;
        this.homey.log(`[FlowManager:${contextLabel}] Card (${card.id}): parsed stringified args into object.`);
      } else {
        const argKey = this._inferFirstArgKey(card.id);
        this.homey.log(`[FlowManager:${contextLabel}] Card (${card.id}): args string is non-parseable. Wrapping as { ${argKey}: "..." }.`);
        card.args = { [argKey]: card.args };
      }
    }

    if (Array.isArray(card.args)) {
      if (card.args.length === 1 && typeof card.args[0] === 'object' && card.args[0] !== null && !Array.isArray(card.args[0])) {
        this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): args was a single-object array. Extracting object.`);
        card.args = card.args[0];
      } else {
        const argKey = this._inferFirstArgKey(card.id);
        const value = card.args.length > 0 ? card.args[0] : null;
        this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): args was an array ${JSON.stringify(card.args)}. Inferring key="${argKey}", reconstructing.`);
        card.args = value !== null ? { [argKey]: value } : {};
      }
    }

    if (card.args && typeof card.args === 'object' && !Array.isArray(card.args)) {
      try {
        await this.adapter.initialize();
        this._ensureCardUri(card);
        const cardType = card.type || 'action';
        let cardDef = null;

        if (cardType === 'trigger') {
          cardDef = await this.adapter.api.flow.getFlowCardTrigger({ id: card.id, uri: card.ownerUri }).catch(() => null);
        } else if (cardType === 'condition') {
          cardDef = await this.adapter.api.flow.getFlowCardCondition({ id: card.id, uri: card.ownerUri }).catch(() => null);
        } else {
          cardDef = await this.adapter.api.flow.getFlowCardAction({ id: card.id, uri: card.ownerUri }).catch(() => null);
        }

        if (cardDef && Array.isArray(cardDef.args)) {
          for (const argDef of cardDef.args) {
            const argName = argDef.name;
            const argType = argDef.type;
            const rawVal = card.args[argName];

            if (rawVal === undefined) continue;

            switch (argType) {
              case 'text':
              case 'date':
              case 'time':
              case 'color': {
                if (typeof rawVal !== 'string') {
                  const coerced = String(rawVal);
                  this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): arg "${argName}" type="${argType}" coerced ${JSON.stringify(rawVal)} -> "${coerced}".`);
                  card.args[argName] = coerced;
                }
                break;
              }

              case 'number': {
                const num = Number(rawVal);
                if (isNaN(num)) {
                  this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): arg "${argName}" type="number" could not parse "${rawVal}", removing.`);
                  delete card.args[argName];
                  break;
                }
                let clamped = num;
                if (argDef.min !== undefined && clamped < argDef.min) clamped = argDef.min;
                if (argDef.max !== undefined && clamped > argDef.max) clamped = argDef.max;
                if (clamped !== rawVal) {
                  this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): arg "${argName}" type="number" coerced ${JSON.stringify(rawVal)} -> ${clamped}.`);
                }
                card.args[argName] = clamped;
                break;
              }

              case 'range': {
                const flt = parseFloat(rawVal);
                if (isNaN(flt)) {
                  this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): arg "${argName}" type="range" could not parse "${rawVal}", removing.`);
                  delete card.args[argName];
                  break;
                }
                let clampedFlt = flt;
                const rMin = argDef.min !== undefined ? argDef.min : 0;
                const rMax = argDef.max !== undefined ? argDef.max : 1;
                if (clampedFlt < rMin) clampedFlt = rMin;
                if (clampedFlt > rMax) clampedFlt = rMax;
                if (clampedFlt !== rawVal) {
                  this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): arg "${argName}" type="range" coerced ${JSON.stringify(rawVal)} -> ${clampedFlt}.`);
                }
                card.args[argName] = clampedFlt;
                break;
              }

              case 'checkbox': {
                let bool;
                if (typeof rawVal === 'boolean') {
                  bool = rawVal;
                } else if (typeof rawVal === 'string') {
                  bool = rawVal.toLowerCase() === 'true' || rawVal === '1';
                } else {
                  bool = Boolean(rawVal);
                }
                if (bool !== rawVal) {
                  this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): arg "${argName}" type="checkbox" coerced ${JSON.stringify(rawVal)} -> ${bool}.`);
                }
                card.args[argName] = bool;
                break;
              }

              case 'dropdown': {
                const allowedValues = Array.isArray(argDef.values) ? argDef.values : [];
                if (allowedValues.length === 0) break;

                const candidateId = (typeof rawVal === 'object' && rawVal !== null && rawVal.id)
                  ? String(rawVal.id)
                  : String(rawVal);

                const exactMatch = allowedValues.find(v => v.id === candidateId);
                if (exactMatch) {
                  if (card.args[argName] !== candidateId) {
                    this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): arg "${argName}" type="dropdown" normalized to id "${candidateId}".`);
                    card.args[argName] = candidateId;
                  }
                  break;
                }

                const labelMatch = allowedValues.find(v => {
                  const label = v.label || v.title;
                  const labelText = label && typeof label === 'object' ? (label.en || Object.values(label)[0]) : String(label || '');
                  return labelText.toLowerCase() === candidateId.toLowerCase();
                });
                if (labelMatch) {
                  this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): arg "${argName}" type="dropdown" resolved label "${candidateId}" -> id "${labelMatch.id}".`);
                  card.args[argName] = labelMatch.id;
                  break;
                }

                this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): arg "${argName}" type="dropdown" no match, falling back to "${allowedValues[0].id}".`);
                card.args[argName] = allowedValues[0].id;
                break;
              }

              case 'multiselect': {
                const allowedMs = Array.isArray(argDef.values) ? argDef.values : [];
                const allowedIds = allowedMs.map(v => v.id);

                let candidates;
                if (Array.isArray(rawVal)) {
                  candidates = rawVal.map(v => (typeof v === 'object' && v !== null && v.id) ? String(v.id) : String(v));
                } else {
                  candidates = [String(rawVal)];
                }

                const valid = allowedIds.length > 0
                  ? candidates.filter(c => allowedIds.includes(c))
                  : candidates;

                this.homey.log(`[FlowManager] [${contextLabel}] [normalize] Card (${card.id}): arg "${argName}" type="multiselect" resolved to [${valid.join(', ')}].`);
                card.args[argName] = valid;
                break;
              }

              case 'device':
              case 'autocomplete': {
                if (typeof rawVal === 'string' && rawVal.trim().length > 0) {
                  this.homey.log(`[FlowManager] [${contextLabel}] [autocomplete] Resolving string "${rawVal}" for arg "${argName}" (type="${argType}") on card ${card.id}.`);

                  const options = await this.adapter.api.flow.getFlowCardAutocomplete({
                    id: card.id,
                    uri: card.ownerUri,
                    type: cardType,
                    name: argName,
                    query: rawVal
                  }).catch(err => {
                    this.homey.error(`[FlowManager] [${contextLabel}] Autocomplete fetch failed for arg "${argName}":`, err.message);
                    return null;
                  });

                  if (Array.isArray(options) && options.length > 0) {
                    const match = options.find(opt => opt && opt.name && opt.name.toLowerCase() === rawVal.toLowerCase())
                                || options[0];
                    if (match) {
                      card.args[argName] = match;
                      this.homey.log(`[FlowManager] [${contextLabel}] [autocomplete] Resolved "${rawVal}" -> ${JSON.stringify(match)}.`);
                    }
                  }
                }
                break;
              }

              default:
                break;
            }
          }
        }
      } catch (err) {
        this.homey.error(`[FlowManager] [${contextLabel}] [normalize] Error during schema-driven normalization:`, err);
      }
    }
  }

  /**
   * Validates required arguments of all cards prior to creating or updating flow.
   *
   * @private
   * @param {Object} cards - Cards map.
   * @param {string} contextLabel - Context tag.
   * @returns {Promise<Array>} Validation failures.
   */
  async _validateAdvancedFlowCards(cards, contextLabel) {
    if (!cards || typeof cards !== 'object') return [];

    const issues = [];

    for (const [cardKey, card] of Object.entries(cards)) {
      if (!card || !card.id) continue;

      try {
        this._ensureCardUri(card);
        const cardType = card.type || 'action';
        let cardDef = null;

        if (cardType === 'trigger') {
          cardDef = await this.adapter.api.flow.getFlowCardTrigger({ id: card.id, uri: card.ownerUri }).catch(() => null);
        } else if (cardType === 'condition') {
          cardDef = await this.adapter.api.flow.getFlowCardCondition({ id: card.id, uri: card.ownerUri }).catch(() => null);
        } else {
          cardDef = await this.adapter.api.flow.getFlowCardAction({ id: card.id, uri: card.ownerUri }).catch(() => null);
        }

        if (!cardDef || !Array.isArray(cardDef.args)) continue;

        const requiredArgs = cardDef.args.filter(a => a.required !== false);
        const missingArgs = [];

        for (const argDef of requiredArgs) {
          const val = card.args && card.args[argDef.name];
          const isToken = typeof val === 'string' && /^\[\[.+]]$/.test(val.trim());
          if (isToken) continue;

          const isEmpty = val === undefined || val === null || val === '' || val === 'null';
          if (isEmpty) {
            missingArgs.push({ name: argDef.name, type: argDef.type });
          }
        }

        if (missingArgs.length > 0) {
          issues.push({
            cardKey,
            cardId: card.id,
            missingArgs,
            requiredArgs: requiredArgs.map(a => ({ name: a.name, type: a.type }))
          });
          this.homey.log(`[FlowManager] [${contextLabel}] [pre-validation] Card "${card.id}" [key: ${cardKey}]: missing args: ${missingArgs.map(a => a.name).join(', ')}`);
        }
      } catch (err) {
        this.homey.error(`[FlowManager] [${contextLabel}] [pre-validation] Error validating card "${card.id}":`, err);
      }
    }

    return issues;
  }

  /**
   * Computes graph and note positions for an Advanced Flow canvas.
   * Preserves existing coordinates on incremental updates, anchors newly added operational
   * cards relative to adjacent positioned nodes without overlaps, and places new sticky notes
   * in a dedicated horizontal header row above the flow graph.
   *
   * @private
   * @param {Object} cards - Advanced flow cards map.
   * @returns {Object} Cards map with resolved layout coordinates.
   * @example
   * const positioned = this._applyAdvancedFlowAutoLayout(cards);
   */
  _applyAdvancedFlowAutoLayout(cards) {
    if (!cards || typeof cards !== 'object') return cards;

    const getCardWidth = (type) => {
      if (type === 'start') return 50;
      if (type === 'any' || type === 'all') return 90;
      if (type === 'delay') return 110;
      if (type === 'note') return 300;
      return 280;
    };

    const GAP_BETWEEN_CARDS = 120;
    const allUuids = Object.keys(cards);
    const noteUuids = allUuids.filter(uuid => cards[uuid]?.type === 'note');
    const graphUuids = allUuids.filter(uuid => cards[uuid] && cards[uuid].type !== 'note');

    const hasExistingGraphCoords = graphUuids.some(
      uuid => typeof cards[uuid].x === 'number' && typeof cards[uuid].y === 'number'
    );

    if (graphUuids.length > 0) {
      if (hasExistingGraphCoords) {
        // Incremental update layout: preserve existing coordinates and anchor new nodes relative to neighbors
        const unpositioned = graphUuids.filter(
          uuid => typeof cards[uuid].x !== 'number' || typeof cards[uuid].y !== 'number'
        );

        const isOverlapping = (candidateX, candidateY, ignoreUuid) => {
          return graphUuids.some(otherUuid => {
            if (otherUuid === ignoreUuid) return false;
            const other = cards[otherUuid];
            if (typeof other.x !== 'number' || typeof other.y !== 'number') return false;
            return Math.abs(other.x - candidateX) < 180 && Math.abs(other.y - candidateY) < 120;
          });
        };

        const resolveNonOverlappingY = (baseX, baseY, uuid) => {
          let candidateY = Math.round(baseY);
          let attempts = 0;
          while (isOverlapping(baseX, candidateY, uuid) && attempts < 20) {
            candidateY += 160;
            attempts++;
          }
          return candidateY;
        };

        // Resolve multi-hop chains iteratively
        let progress = true;
        let pass = 0;
        while (progress && pass < unpositioned.length + 1) {
          progress = false;
          pass++;
          for (const uuid of unpositioned) {
            const card = cards[uuid];
            if (typeof card.x === 'number' && typeof card.y === 'number') continue;

            // Find an already-positioned parent referencing this card
            const parentUuid = graphUuids.find(pUuid => {
              const p = cards[pUuid];
              if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') return false;
              const outs = [
                ...(p.outputSuccess || []),
                ...(p.outputError || []),
                ...(p.outputTrue || []),
                ...(p.outputFalse || [])
              ];
              return outs.includes(uuid);
            });

            if (parentUuid) {
              const parent = cards[parentUuid];
              const targetX = Math.round(parent.x + getCardWidth(parent.type) + GAP_BETWEEN_CARDS);
              card.x = targetX;
              card.y = resolveNonOverlappingY(targetX, parent.y, uuid);
              progress = true;
              continue;
            }

            // Or find an already-positioned child referenced by this card
            const ownOuts = [
              ...(card.outputSuccess || []),
              ...(card.outputError || []),
              ...(card.outputTrue || []),
              ...(card.outputFalse || [])
            ];
            const childUuid = ownOuts.find(cUuid => {
              const c = cards[cUuid];
              return c && typeof c.x === 'number' && typeof c.y === 'number';
            });

            if (childUuid) {
              const child = cards[childUuid];
              const targetX = Math.max(50, Math.round(child.x - getCardWidth(card.type) - GAP_BETWEEN_CARDS));
              card.x = targetX;
              card.y = resolveNonOverlappingY(targetX, child.y, uuid);
              progress = true;
            }
          }
        }

        // Place any completely disconnected new cards cleanly below existing nodes
        const positionedYs = graphUuids
          .map(u => cards[u].y)
          .filter(y => typeof y === 'number');
        const positionedXs = graphUuids
          .map(u => cards[u].x)
          .filter(x => typeof x === 'number');
        const anchorX = positionedXs.length > 0 ? Math.min(...positionedXs) : 50;
        let fallbackY = positionedYs.length > 0 ? Math.max(...positionedYs) + 200 : 400;

        for (const uuid of unpositioned) {
          const card = cards[uuid];
          if (typeof card.x === 'number' && typeof card.y === 'number') continue;
          card.x = anchorX;
          card.y = resolveNonOverlappingY(anchorX, fallbackY, uuid);
          fallbackY = card.y + 180;
        }
      } else {
        // Fresh flow layout via BFS levels across operational nodes
        const children = {};
        const incoming = {};

        graphUuids.forEach(uuid => {
          children[uuid] = [];
          incoming[uuid] = 0;
        });

        graphUuids.forEach(uuid => {
          const card = cards[uuid];
          const outputs = [
            ...(card.outputSuccess || []),
            ...(card.outputError || []),
            ...(card.outputTrue || []),
            ...(card.outputFalse || [])
          ];

          outputs.forEach(childUuid => {
            if (children[uuid] && !children[uuid].includes(childUuid) && incoming[childUuid] !== undefined) {
              children[uuid].push(childUuid);
            }
            if (incoming[childUuid] !== undefined) {
              incoming[childUuid]++;
            }
          });
        });

        const queue = [];
        const levels = {};

        graphUuids.forEach(uuid => {
          if (incoming[uuid] === 0 || cards[uuid].type === 'trigger' || cards[uuid].type === 'start') {
            queue.push({ uuid, level: 0 });
            levels[uuid] = 0;
          }
        });

        if (queue.length === 0) {
          queue.push({ uuid: graphUuids[0], level: 0 });
          levels[graphUuids[0]] = 0;
        }

        let steps = 0;
        const maxSteps = 1000;
        while (queue.length > 0 && steps < maxSteps) {
          steps++;
          const { uuid, level } = queue.shift();
          const currentLevel = Math.max(levels[uuid] || 0, level);
          levels[uuid] = currentLevel;

          const nextLevel = currentLevel + 1;
          (children[uuid] || []).forEach(childUuid => {
            if (levels[childUuid] === undefined || levels[childUuid] < nextLevel) {
              levels[childUuid] = nextLevel;
              queue.push({ uuid: childUuid, level: nextLevel });
            }
          });
        }

        graphUuids.forEach(uuid => {
          if (levels[uuid] === undefined) {
            levels[uuid] = 0;
          }
        });

        const levelGroups = {};
        graphUuids.forEach(uuid => {
          const lvl = levels[uuid];
          if (!levelGroups[lvl]) {
            levelGroups[lvl] = [];
          }
          levelGroups[lvl].push(uuid);
        });

        const xCoords = {};
        xCoords[0] = 50;

        const sortedLevels = Object.keys(levelGroups)
          .map(Number)
          .sort((a, b) => a - b);

        for (let i = 0; i < sortedLevels.length - 1; i++) {
          const currentLvl = sortedLevels[i];
          const nextLvl = sortedLevels[i + 1];

          const currentCards = levelGroups[currentLvl].map(uuid => cards[uuid]);
          const maxWidth = Math.max(...currentCards.map(card => getCardWidth(card.type)));

          xCoords[nextLvl] = xCoords[currentLvl] + maxWidth + GAP_BETWEEN_CARDS;
        }

        Object.entries(levelGroups).forEach(([lvlStr, group]) => {
          const lvl = parseInt(lvlStr, 10);
          const xCoord = xCoords[lvl] ?? (50 + lvl * 450);
          const count = group.length;

          group.forEach((uuid, index) => {
            const card = cards[uuid];
            const yCoord = 400 - ((count - 1) / 2) * 160 + index * 160;
            card.x = xCoord;
            card.y = Math.round(yCoord);
          });
        });

        // Shift graph down if notes are present and graph sits too high
        if (noteUuids.length > 0) {
          const minY = Math.min(...graphUuids.map(u => cards[u].y));
          if (minY < 230) {
            const shiftY = 230 - minY;
            graphUuids.forEach(u => {
              cards[u].y += shiftY;
            });
          }
        }
      }
    }

    // Position only newly added note cards cleanly in a dedicated band above the graph
    const newNotes = noteUuids.filter(
      uuid => typeof cards[uuid].x !== 'number' || typeof cards[uuid].y !== 'number'
    );
    if (newNotes.length > 0) {
      const graphXs = graphUuids.map(u => cards[u].x).filter(x => typeof x === 'number');
      const graphYs = graphUuids.map(u => cards[u].y).filter(y => typeof y === 'number');
      const minGraphX = graphXs.length > 0 ? Math.min(...graphXs) : 50;
      const minGraphY = graphYs.length > 0 ? Math.min(...graphYs) : 250;
      const noteRowY = Math.max(20, minGraphY - 210);

      newNotes.forEach((uuid, index) => {
        const noteCard = cards[uuid];
        let targetX = minGraphX + index * 340;
        // Avoid overlapping existing positioned notes
        while (noteUuids.some(otherUuid => {
          if (otherUuid === uuid) return false;
          const other = cards[otherUuid];
          return typeof other.x === 'number' && typeof other.y === 'number' &&
            Math.abs(other.x - targetX) < 320 && Math.abs(other.y - noteRowY) < 160;
        })) {
          targetX += 340;
        }
        noteCard.x = Math.round(targetX);
        noteCard.y = Math.round(noteRowY);
        if (noteCard.width === undefined) noteCard.width = 300;
        if (noteCard.height === undefined) noteCard.height = null;
      });
    }

    return cards;
  }

  /**
   * Executes JavaScript code via the HomeyScript proxy script.
   * Automatically self-heals on HTTP 404 by clearing the cached proxy script ID
   * and recreating the proxy script once if it was manually removed.
   *
   * @private
   * @param {string} code - The JavaScript code to execute (mandatory).
   * @param {boolean} [allowRetry=true] - Whether to retry once after invalidating a stale proxy ID on 404.
   * @returns {Promise<*>} The result returned by the script execution.
   */
  async _executeHomeyScript(code, allowRetry = true) {
    const { scriptId } = await this._ensureHomeyScriptProxy();
    const response = await fetch(`${this.adapter._localUrl}/api/app/com.athom.homeyscript/script/${scriptId}/run`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${this.adapter._sessionToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });

    if (!response.ok) {
      if (response.status === 404) {
        if (allowRetry) {
          this.homey.log('[FlowManager:_executeHomeyScript] Proxy script returned HTTP 404, invalidating cache and retrying once...');
          this._homeyScriptProxyId = null;
          return await this._executeHomeyScript(code, false);
        }
        throw new Error('HomeyScript proxy script not found or HomeyScript is not installed. Please tell the user that HomeyScript must be installed from the Homey App Store to enable flow triggering and advanced device actions.');
      }
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    const result = await response.json();
    if (!result.success) {
      throw new Error(result.returns?.message || result.error || 'HomeyScript execution failed');
    }
    return result.returns;
  }

  /**
   * Resolves path for backup.
   *
   * @private
   * @param {string} flowId - Flow ID.
   * @returns {string} File path.
   */
  _getBackupFilePath(flowId) {
    return path.join('/userdata', 'flow_backups', `backup_${flowId}.json`);
  }

  /**
   * Reads a flow backup.
   *
   * @private
   * @param {string} flowId - Flow ID.
   * @returns {Promise<Object|null>} Backup.
   */
  async _readBackup(flowId) {
    try {
      const data = await fs.promises.readFile(this._getBackupFilePath(flowId), 'utf8');
      return JSON.parse(data);
    } catch (err) {
      return null;
    }
  }

  /**
   * Writes backup if time window is respected.
   *
   * @private
   * @param {string} flowId - Flow ID.
   * @param {Object} flowObj - Flow object.
   * @param {string} type - Flow type.
   * @returns {Promise<void>}
   */
  async _writeBackup(flowId, flowObj, type) {
    try {
      const backupDir = path.join('/userdata', 'flow_backups');
      await fs.promises.mkdir(backupDir, { recursive: true }).catch(() => {});
      const backupPath = this._getBackupFilePath(flowId);

      try {
        const stats = await fs.promises.stat(backupPath);
        const now = new Date().getTime();
        const mtime = stats.mtime.getTime();
        const hoursDiff = (now - mtime) / (1000 * 60 * 60);
        
        if (hoursDiff < BACKUP_PROTECTION_HOURS) {
          this.homey.log(`[FlowManager] [Backup] Skipping backup for flow ${flowId}: a recent backup already exists (created ${hoursDiff.toFixed(1)} hours ago).`);
          return;
        }
      } catch (err) {
        // File does not exist
      }

      const backup = { type, backedUpAt: new Date().toISOString(), flow: flowObj };
      await fs.promises.writeFile(backupPath, JSON.stringify(backup, null, 2), 'utf8');
      this.homey.log(`[FlowManager] [Backup] Saved backup for flow ${flowId} at ${backupPath}`);
    } catch (err) {
      this.homey.log(`[FlowManager] [Backup] Failed to write backup for flow ${flowId}:`, err.message);
    }
  }

  /**
   * Deletes a backup.
   *
   * @private
   * @param {string} flowId - ID.
   * @returns {Promise<void>}
   */
  async _deleteBackupFile(flowId) {
    try {
      await fs.promises.unlink(this._getBackupFilePath(flowId));
    } catch (err) {
      // ignore
    }
  }

  /**
   * Finds a backup by name.
   *
   * @private
   * @param {string} flowName - Name.
   * @returns {Promise<Object|null>} Backup match info.
   */
  async _findBackupByName(flowName) {
    try {
      const backupDir = path.join('/userdata', 'flow_backups');
      const files = await fs.promises.readdir(backupDir);
      for (const file of files) {
        if (file.endsWith('.json')) {
          const data = await fs.promises.readFile(path.join(backupDir, file), 'utf8');
          const backup = JSON.parse(data);
          if (backup.flow && backup.flow.name && backup.flow.name.toLowerCase() === flowName.toLowerCase()) {
            const match = file.match(/backup_(.+)\.json/);
            const originalId = match ? match[1] : backup.flow.id;
            return { originalId, backup };
          }
        }
      }
    } catch (err) {
      // ignore
    }
    return null;
  }

  /**
   * Lists all flow backups stored on the local filesystem.
   * Cross-references with existing Homey flows to determine their active status,
   * formats creation timestamps, and provides the local HTTP URL to open the backup file in a browser.
   *
   * @public
   * @async
   * @returns {Promise<{ success: boolean, backups: Array<Object>, error?: string }>} List of backups with metadata.
   * @example
   * const result = await flowManager.listBackups();
   */
  async listBackups() {
    try {
      const backupDir = path.join('/userdata', 'flow_backups');
      let files = [];
      try {
        files = await fs.promises.readdir(backupDir);
      } catch (err) {
        return { success: true, backups: [] };
      }

      await this.adapter.initialize().catch(() => {});

      let standardFlows = {};
      let advancedFlows = {};
      if (this.adapter?.api?.flow) {
        try {
          standardFlows = (await this.adapter.api.flow.getFlows()) || {};
        } catch (err) {
          this.homey.log('[FlowManager:listBackups] Could not fetch standard flows:', err.message);
        }
        try {
          advancedFlows = (await this.adapter.api.flow.getAdvancedFlows()) || {};
        } catch (err) {
          this.homey.log('[FlowManager:listBackups] Could not fetch advanced flows:', err.message);
        }
      }

      let localAddress = '';
      try {
        localAddress = await this.homey.cloud.getLocalAddress();
      } catch (err) {
        this.homey.log('[FlowManager:listBackups] Could not resolve local address:', err.message);
      }

      const appId = this.homey.manifest?.id || this.homey.app?.id || 'com.dimapp.geminiai';

      const backups = [];
      for (const file of files) {
        if (!file.endsWith('.json')) continue;

        const match = file.match(/^backup_(.+)\.json$/);
        const flowIdFromFile = match ? match[1] : null;

        try {
          const filePath = path.join(backupDir, file);
          const content = await fs.promises.readFile(filePath, 'utf8');
          const parsed = JSON.parse(content);

          const flowId = flowIdFromFile || parsed.flow?.id;
          const flowName = parsed.flow?.name || 'Unnamed Flow';
          const type = parsed.type || 'standard';
          let backedUpAt = parsed.backedUpAt;
          if (!backedUpAt) {
            const stats = await fs.promises.stat(filePath);
            backedUpAt = stats.mtime.toISOString();
          }

          let flowExists = false;
          if (type === 'standard') {
            flowExists = Boolean(standardFlows[flowId]);
          } else {
            flowExists = Boolean(advancedFlows[flowId]);
          }

          const url = localAddress
            ? `http://${localAddress}/app/${appId}/userdata/flow_backups/${file}`
            : '';

          backups.push({
            flowId,
            name: flowName,
            type,
            backedUpAt,
            flowExists,
            url
          });
        } catch (fileErr) {
          this.homey.log(`[FlowManager:listBackups] Skipping corrupt backup file ${file}:`, fileErr.message);
        }
      }

      backups.sort((a, b) => new Date(b.backedUpAt).getTime() - new Date(a.backedUpAt).getTime());

      return { success: true, backups };
    } catch (err) {
      this.homey.error('[FlowManager:listBackups] Error reading backups:', err.message || err);
      return { success: false, error: err.message || 'Error listing backups', backups: [] };
    }
  }

  /**
   * Restores a flow from its backup file.
   * Detects whether the flow is a Standard or Advanced Flow and delegates restoration
   * through the HomeyScript proxy engine.
   *
   * @public
   * @async
   * @param {string} flowId - The ID of the flow to restore.
   * @returns {Promise<{ success: boolean, flow?: Object, message?: string, error?: string }>} The restoration result.
   * @example
   * const result = await flowManager.restoreBackup('flow-uuid-123');
   */
  async restoreBackup(flowId) {
    if (!flowId) {
      return { success: false, error: 'Missing required parameter: flowId' };
    }

    const backupData = await this._readBackup(flowId);
    if (!backupData) {
      return { success: false, error: `No backup found for flow ID: ${flowId}` };
    }

    if (backupData.type === 'advanced') {
      return await this.manageAdvancedFlow({ action: 'restore', flowId });
    } else {
      return await this.manageFlow({ action: 'restore', flowId });
    }
  }

  /**
   * Deletes a backup file for a specific flow.
   *
   * @public
   * @async
   * @param {string} flowId - The ID of the flow backup to delete.
   * @returns {Promise<{ success: boolean, message?: string, error?: string }>} Deletion result.
   * @example
   * const result = await flowManager.deleteBackup('flow-uuid-123');
   */
  async deleteBackup(flowId) {
    if (!flowId) {
      return { success: false, error: 'Missing required parameter: flowId' };
    }

    const filePath = this._getBackupFilePath(flowId);
    try {
      await fs.promises.unlink(filePath);
      this.homey.log(`[FlowManager:deleteBackup] Successfully deleted backup for flow ID: ${flowId}`);
      return { success: true };
    } catch (err) {
      if (err.code === 'ENOENT') {
        return { success: false, error: `Backup file for flow ${flowId} does not exist.` };
      }
      this.homey.error(`[FlowManager:deleteBackup] Failed to delete backup for flow ${flowId}:`, err.message);
      return { success: false, error: err.message };
    }
  }

  /**
   * Evaluates the health status of a flow card by checking if referenced
   * devices or apps exist in the Homey system or if Homey marks the card as broken.
   *
   * Note: A device marked as hidden or member of a group is considered completely
   * functional and does NOT constitute an error.
   *
   * @private
   * @param {Object} card - The raw flow card object.
   * @param {Object} devices - The map of all installed Homey devices.
   * @param {Object} apps - The map of all installed Homey apps.
   * @returns {Object|undefined} Minimalist health metadata containing error details if an anomaly is detected, otherwise undefined.
   * @example
   * const health = this._getCardHealth(card, devices, apps);
   */
  _getCardHealth(card, devices, apps) {
    if (!card) return undefined;

    const health = {};

    // 1. Check native Homey card state first (explicit flags from Athom engine)
    if (card.broken === true || card.available === false || (card.error && typeof card.error === 'string' && card.error.trim().length > 0)) {
      health.error = 'broken_card';
      health.details = typeof card.error === 'string' ? card.error : 'Flagged as broken or unavailable by Homey';
      return health;
    }

    // 2. Identify the resource type of the card (Device card, App card, or Manager card)
    const cardIdStr = typeof card.id === 'string' ? card.id.trim() : '';
    const ownerUriStr = typeof card.ownerUri === 'string' ? card.ownerUri.trim() : '';

    const isDeviceCard = cardIdStr.startsWith('homey:device:') || ownerUriStr.startsWith('homey:device:');
    const isAppCard = cardIdStr.startsWith('homey:app:') || ownerUriStr.startsWith('homey:app:');

    // 3. Handle App Cards
    if (isAppCard) {
      const candidateAppIds = new Set();
      if (ownerUriStr.startsWith('homey:app:')) {
        candidateAppIds.add(ownerUriStr.replace('homey:app:', '').trim());
      }
      if (cardIdStr.startsWith('homey:app:')) {
        const parts = cardIdStr.split(':');
        if (parts.length >= 3 && parts[2]) {
          candidateAppIds.add(parts[2].trim());
        }
      }

      if (candidateAppIds.size > 0 && apps && typeof apps === 'object') {
        const isAppInstalled = Array.from(candidateAppIds).some(appId => {
          if (apps[appId]) return true;
          return Object.values(apps).some(a => a && (a.id === appId || a.uri === `homey:app:${appId}`));
        });

        if (!isAppInstalled) {
          health.error = 'app_missing';
          health.appId = Array.from(candidateAppIds)[0];
          return health;
        }
      }
      // If the app is installed, the app card is healthy (arguments like speaker or target are managed by the app)
      return undefined;
    }

    // 4. Handle Device Cards
    if (isDeviceCard) {
      const candidateDeviceIds = new Set();
      if (ownerUriStr.startsWith('homey:device:')) {
        candidateDeviceIds.add(ownerUriStr.replace('homey:device:', '').trim());
      }
      if (cardIdStr.startsWith('homey:device:')) {
        const parts = cardIdStr.split(':');
        if (parts.length >= 3 && parts[2]) {
          candidateDeviceIds.add(parts[2].trim());
        }
      }
      if (card.args && typeof card.args === 'object') {
        if (card.args.device && typeof card.args.device === 'object' && card.args.device.id) {
          candidateDeviceIds.add(String(card.args.device.id).trim());
        } else if (typeof card.args.device === 'string' && card.args.device.trim().length > 0) {
          candidateDeviceIds.add(card.args.device.trim());
        }
        if (card.args.deviceId && typeof card.args.deviceId === 'string' && card.args.deviceId.trim().length > 0) {
          candidateDeviceIds.add(card.args.deviceId.trim());
        }
      }

      if (candidateDeviceIds.size > 0 && devices && typeof devices === 'object') {
        let isAnyDeviceFound = false;

        for (const devId of candidateDeviceIds) {
          // Direct lookup by ID
          if (devices[devId]) {
            isAnyDeviceFound = true;
            break;
          }

          // Lookup across all devices (ID match, uri match, hardware/cast data.id match, or group membership)
          const found = Object.values(devices).some(d => {
            if (!d) return false;
            if (d.id === devId || d.uri === `homey:device:${devId}` || d.data?.id === devId) return true;
            const memberIds = d.settings?.deviceIds || d.settings?.devices || d.settings?.groupedDevices;
            if (Array.isArray(memberIds) && memberIds.includes(devId)) return true;
            return false;
          });

          if (found) {
            isAnyDeviceFound = true;
            break;
          }
        }

        if (!isAnyDeviceFound) {
          health.error = 'device_missing';
          health.deviceId = Array.from(candidateDeviceIds)[0];
          return health;
        }
      }
    }

    if (Object.keys(health).length > 0) {
      return health;
    }

    return undefined;
  }

  /**
   * Performs an in-memory health audit of all cards inside a given flow.
   *
   * @private
   * @param {Object} flow - The raw flow object (standard or advanced).
   * @param {('standard'|'advanced')} flowType - The flow type.
   * @param {Object} devices - Map of all installed devices on Homey.
   * @param {Object} apps - Map of all installed apps on Homey.
   * @returns {{ broken: boolean, issues: Array<Object> }} An audit report indicating if the flow is broken and listing any issue details.
   * @example
   * const { broken, issues } = this._auditFlowCards(flow, 'standard', devices, apps);
   */
  _auditFlowCards(flow, flowType, devices, apps) {
    const issues = [];

    const checkCard = (card, cardType) => {
      if (!card) return;
      const health = this._getCardHealth(card, devices, apps);
      if (health && health.error) {
        this.homey.log(`[FlowManager:_auditFlowCards] Detected issue in flow "${flow.name}" (${flowType}) on card "${card.id || 'unknown'}": ${health.error} (${health.deviceId || health.appId || health.details || 'unknown'})`);
        issues.push({
          cardId: card.id || null,
          cardType: cardType || card.type || 'unknown',
          error: health.error,
          ...(health.deviceId ? { deviceId: health.deviceId } : {}),
          ...(health.appId ? { appId: health.appId } : {}),
          reason: health.error === 'device_missing'
            ? `Referenced device (${health.deviceId}) is no longer installed or found in Homey.`
            : health.error === 'app_missing'
              ? `Referenced app (${health.appId}) is not installed on Homey.`
              : 'Flow card is flagged as broken, disabled, or unavailable by Homey.'
        });
      }
    };

    if (flowType === 'standard') {
      if (flow.trigger) checkCard(flow.trigger, 'trigger');
      if (Array.isArray(flow.conditions)) {
        flow.conditions.forEach(c => checkCard(c, 'condition'));
      }
      if (Array.isArray(flow.actions)) {
        flow.actions.forEach(a => checkCard(a, 'action'));
      }
    } else if (flowType === 'advanced' && flow.cards && typeof flow.cards === 'object') {
      Object.values(flow.cards).forEach(card => checkCard(card, card.type || 'card'));
    }

    return {
      broken: issues.length > 0,
      issues
    };
  }

  /**
   * Validates that an identifier matches standard UUID format before embedding in HomeyScript calls.
   *
   * @private
   * @param {string} id - Identifier string to validate (mandatory).
   * @param {string} [label='id'] - Field label for contextual error messages.
   * @returns {string} The trimmed valid UUID string.
   * @throws {Error} If the identifier is not a valid UUID.
   */
  _assertValidUuid(id, label = 'id') {
    if (!id || typeof id !== 'string' || !UUID_REGEX.test(id.trim())) {
      throw new Error(`Invalid ${label} format: expected a valid UUID.`);
    }
    return id.trim();
  }

  /**
   * Checks whether AI auto-documentation sticky notes on Advanced Flows are enabled in app settings.
   *
   * @private
   * @returns {boolean} True when `gemini_auto_document_flows` is explicitly enabled.
   */
  _isAutoDocNotesEnabled() {
    return this.homey?.settings?.get?.('gemini_auto_document_flows') === true;
  }

  /**
   * Extracts structured AI directives and user notes from an Advanced Flow's cards.
   *
   * @private
   * @param {Object} flow - Raw Advanced Flow object.
   * @returns {{
   *   locked: boolean,
   *   noDelete: boolean,
   *   description: string|null,
   *   rules: string[],
   *   audits: string[],
   *   notes: Array<{ uuid: string, value: string, color: string|null }>
   * }} Parsed AI directives and raw notes.
   */
  _extractFlowNoteDirectives(flow) {
    const result = {
      locked: false,
      noDelete: false,
      description: null,
      rules: [],
      audits: [],
      notes: []
    };

    if (!flow || !flow.cards || typeof flow.cards !== 'object') {
      return result;
    }

    for (const [uuid, card] of Object.entries(flow.cards)) {
      if (!card || card.type !== 'note') continue;
      const rawValue = typeof card.value === 'string' ? card.value.trim() : '';
      result.notes.push({ uuid, value: rawValue, color: card.color || null });
      if (!rawValue) continue;

      if (/\[AI:LOCK\]/i.test(rawValue)) result.locked = true;
      if (/\[AI:NO-DELETE\]/i.test(rawValue)) result.noDelete = true;

      const descMatch = rawValue.match(/\[AI:DESC\]\s*([^\r\n]+)/i);
      if (descMatch && !result.description) {
        result.description = descMatch[1].trim();
      }

      const ruleMatches = rawValue.match(/\[AI:RULE\]\s*([\s\S]*?)(?=\n\[AI:|$)/gi);
      if (ruleMatches) {
        ruleMatches.forEach(m => {
          const cleaned = m.replace(/^\[AI:RULE\]\s*/i, '').trim();
          if (cleaned) result.rules.push(cleaned);
        });
      }

      const auditMatches = rawValue.match(/\[AI:AUDIT\]\s*([\s\S]*?)(?=\n\[AI:|$)/gi);
      if (auditMatches) {
        auditMatches.forEach(m => {
          const cleaned = m.replace(/^\[AI:AUDIT\]\s*/i, '').trim();
          if (cleaned) result.audits.push(cleaned);
        });
      }
    }

    return result;
  }

  /**
   * Fetches Homey Flow folders and builds a map enriched with hierarchical paths.
   *
   * @private
   * @returns {Promise<Object<string, { id: string, name: string, parent: string|null, path: string }>>} Folder lookup map.
   */
  async _getFoldersMap() {
    let rawFolders = {};
    try {
      if (typeof this.adapter.api?.flow?.getFlowFolders === 'function') {
        rawFolders = (await this.adapter.api.flow.getFlowFolders()) || {};
      }
    } catch (err) {
      this.homey.log('[FlowManager:_getFoldersMap] Could not fetch flow folders:', err.message);
      return {};
    }

    const map = {};
    const buildPath = (folderId, visited = new Set()) => {
      const f = rawFolders[folderId];
      if (!f) return null;
      if (visited.has(folderId)) return f.name;
      visited.add(folderId);
      if (f.parent && rawFolders[f.parent]) {
        const parentPath = buildPath(f.parent, visited);
        return parentPath ? `${parentPath} / ${f.name}` : f.name;
      }
      return f.name;
    };

    for (const [id, folderObj] of Object.entries(rawFolders)) {
      if (!folderObj) continue;
      map[id] = {
        id: folderObj.id || id,
        name: folderObj.name || 'Unnamed',
        parent: folderObj.parent || null,
        path: buildPath(id) || folderObj.name || 'Unnamed'
      };
    }

    return map;
  }

  /**
   * Resolves a user-supplied folder identifier (name, hierarchical path, UUID, or empty for root) to a folder UUID.
   *
   * @private
   * @param {?string} folderInput - Folder name, path, UUID, or empty/null for root.
   * @param {Object} foldersMap - Pre-fetched folders map from `_getFoldersMap`.
   * @returns {{ folderId?: string|null, error?: string }} Resolution result.
   */
  _resolveFolderId(folderInput, foldersMap) {
    if (folderInput === null || folderInput === '') {
      return { folderId: null };
    }
    if (typeof folderInput !== 'string') {
      return { error: "Invalid 'folder' parameter: expected a folder name, path, UUID, or empty string for root." };
    }

    const trimmed = folderInput.trim();
    if (!trimmed) return { folderId: null };

    if (foldersMap[trimmed]) {
      return { folderId: trimmed };
    }

    const needle = trimmed.toLowerCase();
    const byPath = Object.values(foldersMap).find(f => f.path.toLowerCase() === needle);
    if (byPath) return { folderId: byPath.id };

    const byNameMatches = Object.values(foldersMap).filter(f => f.name.toLowerCase() === needle);
    if (byNameMatches.length === 1) {
      return { folderId: byNameMatches[0].id };
    }
    if (byNameMatches.length > 1) {
      return {
        error: `Multiple folders named "${trimmed}" found: ${byNameMatches.map(f => `"${f.path}"`).join(', ')}. Please specify the full path.`
      };
    }

    const available = Object.values(foldersMap).map(f => f.path);
    return {
      error: `Folder "${trimmed}" not found.${available.length > 0 ? ` Available folders: ${available.join(', ')}` : ' No folders exist on this Homey.'}`
    };
  }

  /**
   * Resolves an owner URI for a built-in system manager or installed app by display name or ID.
   *
   * @private
   * @param {string} nameHint - App or system manager name hint.
   * @returns {Promise<string|null>} Resolved `ownerUri` or `null` if no match found.
   */
  async _resolveOwnerUriByName(nameHint) {
    if (!nameHint || typeof nameHint !== 'string') return null;
    const needle = nameHint.trim().toLowerCase();

    if (SYSTEM_MANAGER_URIS[needle]) {
      return SYSTEM_MANAGER_URIS[needle];
    }

    try {
      const apps = await this.adapter.api.apps.getApps().catch(() => ({}));
      const appList = Object.values(apps || {});
      const matchedApp = appList.find(a =>
        a && (
          (a.id && a.id.toLowerCase() === needle) ||
          (a.name && a.name.toLowerCase() === needle) ||
          (a.name && a.name.toLowerCase().includes(needle))
        )
      );
      if (matchedApp) {
        return matchedApp.uri || `homey:app:${matchedApp.id}`;
      }
    } catch (err) {
      this.homey.log('[FlowManager:_resolveOwnerUriByName] App lookup failed:', err.message);
    }

    return null;
  }

  /**
   * Removes references to deleted card UUIDs from `output*` and `input` arrays of remaining cards.
   *
   * @private
   * @param {Object} cardsMap - Mutable cards map of the Advanced Flow.
   * @param {Set<string>} deletedUuids - Set of removed card UUIDs.
   * @returns {void}
   */
  _cleanupDanglingReferences(cardsMap, deletedUuids) {
    if (!cardsMap || !deletedUuids || deletedUuids.size === 0) return;

    const outputKeys = ['outputSuccess', 'outputError', 'outputTrue', 'outputFalse'];
    for (const card of Object.values(cardsMap)) {
      if (!card || typeof card !== 'object') continue;

      for (const key of outputKeys) {
        if (Array.isArray(card[key])) {
          card[key] = card[key].filter(targetUuid => !deletedUuids.has(targetUuid));
        }
      }

      if (Array.isArray(card.input)) {
        card.input = card.input.filter(entry => {
          if (typeof entry !== 'string') return false;
          const parentUuid = entry.split('::')[0];
          return !deletedUuids.has(parentUuid);
        });
      }
    }
  }

  /**
   * Safely parses stringified card arguments into a plain object without using `eval` or `new Function`.
   * Attempts strict `JSON.parse` first, then lexical JSON normalization (single quotes, unquoted keys).
   *
   * @private
   * @param {string} rawStr - Raw string value supplied for `card.args`.
   * @returns {Object|null} Parsed plain object, or `null` if parsing fails.
   */
  _safeParseJsonArgs(rawStr) {
    if (typeof rawStr !== 'string') return null;
    const trimmed = rawStr.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;

    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch (err) {
      // Fall through to safe lexical normalization
    }

    try {
      const normalized = trimmed
        .replace(/([{,]\s*)([A-Za-z_$][A-Za-z0-9_$-]*)(\s*:)/g, '$1"$2"$3')
        .replace(/:\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g, (_, val) => `: ${JSON.stringify(val)}`)
        .replace(/,\s*([}\]])/g, '$1');
      const parsed = JSON.parse(normalized);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch (err) {
      return null;
    }

    return null;
  }

  /**
   * Clean standard flow for model usage, appending minimalist card health diagnostics.
   *
   * @private
   * @param {Object} flow - Raw standard flow object.
   * @param {Object} devices - Map of all installed devices.
   * @param {Object} apps - Map of all installed apps.
   * @returns {Object} Cleaned standard flow ready for the model.
   * @example
   * const cleanFlow = this._cleanStandardFlow(rawFlow, devices, apps);
   */
  _cleanStandardFlow(flow, devices, apps) {
    const cleanCard = (c) => {
      if (!c) return null;
      const cardObj = {
        id: c.id,
        args: c.args || {}
      };

      // Preserve native fields if present for debug/diagnostics
      if (c.broken !== undefined) cardObj.broken = c.broken;
      if (c.available !== undefined) cardObj.available = c.available;
      if (c.disabled !== undefined) cardObj.disabled = c.disabled;
      if (c.error !== undefined) cardObj.error = c.error;

      const health = this._getCardHealth(c, devices, apps);
      if (health) {
        cardObj.health = health;
      }
      return cardObj;
    };

    return {
      id: flow.id,
      name: flow.name,
      enabled: flow.enabled !== false,
      trigger: cleanCard(flow.trigger),
      conditions: Array.isArray(flow.conditions)
        ? flow.conditions.map(c => {
            const clean = cleanCard(c);
            if (!clean) return null;
            return {
              ...clean,
              group: c.group || null,
              inverted: Boolean(c.inverted),
              ...(c.droptoken ? { droptoken: c.droptoken } : {})
            };
          }).filter(Boolean)
        : [],
      actions: Array.isArray(flow.actions)
        ? flow.actions.map(a => {
            const clean = cleanCard(a);
            if (!clean) return null;
            return {
              ...clean,
              group: a.group || 'then',
              delay: a.delay || null,
              duration: a.duration || null
            };
          }).filter(Boolean)
        : []
    };
  }

  /**
   * Clean advanced flow for model usage, preserving graph topology, note contents,
   * and minimalist card health diagnostics while omitting canvas coordinate noise.
   *
   * @private
   * @param {Object} flow - Raw advanced flow object.
   * @param {Object} devices - Map of all installed devices.
   * @param {Object} apps - Map of all installed apps.
   * @returns {Object} Cleaned advanced flow ready for the model.
   * @example
   * const cleanFlow = this._cleanAdvancedFlow(rawFlow, devices, apps);
   */
  _cleanAdvancedFlow(flow, devices, apps) {
    const cards = {};

    if (flow.cards && typeof flow.cards === 'object') {
      Object.entries(flow.cards).forEach(([key, card]) => {
        if (!card || typeof card !== 'object') return;

        if (card.type === 'note') {
          cards[key] = {
            type: 'note',
            value: typeof card.value === 'string' ? card.value : '',
            ...(card.color ? { color: card.color } : {})
          };
          return;
        }

        const cardObj = {
          type: card.type || null,
          ...(card.id ? { id: card.id } : {}),
          ...(card.args && Object.keys(card.args).length > 0 ? { args: card.args } : { args: {} }),
          ...(card.delay ? { delay: card.delay } : {}),
          ...(card.duration ? { duration: card.duration } : {}),
          ...(card.droptoken ? { droptoken: card.droptoken } : {}),
          ...(Array.isArray(card.input) && card.input.length > 0 ? { input: card.input } : {}),
          ...(Array.isArray(card.outputSuccess) && card.outputSuccess.length > 0 ? { outputSuccess: card.outputSuccess } : {}),
          ...(Array.isArray(card.outputError) && card.outputError.length > 0 ? { outputError: card.outputError } : {}),
          ...(Array.isArray(card.outputTrue) && card.outputTrue.length > 0 ? { outputTrue: card.outputTrue } : {}),
          ...(Array.isArray(card.outputFalse) && card.outputFalse.length > 0 ? { outputFalse: card.outputFalse } : {})
        };

        // Preserve native fields if present for debug/diagnostics
        if (card.broken !== undefined) cardObj.broken = card.broken;
        if (card.available !== undefined) cardObj.available = card.available;
        if (card.disabled !== undefined) cardObj.disabled = card.disabled;
        if (card.error !== undefined) cardObj.error = card.error;

        const health = this._getCardHealth(card, devices, apps);
        if (health) {
          cardObj.health = health;
        }

        cards[key] = cardObj;
      });
    }

    return {
      id: flow.id,
      name: flow.name,
      enabled: flow.enabled !== false,
      cards
    };
  }
}

module.exports = { FlowManager };
