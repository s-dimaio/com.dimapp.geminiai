'use strict';

const { HomeyAPIV3Local } = require('homey-api');
const fs = require('fs');
const path = require('path');
const { getTools } = require('./ToolSchema');
const { Scheduler } = require('./Scheduler');
const { DeviceManager } = require('./managers/DeviceManager');
const { DiscoveryManager } = require('./managers/DiscoveryManager');
const { FlowManager } = require('./managers/FlowManager');
const { SystemInstruction } = require('./SystemInstruction');
const {
  normalizeAccessMode,
  normalizeHomeName,
  buildServerSlug,
  SETTINGS_KEYS
} = require('./mcp/MCPFeatureConfig');

/**
 * HomeyMCPAdapter
 *
 * Bridges Homey's runtime APIs with the MCP (Model Context Protocol) tool interface
 * consumed by GeminiClient. Each public method corresponds to one MCP tool that
 * Gemini can invoke. Tool schemas are defined in {@link module:ToolSchema}.
 * Command scheduling is delegated to {@link Scheduler}.
 */
class HomeyMCPAdapter {

  /**
   * Creates a new HomeyMCPAdapter instance.
   *
   * @public
   * @param {import('homey')} homey - The Homey app instance.
   */
  constructor(homey) {
    this.homey = homey;

    /** @type {?HomeyAPIV3Local} Cached Homey API instance, initialised on first use */
    this.api = null;

    // Load reference file for device class validation and suggestions
    try {
      const classesPath = path.join(__dirname, 'homey_device_classes.json');
      this.deviceClasses = JSON.parse(fs.readFileSync(classesPath, 'utf8'));
    } catch (error) {
      this.homey.log('Warning: Could not load reference files:', error.message);
      this.deviceClasses = { classes: {} };
    }

    /** @type {Scheduler} Handles timed command execution */
    this.scheduler = new Scheduler(homey);
    
    /** @type {DeviceManager} Handles device operations */
    this.deviceManager = new DeviceManager(homey, this);
    
    /** @type {DiscoveryManager} Handles discovery operations */
    this.discoveryManager = new DiscoveryManager(homey, this);
    
    /** @type {FlowManager} Handles flow operations */
    this.flowManager = new FlowManager(homey, this);

    /** @type {?{ detectedHomeName: string, rootZoneName: ?string, systemName: ?string, homeyIdShort: ?string, cachedAt: number }} */
    this._identityCache = null;
  }

  // ── Public Methods ──────────────────────────────────────────────────────────

  /**
   * Resolves the identity of this Homey Pro instance for multi-Homey MCP disambiguation.
   * Combines optional user settings (`mcp_server_home_name`, `mcp_server_is_primary_home`)
   * with auto-detected Homey metadata (root zone name, system name, and short Homey ID).
   *
   * @public
   * @param {boolean} [forceRefresh=false] - Bypass the 5-minute metadata cache when `true`.
   * @returns {Promise<{
   *   homeName: string,
   *   configuredHomeName: string,
   *   detectedHomeName: string,
   *   rootZoneName: ?string,
   *   systemName: ?string,
   *   homeyIdShort: ?string,
   *   isPrimaryHome: boolean,
   *   serverSlug: string
   * }>} Resolved Homey instance identity metadata.
   * @example
   * const identity = await mcpAdapter.getHomeIdentity();
   * // { homeName: 'Casa al Mare', isPrimaryHome: false, serverSlug: 'homey-casa-al-mare', ... }
   */
  async getHomeIdentity(forceRefresh = false) {
    const configuredHomeName = normalizeHomeName(this.homey?.settings?.get(SETTINGS_KEYS.HOME_NAME));
    const isPrimaryHome = this.homey?.settings?.get(SETTINGS_KEYS.IS_PRIMARY_HOME) === true;

    const IDENTITY_CACHE_TTL_MS = 5 * 60 * 1000;
    const cacheValid = !forceRefresh &&
      this._identityCache &&
      (Date.now() - this._identityCache.cachedAt) < IDENTITY_CACHE_TTL_MS;

    if (!cacheValid) {
      let rootZoneName = null;
      let systemName = null;
      let homeyIdShort = null;

      try {
        const homeyId = await this.homey?.cloud?.getHomeyId?.();
        if (typeof homeyId === 'string' && homeyId.length > 0) {
          homeyIdShort = homeyId.slice(-6);
        }
      } catch (err) {
        // Non-fatal: continue without cloud ID
      }

      try {
        await this.initialize();
      } catch (err) {
        this.homey?.log?.('[HomeyMCPAdapter:getHomeIdentity] Could not initialize Homey API:', err.message);
      }

      try {
        if (this.api?.system?.getSystemName) {
          const rawSysName = await this.api.system.getSystemName();
          const sysCandidate = typeof rawSysName === 'string'
            ? rawSysName
            : (rawSysName && typeof rawSysName.name === 'string' ? rawSysName.name : '');
          if (sysCandidate.trim()) {
            systemName = normalizeHomeName(sysCandidate) || null;
          }
        }
        if (!systemName && this.api?.system?.getInfo) {
          const sysInfo = await this.api.system.getInfo();
          const infoCandidate = sysInfo && (sysInfo.name || sysInfo.hostname);
          if (typeof infoCandidate === 'string' && infoCandidate.trim()) {
            systemName = normalizeHomeName(infoCandidate) || null;
          }
        }
      } catch (err) {
        this.homey?.log?.('[HomeyMCPAdapter:getHomeIdentity] Could not read Homey system name:', err.message);
      }

      try {
        if (this.api?.zones?.getZones) {
          const zones = await this.api.zones.getZones();
          const rootZone = Object.values(zones || {}).find(z => z && !z.parent && typeof z.name === 'string');
          if (rootZone) {
            rootZoneName = normalizeHomeName(rootZone.name) || null;
          }
        }
      } catch (err) {
        this.homey?.log?.('[HomeyMCPAdapter:getHomeIdentity] Could not read Homey zones:', err.message);
      }

      const detectedHomeName = systemName || rootZoneName || '';
      this._identityCache = {
        detectedHomeName,
        rootZoneName,
        systemName,
        homeyIdShort,
        cachedAt: Date.now()
      };
    }

    const { detectedHomeName, rootZoneName, systemName, homeyIdShort } = this._identityCache;
    const homeName = configuredHomeName || detectedHomeName || 'Homey Pro';
    const serverSlug = buildServerSlug(homeName, 'homey-pro');

    return {
      homeName,
      configuredHomeName,
      detectedHomeName,
      rootZoneName,
      systemName,
      homeyIdShort,
      isPrimaryHome,
      serverSlug
    };
  }

  /**
   * Initialises the HomeyAPI instance (idempotent).
   */
  async initialize() {
    if (!this.api) {
      this._sessionToken = await this.homey.api.getOwnerApiToken();
      this._localUrl = await this.homey.api.getLocalUrl();

      this.api = new HomeyAPIV3Local({
        token: this._sessionToken,
        baseUrl: this._localUrl,
        strategy: [],
        properties: {
          id: await this.homey.cloud.getHomeyId(),
          softwareVersion: this.homey.version,
        },
      });
    }
  }

  /**
   * Returns the full list of MCP tool definitions consumed by GeminiClient.
   */
  async listTools() {
    return { tools: getTools() };
  }

  /**
   * Dispatches an MCP tool call to the corresponding adapter method.
   */
  async callTool(name, args) {
    try {
      if (name === 'get_homey_context') {
        const envCtx = SystemInstruction.getEnvironmentContext(this.homey);
        const accessMode = normalizeAccessMode(this.homey?.settings?.get(SETTINGS_KEYS.ACCESS_MODE));
        const customInstructions = this.homey?.settings?.get('gemini_custom_instructions') || '';
        const homeIdentity = await this.getHomeIdentity();
        const response = {
          success: true,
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
            hasCustomInstructions: Boolean(customInstructions && customInstructions.trim().length > 0),
            accessMode
          }
        };
        if (args && args.includeInstructions === true) {
          response.systemInstructions = SystemInstruction.buildForMCP(this.homey, { accessMode, homeIdentity });
        }
        return response;
      }

      await this.initialize();

      switch (name) {
        case 'control_device':
          return await this.deviceManager.controlDevice(args.deviceName, args.capability, args.value, args.deviceId || null);
        case 'trigger_flow':
          return await this.flowManager.triggerFlow(args.flowName, args.args);
        case 'get_device_state':
          return await this.deviceManager.getDeviceState(args.deviceName, args.deviceId);
        case 'discover_resources':
        case 'discover_devices': // Backward-compatible alias
          if (args.query) {
            return await this.discoveryManager.searchDevices(args.query, args.includeHiddenGrouped);
          }
          if (args.type === 'app') return await this.discoveryManager.listInstalledApps();
          if (args.type === 'system') return await this.discoveryManager.listSystemManagers();
          if (args.zoneName && args.deviceClass) {
            return await this.discoveryManager.listDevicesByClassInZone(args.deviceClass, args.zoneName, args.includeHiddenGrouped);
          } else if (args.zoneName) {
            return await this.discoveryManager.listDevicesInZone(args.zoneName, args.includeHiddenGrouped);
          } else if (args.deviceClass) {
            return await this.discoveryManager.listDevicesByClass(args.deviceClass, args.includeHiddenGrouped);
          }
          return await this.discoveryManager.listAllDevices(args.includeHiddenGrouped);
        case 'list_zones':
          return await this.discoveryManager.listZones();
        case 'get_home_summary':
          if (args.deviceClass) {
            return await this.discoveryManager.getDevicesStatusByClass(args.deviceClass, args.zone || null, args.includeHiddenGrouped);
          } else if (args.zone) {
            return await this.discoveryManager.getDeviceCountByZone(args.zone, args.includeHiddenGrouped);
          }
          return await this.discoveryManager.getDeviceCountByZone(null, args.includeHiddenGrouped);
        case 'manage_schedule':
          if (args.action === 'list') {
            const list = await this.scheduler.listScheduledCommands();
            return { success: true, count: list.length, schedules: list };
          }
          if (args.action === 'cancel') {
            if (!args.scheduleId) {
              return { success: false, error: "Missing required parameter 'scheduleId' for cancel action." };
            }
            return await this.scheduler.cancelScheduledCommand(args.scheduleId);
          }
          return await this.scheduler.scheduleCommand(args.command, args.executeAt, args.description, args.toolCall || null);
        case 'schedule_command': // Backward-compatible alias
          return await this.scheduler.scheduleCommand(args.command, args.executeAt, args.description, args.toolCall || null);
        case 'discover_flows':
          if (args.flowName) {
            return await this.flowManager.getFlowInfo(args.flowName);
          }
          return await this.flowManager.listFlows(args.enabled, args.folder, args.type, args.includeHealth, args.health);
        case 'search_devices': // Backward-compatible alias
          return await this.discoveryManager.searchDevices(args.query);
        case 'discover_flow_cards':
          return await this.flowManager.discoverFlowCards({
            cardType: args.cardType || 'action',
            deviceName: args.deviceName,
            deviceId: args.deviceId,
            filterByApp: args.ownerUri // keeping back-compat
          });
        case 'list_device_actions':
          return await this.flowManager.discoverFlowCards({ cardType: 'action', deviceName: args.deviceName, deviceId: args.deviceId });
        case 'run_action_card':
          return await this.flowManager.runActionCard(args.deviceName || null, args.cardId, args.args, args.deviceId || null, args.ownerUri || null);
        case 'get_device_image':
          return await this.deviceManager.getDeviceImage(args.deviceName, args.deviceId);
        case 'get_device_logs':
          if (!args.logId) {
            return await this.deviceManager.getDeviceHistory(args.deviceName, args.deviceId);
          }
          if (!args.resolution) {
            return {
              success: false,
              error: `Missing required parameter 'resolution' for log retrieval. Valid values: 'last24Hours', 'last7Days', 'last14Days', 'last31Days', 'last6Months', 'last1Years', 'last5Years'.`,
              availableResolutions: ['last24Hours', 'last7Days', 'last14Days', 'last31Days', 'last6Months', 'last1Years', 'last5Years']
            };
          }
          return await this.deviceManager.getLogEntries(args.deviceName, args.logId, args.resolution, args.deviceId);
        case 'manage_flow':
          return await this.flowManager.manageFlow(args);
        case 'manage_advanced_flow':
          return await this.flowManager.manageAdvancedFlow(args);
        case 'discover_flow_details':
          return await this.flowManager.discoverFlowDetails(args.flowId, args.flowName);
        case 'manage_device_firmware':
          return await this.deviceManager.manageDeviceFirmware(args);
        default:
          return { success: false, error: `Unknown tool: ${name}` };
      }
    } catch (error) {
      return { success: false, error: error.message, stack: error.stack };
    }
  }

  /**
   * Cleans up HomeyAPI resources.
   *
   * @public
   * @returns {Promise<void>}
   */
  async cleanup() {
    if (this.scheduler) {
      this.scheduler.cleanup();
    }
    this.api = null;
  }
  
  /**
   * Restores scheduled commands.
   *
   * @public
   * @returns {Promise<void>}
   */
  async restoreScheduledCommands() {
    return await this.scheduler.restoreScheduledCommands();
  }
}

module.exports = { HomeyMCPAdapter };
