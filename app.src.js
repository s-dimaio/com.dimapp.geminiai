'use strict';

const Homey = require('homey');
const crypto = require('crypto');
const { Readable } = require('stream');
const { GeminiClient } = require('./lib/GeminiClient');
const { HomeyMCPAdapter } = require('./lib/HomeyMCPAdapter');
const { MCPProtocolHandler } = require('./lib/mcp/MCPProtocolHandler');
const { MCPHttpServer } = require('./lib/mcp/MCPHttpServer');
const {
  isMcpFeatureEnabled,
  SETTINGS_KEYS,
  normalizePort,
  normalizeAccessMode
} = require('./lib/mcp/MCPFeatureConfig');
const ModelConfig = require('./lib/ModelConfig');
const { PromptManager } = require('./lib/managers/PromptManager');
const LogManager = require('./lib/LogManager');

module.exports = class GeminiApp extends Homey.App {

  /**
   * Exposes the PromptManager instance for Web API endpoints and Flow cards.
   *
   * @public
   * @type {PromptManager}
   */
  get promptManager() {
    if (!this._promptManager) {
      this._promptManager = new PromptManager(this.homey);
    }
    return this._promptManager;
  }

  /**
   * Exposes the LogManager instance for Web API endpoints and diagnostic logging.
   *
   * @public
   * @type {LogManager}
   */
  get logManager() {
    return this._logManager;
  }

  /**
   * Returns the LogManager instance for Web API endpoints.
   *
   * @public
   * @returns {LogManager}
   */
  getLogManager() {
    return this._logManager;
  }

  /**
   * Exposes the ModelConfig module for Web API endpoints and UI configuration.
   *
   * @public
   * @type {typeof import('./lib/ModelConfig')}
   */
  get modelConfig() {
    return ModelConfig;
  }

  /**
   * Exposes the shared HomeyMCPAdapter singleton for Web API, GeminiClient, and External MCP Server.
   *
   * @public
   * @type {HomeyMCPAdapter}
   */
  get mcpAdapter() {
    if (!this._mcpAdapter) {
      this._mcpAdapter = new HomeyMCPAdapter(this.homey);
    }
    return this._mcpAdapter;
  }

  /**
   * Exposes the FlowManager instance for Web API endpoints and backup management.
   * Reuses the shared HomeyMCPAdapter singleton when initialized.
   *
   * @public
   * @type {import('./lib/managers/FlowManager')}
   */
  get flowManager() {
    if (this._mcpAdapter?.flowManager) {
      return this._mcpAdapter.flowManager;
    }
    if (this.geminiClient?.mcpAdapter?.flowManager) {
      return this.geminiClient.mcpAdapter.flowManager;
    }
    if (!this._standaloneFlowManager) {
      this._standaloneMcpAdapter = new HomeyMCPAdapter(this.homey);
      this._standaloneFlowManager = this._standaloneMcpAdapter.flowManager;
    }
    return this._standaloneFlowManager;
  }

  /**
   * onInit is called when the app is initialized.
   */
  async onInit() {
    // Initialize LogManager first to capture all startup logs
    this._logManager = new LogManager(this);
    await this._logManager.init();

    this.log('[onInit] GeminiApp has been initialized');

    // Automatically migrate any deprecated or preview models in settings
    ModelConfig.migrateSettings(this.homey);

    // Initialize PromptManager
    this._promptManager = new PromptManager(this.homey);

    // Initialize shared HomeyMCPAdapter singleton (available even without Gemini API key)
    this._mcpAdapter = new HomeyMCPAdapter(this.homey);

    // Initialize the GeminiClient once at startup
    this.initializeGeminiClient();

    // Restore scheduled commands after restart
    await this._mcpAdapter.restoreScheduledCommands();

    // Initialize External MCP Server only when enabled by central feature gate
    if (isMcpFeatureEnabled()) {
      await this._initializeMcpServer();
    } else {
      this.log('[onInit] External MCP Server feature is DISABLED by configuration');
    }

    // Listen for settings changes to re-initialize the client.
    // Store the reference so it can be removed in onUninit() to avoid
    // accessing a destroyed app instance after a ready_timeout crash.
    this._settingsListener = (key) => {
      if (key === 'debug_logging_enabled') {
        const isEnabled = Boolean(this.homey.settings.get('debug_logging_enabled'));
        this._logManager.setDebugEnabled(isEnabled);
        return;
      }
      if (key && key.startsWith('mcp_server_')) {
        if (isMcpFeatureEnabled()) {
          this._reconcileMcpServerState(key).catch((err) => {
            this.error('[settingsListener] Error reconciling MCP Server state:', err.message);
          });
        }
        return;
      }
      if (key === 'gemini_api_key' || key === 'gemini_model' || key === 'gemini_model_chat' || key === 'gemini_model_sh_generic' || key === 'gemini_model_sh_flow' || key === 'gemini_custom_instructions' || key === 'gemini_enable_google_search' || key === 'gemini_include_hidden_grouped' || key === 'gemini_auto_document_flows') {
        this.log(`[onInit] Setting ${key} changed, re-initializing GeminiClient`);
        this.initializeGeminiClient();
      }
    };
    this.homey.settings.on('set', this._settingsListener);

    // Register flow triggers
    this.registerGeminiTriggers();

    // Register flow cards
    this.registerSendPromptActionCard();
    await this.registerSendPromptWithImageActionCard();
    this.registerMCPCommandActionCard();
    this.registerSeedConversationContextCard();
    //this.registerScheduledCommandExecutedTriggerCard();

    // Register condition cards
    this.registerEvaluatePromptConditionCard();
    await this.registerEvaluatePromptWithImageConditionCard();
    this.registerEvaluateMcpCommandConditionCard();
  }

  /**
   * Registers the Gemini response trigger cards
   */
  registerGeminiTriggers() {
    this.geminiResponseReadyTrigger = this.homey.flow.getTriggerCard('gemini_response_ready');
    this.geminiImageResponseReadyTrigger = this.homey.flow.getTriggerCard('gemini_image_response_ready');
    this.log('[registerGeminiTriggers] Asynchronous response triggers registered');
  }

  /**
   * Initialize the GeminiClient with the API key from settings
   */
  initializeGeminiClient() {
    const apiKey = this.homey.settings.get('gemini_api_key');
    const oldSmartHomeModel = this.homey.settings.get('gemini_model');
    const storedShGeneric = this.homey.settings.get('gemini_model_sh_generic') || oldSmartHomeModel;
    const storedShFlow = this.homey.settings.get('gemini_model_sh_flow') || oldSmartHomeModel;
    const storedChat = this.homey.settings.get('gemini_model_chat');

    const shGenericModel = ModelConfig.resolveModel('shGeneric', storedShGeneric);
    const shFlowModel = ModelConfig.resolveModel('shFlow', storedShFlow);
    const chatModel = ModelConfig.resolveModel('chat', storedChat);
    const customInstructions = this.homey.settings.get('gemini_custom_instructions');
    const enableGoogleSearch = this.homey.settings.get('gemini_enable_google_search') === true;
    const autoDocumentFlows = this.homey.settings.get('gemini_auto_document_flows') === true;

    if (!apiKey) {
      this.log('[initializeGeminiClient] API key not found in settings - app will function but Gemini flows will fail until API key is configured');
      return;
    }

    this.geminiClient = new GeminiClient(apiKey, {
      homey: this.homey,
      mcpAdapter: this.mcpAdapter,
      shGenericModel: shGenericModel,
      shFlowModel: shFlowModel,
      chatModel: chatModel,
      customInstructions: customInstructions,
      enableGoogleSearch: enableGoogleSearch,
      autoDocumentFlows: autoDocumentFlows
    });
    this.log(`[initializeGeminiClient] GeminiClient initialized successfully. Chat: ${chatModel}, Generic: ${shGenericModel}, Flow: ${shFlowModel}`);
  }

  /**
   * onUninit is called when the app is destroyed
   */
  async onUninit() {
    this.log('[onUninit] GeminiApp is being destroyed');

    // Remove the settings listener to prevent it from firing after the app
    // instance has been destroyed (which would cause a "Cannot access this.homey.app" error).
    if (this._settingsListener) {
      this.homey.settings.off('set', this._settingsListener);
      this._settingsListener = null;
    }

    // Stop External MCP HTTP server if running
    if (this._mcpServer) {
      await this._mcpServer.stop();
      this._mcpServer = null;
    }

    // Cleanup scheduler timers and HomeyAPI resources
    if (this._mcpAdapter) {
      await this._mcpAdapter.cleanup();
      this._mcpAdapter = null;
    } else if (this.geminiClient && this.geminiClient.mcpAdapter) {
      await this.geminiClient.mcpAdapter.cleanup();
    }

    // Teardown LogManager and restore original console methods
    if (this._logManager) {
      this._logManager.destroy();
      this._logManager = null;
    }
  }

  /**
   * Register the "Send Prompt" action card (text only)
   */
  registerSendPromptActionCard() {
    this.sendPromptActionCard = this.homey.flow.getActionCard("send-prompt");

    this.sendPromptActionCard.registerArgumentAutocompleteListener('saved_prompt', async (query) => {
      return this.promptManager.getAutocompleteOptions(query);
    });

    this.sendPromptActionCard.registerRunListener(async (args) => {
      this.log(`[sendPromptActionCard] Args: ${JSON.stringify(args, null, 2)}`);

      try {
        const prompt = this.promptManager.resolveFlowPrompt(args, 'prompt');
        this.log(`[sendPromptActionCard] Prompt: ${prompt}`);

        // Check if GeminiClient is initialized
        if (!this.geminiClient) {
          throw new Error(this.homey.__("prompt.error.noapi") || 'Gemini API key not configured in app settings');
        }

        const text = await this.geminiClient.generateText(prompt);
        this.log(`[sendPromptActionCard] Response: ${text}`);

        // Trigger the asynchronous event
        this.geminiResponseReadyTrigger.trigger({ response: text })
          .catch(err => this.error('[sendPromptActionCard] Error triggering gemini_response_ready:', err));

        return { answer: text };

      } catch (error) {
        return this.handleFlowError('[sendPromptActionCard]', error);
      }
    });
  }

  /**
   * Register the "Send Prompt with Image" action card (multimodal: text + image).
   *
   * To handle concurrent flow executions correctly, a fixed pool of Homey Image
   * objects is pre-allocated once at registration time. The size of the pool is
   * read from user settings (default 4). Each run selects a slot from the pool
   * using an atomic round-robin counter (safe in Node.js single-threaded
   * environment) and updates only that slot's stream. This guarantees:
   *
   * - **No race condition**: concurrent runs write to distinct slots and return distinct
   *   image objects, so each token always serves the correct, isolated buffer.
   * - **No memory leak**: the pool has a fixed size and is never grown at runtime.
   * - **Backwards compatibility**: a single (non-concurrent) run behaves identically to
   *   the previous single-image approach.
   */
  async registerSendPromptWithImageActionCard() {
    // Read the pool size from settings, fallback to 4 if invalid or undefined.
    const poolSizeSetting = this.homey.settings.get('gemini_image_pool_size');
    let poolSize = parseInt(poolSizeSetting, 10);
    if (isNaN(poolSize) || poolSize < 1) {
      poolSize = 4;
    }

    // Pre-allocate the image pool. Each slot is a long-lived Homey Image object
    // that is reused across all flow runs assigned to it.
    this._imagePool = await Promise.all(
      Array.from({ length: poolSize }, () => this.homey.images.createImage())
    );
    // Round-robin counter. Incremented synchronously before any await, so each
    // concurrent run is guaranteed to receive a different slot index.
    this._imagePoolIndex = 0;
    this.log(`[sendPromptWithImageActionCard] Image pool ready (${poolSize} slots)`);

    this.sendPromptWithImageActionCard = this.homey.flow.getActionCard("send-prompt-with-image");

    this.sendPromptWithImageActionCard.registerArgumentAutocompleteListener('saved_prompt', async (query) => {
      return this.promptManager.getAutocompleteOptions(query);
    });

    this.sendPromptWithImageActionCard.registerRunListener(async (args) => {
      this.log(`[sendPromptWithImageActionCard] Args: ${JSON.stringify(args, null, 2)}`);

      try {
        const prompt = this.promptManager.resolveFlowPrompt(args, 'prompt');
        const imageToken = args.droptoken;

        this.log(`[sendPromptWithImageActionCard] Prompt: ${prompt}`);

        // Check if GeminiClient is initialized
        if (!this.geminiClient) {
          throw new Error(this.homey.__("prompt.error.noapi") || 'Gemini API key not configured in app settings');
        }

        // Validate image token
        this.validateImageToken(imageToken);

        // Atomically claim a slot from the pool before the first await.
        // Because this line is synchronous, no two concurrent runs can ever
        // receive the same slotIndex in the same tick.
        const slotIndex = this._imagePoolIndex % poolSize;
        this._imagePoolIndex++;
        const slotImage = this._imagePool[slotIndex];
        this.log(`[sendPromptWithImageActionCard] Using image pool slot ${slotIndex}`);

        // Get the image stream and convert to buffer.
        // The buffer is captured here, before the Gemini API call, to ensure the image
        // that is later returned in the token is the exact same frame sent to the API.
        // This prevents a race condition where cameras that overwrite snapshots at regular
        // intervals could cause the returned token to show a different frame than the one
        // Gemini analyzed.
        const imageStream = await imageToken.getStream();
        this.log(`[sendPromptWithImageActionCard] Image stream received - contentType: ${imageStream.contentType}, filename: ${imageStream.filename}`);

        const imageBuffer = await GeminiClient.streamToBuffer(imageStream);
        this.log(`[sendPromptWithImageActionCard] Image buffer created, size: ${imageBuffer.length} bytes`);

        const mimeType = imageStream.contentType || 'image/jpeg';

        // Update this run's dedicated slot with the captured buffer, then notify
        // Homey that the slot's content has changed. Only this slot's stream
        // callback is written — other concurrent runs' slots are untouched.
        slotImage.setStream(async (outStream) => {
          Readable.from(imageBuffer).pipe(outStream);
        });
        await slotImage.update();

        // Generate response
        const text = await this.geminiClient.generateTextWithImage(prompt, imageBuffer, mimeType);
        this.log(`[sendPromptWithImageActionCard] Response: ${text}`);

        // Trigger the asynchronous event with this run's dedicated slot image
        this.geminiImageResponseReadyTrigger.trigger({
          response: text,
          image: slotImage
        }).catch(err => this.error('[sendPromptWithImageActionCard] Error triggering gemini_image_response_ready:', err));

        return {
          answer: text,
          analyzed_image: slotImage
        };

      } catch (error) {
        return this.handleFlowError('[sendPromptWithImageActionCard]', error);
      }
    });
  }

  /**
   * Validate that a valid image token is provided
   * @param {*} imageToken - The image token to validate
   * @throws {Error} If imageToken is invalid or multiple images are provided
   */
  validateImageToken(imageToken) {
    if (!imageToken) {
      throw new Error(this.homey.__("prompt.error.noimage"));
    }

    if (Array.isArray(imageToken) && imageToken.length > 1) {
      throw new Error(this.homey.__("prompt.error.multipleimages"));
    }
  }

  /**
   * Centralized error handling for flow card errors.
   * Logs full technical details for debugging while returning clear,
   * conversational, localized error messages to Homey.
   *
   * @public
   * @param {string} context - The context where the error occurred
   * @param {Error} error - The error object
   * @throws {Error} A user-friendly, conversational error message
   */
  handleFlowError(context, error) {
    this.error(`${context} Error:`, error);

    const rawMessage = error.message || '';
    let cleanMessage = rawMessage;

    // Extract clean message if error.message contains an ApiError JSON dump
    try {
      const jsonStart = rawMessage.indexOf('{');
      if (jsonStart !== -1) {
        const parsed = JSON.parse(rawMessage.slice(jsonStart));
        if (parsed.error?.message) {
          cleanMessage = parsed.error.message;
        }
      }
    } catch (_) {
      // Keep raw message if JSON parsing fails
    }

    // Extract localized error message from Google API error details if available
    if (Array.isArray(error.errorDetails)) {
      const localized = error.errorDetails.find(
        d => d['@type'] === 'type.googleapis.com/google.rpc.LocalizedMessage' && d.message
      );
      if (localized) {
        cleanMessage = localized.message;
      }
    }

    this.error(`${context} Error details: ${cleanMessage}`);

    // If error is already a specific validation message from PromptManager, preserve it directly
    if (rawMessage === this.homey.__("prompt.error.both_prompts_provided") ||
      rawMessage === this.homey.__("prompt.error.empty_prompt") ||
      rawMessage === this.homey.__("prompt.error.saved_prompt_not_found")) {
      throw error;
    }

    // Check for specific error types and provide conversational localized messages
    const errorStr = (rawMessage + ' ' + (error.stack || '')).toLowerCase();
    const errorDetails = JSON.stringify(error).toLowerCase();

    // 1. Model deprecated / no longer available / not found (404)
    if (errorStr.includes('404') ||
      errorStr.includes('not_found') ||
      errorStr.includes('no longer available') ||
      errorStr.includes('is not found') ||
      errorDetails.includes('not_found') ||
      errorDetails.includes('no longer available')) {
      throw new Error(this.homey.__("prompt.error.model_not_available"));
    }

    // 2. Rate limit / quota exceeded errors (429)
    if (errorStr.includes('429') ||
      errorStr.includes('quota') ||
      errorStr.includes('resource_exhausted') ||
      errorDetails.includes('429') ||
      errorDetails.includes('resource_exhausted')) {
      throw new Error(this.homey.__("prompt.error.rate_limit_exceeded"));
    }

    // 3. Service Unavailable / High Demand (503)
    if (errorStr.includes('503') ||
      errorStr.includes('service unavailable') ||
      errorStr.includes('high demand') ||
      errorDetails.includes('503') ||
      errorDetails.includes('service_unavailable')) {
      throw new Error(this.homey.__("prompt.error.service_unavailable"));
    }

    // 4. Content blocked by safety filters
    if (errorStr.includes('blocked') ||
      errorStr.includes('safety') ||
      errorDetails.includes('blocked_reason')) {
      throw new Error(this.homey.__("prompt.error.content_blocked"));
    }

    // 5. API key invalid / unauthenticated (400 / 401 / 403)
    if (errorStr.includes('api_key_invalid') ||
      errorStr.includes('invalid api key') ||
      errorStr.includes('api key not valid') ||
      errorStr.includes('unauthenticated') ||
      errorStr.includes('401') ||
      errorStr.includes('403') ||
      (errorStr.includes('400') && (errorStr.includes('key') || errorStr.includes('api_key')))) {
      throw new Error(this.homey.__("prompt.error.api_key_invalid"));
    }

    // 6. Request Timeout errors (504, DEADLINE_EXCEEDED, UND_ERR_HEADERS_TIMEOUT, HeadersTimeoutError, AbortError, connect timeout)
    if (errorStr.includes('504') ||
      errorStr.includes('deadline_exceeded') ||
      errorStr.includes('deadline expired') ||
      errorStr.includes('deadline') ||
      errorStr.includes('headerstimeouterror') ||
      errorStr.includes('headers timeout') ||
      errorStr.includes('und_err_headers_timeout') ||
      errorStr.includes('timed out') ||
      errorStr.includes('etimedout') ||
      errorStr.includes('timeout') ||
      errorStr.includes('aborterror') ||
      errorDetails.includes('504') ||
      errorDetails.includes('deadline_exceeded') ||
      error?.cause?.code === 'UND_ERR_HEADERS_TIMEOUT' ||
      error?.cause?.name === 'HeadersTimeoutError') {
      throw new Error(this.homey.__("prompt.error.timeout"));
    }

    // 7. Network / connection errors
    if (errorStr.includes('econnreset') ||
      errorStr.includes('enotfound') ||
      errorStr.includes('fetch failed')) {
      throw new Error(this.homey.__("prompt.error.network_error"));
    }

    // Generic error fallback with cleaned message
    throw new Error(this.homey.__("prompt.error.generic", { error: cleanMessage }));
  }

  /**
   * Register the "Seed Conversation Context" action card.
   * Injects a message into the conversation memory so that the next
   * MCP command already has conversational context.
   */
  registerSeedConversationContextCard() {
    this.seedContextCard = this.homey.flow.getActionCard('seed-conversation-context');
    this.seedContextCard.registerRunListener(async (args) => {
      this.log(`[seedContextCard] Context: ${args.context}`);

      try {
        if (!this.geminiClient) {
          throw new Error(this.homey.__('prompt.error.noapi') || 'Gemini API key not configured in app settings');
        }

        const context = args.context;
        this.geminiClient.seedConversationContext(context);
        this.log(`[seedContextCard] Context injected successfully`);

        return { success: true };
      } catch (error) {
        this.error('[seedContextCard] Error:', error);
        return { success: false };
      }
    });
  }

  /**
   * Registers and initialises the 'scheduled_command_executed' flow trigger card.
   *
   * In Homey SDK 3 trigger cards must be obtained via {@link Homey.FlowManager.getTriggerCard}
   * during app initialisation so that the Flow Engine can match and route the
   * card to any flows that use it as a trigger. Without this call the card is
   * unknown to the runtime and `.trigger()` calls from {@link Scheduler}
   * will silently fail to activate matching flows.
   *
   * The card exposes four tokens: `timer_id`, `command`, `success`, `response`.
   *
   * @public
   * @returns {void}
   */
  registerScheduledCommandExecutedTriggerCard() {
    this.scheduledCommandExecutedTrigger = this.homey.flow.getTriggerCard('scheduled_command_executed');
    this.log('[registerScheduledCommandExecutedTriggerCard] Trigger card "scheduled_command_executed" registered');
  }

  /**
   * Register the "Execute MCP Command" action card (function calling with MCP)
   */
  registerMCPCommandActionCard() {
    this.mcpCommandCard = this.homey.flow.getActionCard("send-mcp-command");

    this.mcpCommandCard.registerArgumentAutocompleteListener('saved_prompt', async (query) => {
      return this.promptManager.getAutocompleteOptions(query);
    });

    this.mcpCommandCard.registerRunListener(async (args) => {
      this.log(`[mcpCommandCard] Args: ${JSON.stringify(args, null, 2)}`);

      try {
        const command = this.promptManager.resolveFlowPrompt(args, 'command');
        this.log(`[mcpCommandCard] Executing MCP command: ${command}`);

        // Check if GeminiClient is initialized
        if (!this.geminiClient) {
          throw new Error(this.homey.__("prompt.error.noapi") || 'Gemini API key not configured in app settings');
        }

        // Generate response with MCP function calling
        const result = await this.geminiClient.generateTextWithMCP(command);
        this.log(`[mcpCommandCard] Response: ${result.response}, Success: ${result.success}, TimerId: ${result.timerId || 'none'}`);

        return {
          response: result.response,
          success: result.success,
          timer_id: result.timerId || ''
        };

      } catch (error) {
        return this.handleFlowError('[mcpCommandCard]', error);
      }
    });
  }

  /**
   * Registers and initialises the 'evaluate-prompt' condition card.
   *
   * Evaluates a plain-text yes/no question using the Conversational AI model.
   * The condition is `true` when Gemini answers YES. If Gemini determines that
   * the question is ambiguous or unanswerable as a binary condition, the run
   * listener throws a localised error containing the dynamic explanation
   * provided by Gemini.
   *
   * @public
   * @returns {void}
   */
  registerEvaluatePromptConditionCard() {
    this.evaluatePromptConditionCard = this.homey.flow.getConditionCard('evaluate-prompt');

    this.evaluatePromptConditionCard.registerArgumentAutocompleteListener('saved_prompt', async (query) => {
      return this.promptManager.getAutocompleteOptions(query);
    });

    this.evaluatePromptConditionCard.registerRunListener(async (args) => {
      this.log(`[evaluatePromptConditionCard] Args: ${JSON.stringify(args, null, 2)}`);

      try {
        const prompt = this.promptManager.resolveFlowPrompt(args, 'prompt');
        this.log(`[evaluatePromptConditionCard] Prompt: ${prompt}`);

        if (!this.geminiClient) {
          throw new Error(this.homey.__('prompt.error.noapi'));
        }

        const result = await this.geminiClient.evaluateCondition(prompt);
        this.log(`[evaluatePromptConditionCard] isAnswerable=${result.isAnswerable}, result=${result.result}, explanation="${result.explanation || ''}"`);

        if (!result.isAnswerable) {
          throw new Error(
            this.homey.__('prompt.error.not_answerable', { explanation: result.explanation })
          );
        }

        return result.result;
      } catch (error) {
        return this.handleFlowError('[evaluatePromptConditionCard]', error);
      }
    });
  }

  /**
   * Registers and initialises the 'evaluate-prompt-with-image' condition card.
   *
   * Evaluates a yes/no question about an image using the Conversational AI model.
   * Image handling mirrors the 'send-prompt-with-image' action card: a fixed
   * pool of Homey Image objects is pre-allocated at registration time to support
   * concurrent flow executions without race conditions or memory leaks.
   *
   * @public
   * @returns {Promise<void>}
   */
  async registerEvaluatePromptWithImageConditionCard() {
    const poolSizeSetting = this.homey.settings.get('gemini_image_pool_size');
    let poolSize = parseInt(poolSizeSetting, 10);
    if (isNaN(poolSize) || poolSize < 1) {
      poolSize = 4;
    }

    this._conditionImagePool = await Promise.all(
      Array.from({ length: poolSize }, () => this.homey.images.createImage())
    );
    this._conditionImagePoolIndex = 0;
    this.log(`[evaluatePromptWithImageConditionCard] Image pool ready (${poolSize} slots)`);

    this.evaluatePromptWithImageConditionCard = this.homey.flow.getConditionCard('evaluate-prompt-with-image');

    this.evaluatePromptWithImageConditionCard.registerArgumentAutocompleteListener('saved_prompt', async (query) => {
      return this.promptManager.getAutocompleteOptions(query);
    });

    this.evaluatePromptWithImageConditionCard.registerRunListener(async (args) => {
      this.log(`[evaluatePromptWithImageConditionCard] Args: ${JSON.stringify(args, null, 2)}`);

      try {
        const prompt = this.promptManager.resolveFlowPrompt(args, 'prompt');
        this.log(`[evaluatePromptWithImageConditionCard] Prompt: ${prompt}`);

        if (!this.geminiClient) {
          throw new Error(this.homey.__('prompt.error.noapi'));
        }

        const imageToken = args.droptoken;
        this.validateImageToken(imageToken);

        const slotIndex = this._conditionImagePoolIndex % poolSize;
        this._conditionImagePoolIndex++;

        const imageStream = await imageToken.getStream();
        this.log(`[evaluatePromptWithImageConditionCard] Image received - contentType: ${imageStream.contentType}`);

        const imageBuffer = await GeminiClient.streamToBuffer(imageStream);
        const mimeType = imageStream.contentType || 'image/jpeg';

        this.log(`[evaluatePromptWithImageConditionCard] Image buffer: ${imageBuffer.length} bytes, slot: ${slotIndex}`);

        const result = await this.geminiClient.evaluateConditionWithImage(prompt, imageBuffer, mimeType);
        this.log(`[evaluatePromptWithImageConditionCard] isAnswerable=${result.isAnswerable}, result=${result.result}, explanation="${result.explanation || ''}"`);

        if (!result.isAnswerable) {
          throw new Error(
            this.homey.__('prompt.error.not_answerable', { explanation: result.explanation })
          );
        }

        return result.result;
      } catch (error) {
        return this.handleFlowError('[evaluatePromptWithImageConditionCard]', error);
      }
    });
  }

  /**
   * Registers and initialises the 'evaluate-mcp-command' condition card.
   *
   * Evaluates a yes/no question that may require querying smart home device
   * state via the MCP tool-calling loop (using the Smart Home model).
   * The condition question and Gemini's answer are persisted in the shared
   * conversation history so that subsequent MCP action cards can use them
   * as context, exactly as the 'send-mcp-command' action card does.
   *
   * @public
   * @returns {void}
   */
  registerEvaluateMcpCommandConditionCard() {
    this.evaluateMcpCommandConditionCard = this.homey.flow.getConditionCard('evaluate-mcp-command');

    this.evaluateMcpCommandConditionCard.registerArgumentAutocompleteListener('saved_prompt', async (query) => {
      return this.promptManager.getAutocompleteOptions(query);
    });

    this.evaluateMcpCommandConditionCard.registerRunListener(async (args) => {
      this.log(`[evaluateMcpCommandConditionCard] Args: ${JSON.stringify(args, null, 2)}`);

      try {
        const prompt = this.promptManager.resolveFlowPrompt(args, 'prompt');
        this.log(`[evaluateMcpCommandConditionCard] Prompt: ${prompt}`);

        if (!this.geminiClient) {
          throw new Error(this.homey.__('prompt.error.noapi'));
        }

        const result = await this.geminiClient.evaluateConditionWithMCP(prompt);
        this.log(`[evaluateMcpCommandConditionCard] isAnswerable=${result.isAnswerable}, result=${result.result}, explanation="${result.explanation || ''}"`);

        if (!result.isAnswerable) {
          throw new Error(
            this.homey.__('prompt.error.not_answerable', { explanation: result.explanation })
          );
        }

        return result.result;
      } catch (error) {
        return this.handleFlowError('[evaluateMcpCommandConditionCard]', error);
      }
    });
  }

  // ── External MCP Server Integration ─────────────────────────────────────────

  /**
   * Handles incoming JSON-RPC MCP requests routed via the Homey Cloud Proxy API endpoint.
   * Enforces the central feature gate, user enable toggle, and constant-time token validation.
   *
   * @public
   * @param {object} params - Request wrapper from Web API.
   * @param {string} params.token - Path token supplied in `/mcp/:token`.
   * @param {object|Array<object>} params.body - Parsed JSON-RPC 2.0 payload or batch.
   * @returns {Promise<object>} JSON-RPC 2.0 response payload, or `{ ok: true }` for notifications.
   * @example
   * const reply = await homey.app.handleCloudMcpRequest({ token, body });
   */
  async handleCloudMcpRequest({ token, body }) {
    const requestId = (body && !Array.isArray(body) && body.id !== undefined) ? body.id : null;

    if (!isMcpFeatureEnabled()) {
      return {
        jsonrpc: '2.0',
        id: requestId,
        error: { code: -32000, message: 'External MCP Server feature is not enabled.' }
      };
    }

    if (this.homey.settings.get(SETTINGS_KEYS.ENABLED) !== true) {
      return {
        jsonrpc: '2.0',
        id: requestId,
        error: { code: -32000, message: 'External MCP Server is disabled in app settings.' }
      };
    }

    const storedToken = this.homey.settings.get(SETTINGS_KEYS.TOKEN);
    const isMasterMatch = this._constantTimeEqual(token, storedToken);
    const isOAuthMatch = Boolean(this._mcpServer?.oauthProvider?.validateAccessToken(token));

    if (!isMasterMatch && !isOAuthMatch) {
      this.log('[handleCloudMcpRequest] Rejected unauthorized cloud MCP request');
      return {
        jsonrpc: '2.0',
        id: requestId,
        error: { code: -32001, message: 'Unauthorized: invalid MCP token' }
      };
    }

    if (!this._mcpProtocolHandler) {
      this._mcpProtocolHandler = new MCPProtocolHandler(this.homey, this.mcpAdapter);
    }

    if (Array.isArray(body)) {
      const responses = [];
      for (const item of body) {
        const res = await this._mcpProtocolHandler.handleMessage(item, { transport: 'cloud' });
        if (res !== null) {
          responses.push(res);
        }
      }
      return responses.length > 0 ? responses : { ok: true };
    }

    const result = await this._mcpProtocolHandler.handleMessage(body, { transport: 'cloud' });
    return result === null ? { ok: true } : result;
  }

  /**
   * Returns current External MCP Server status, configuration, and connection URLs
   * for the settings dashboard. When the feature flag is disabled, returns
   * `{ success: true, featureEnabled: false, enabled: false, running: false }`.
   *
   * @public
   * @returns {Promise<object>} MCP Server status snapshot.
   * @example
   * const status = await homey.app.getMcpServerStatus();
   */
  async getMcpServerStatus() {
    if (!isMcpFeatureEnabled()) {
      return {
        success: true,
        featureEnabled: false,
        enabled: false,
        running: false
      };
    }

    const enabled = this.homey.settings.get(SETTINGS_KEYS.ENABLED) === true;
    const configuredPort = normalizePort(this.homey.settings.get(SETTINGS_KEYS.PORT));
    const accessMode = normalizeAccessMode(this.homey.settings.get(SETTINGS_KEYS.ACCESS_MODE));
    const token = this._ensureMcpToken();

    let localIp = '<homey-ip>';
    try {
      const rawLocal = await this.homey.cloud.getLocalAddress();
      if (rawLocal && typeof rawLocal === 'string') {
        localIp = rawLocal.split(':')[0];
      }
    } catch (err) {
      this.error('[getMcpServerStatus] Could not determine local IP:', err.message);
    }

    let cloudId = '<cloud-id>';
    try {
      const id = await this.homey.cloud.getHomeyId();
      if (id) {
        cloudId = id;
      }
    } catch (err) {
      this.error('[getMcpServerStatus] Could not determine Homey Cloud ID:', err.message);
    }

    const appId = this.homey?.manifest?.id || this.id || 'com.dimapp.geminiai';
    const activePort = (this._mcpServer && this._mcpServer.isRunning())
      ? this._mcpServer.getPort()
      : configuredPort;
    const homeIdentity = this.mcpAdapter ? await this.mcpAdapter.getHomeIdentity() : {
      homeName: 'Homey Pro',
      configuredHomeName: '',
      detectedHomeName: '',
      isPrimaryHome: false,
      serverSlug: 'homey-pro'
    };

    return {
      success: true,
      featureEnabled: true,
      enabled,
      running: Boolean(this._mcpServer && this._mcpServer.isRunning()),
      port: activePort,
      configuredPort,
      accessMode,
      homeName: homeIdentity.homeName,
      configuredHomeName: homeIdentity.configuredHomeName,
      detectedHomeName: homeIdentity.detectedHomeName,
      isPrimaryHome: homeIdentity.isPrimaryHome,
      serverSlug: homeIdentity.serverSlug,
      token,
      localIp,
      cloudId,
      lanUrl: `http://${localIp}:${activePort}/mcp`,
      lanTokenUrl: `http://${localIp}:${activePort}/mcp/${token}`,
      cloudUrl: `https://${cloudId}.connect.athom.com/api/app/${appId}/mcp/${token}`,
      lastError: this._mcpServer ? this._mcpServer.getLastError() : null,
      stats: this._mcpServer ? this._mcpServer.getStats() : { requestsServed: 0, startedAt: null, activeSessions: 0, sseClients: 0 }
    };
  }

  /**
   * Generates a new 256-bit cryptographic MCP secret token and revokes all active OAuth tokens.
   *
   * @public
   * @returns {Promise<{ success: boolean, token?: string, error?: string }>} New token result.
   * @example
   * const res = await homey.app.regenerateMcpToken();
   */
  async regenerateMcpToken() {
    if (!isMcpFeatureEnabled()) {
      return {
        success: false,
        error: 'MCP Server feature is not enabled.'
      };
    }

    const newToken = crypto.randomBytes(32).toString('hex');
    this.homey.settings.set(SETTINGS_KEYS.TOKEN, newToken);

    if (this._mcpServer) {
      this._mcpServer.revokeOAuthTokens();
    }

    this.log(`[regenerateMcpToken] Regenerated MCP secret token (***${newToken.slice(-4)})`);
    return {
      success: true,
      token: newToken
    };
  }

  /**
   * Initializes the MCP protocol handler and HTTP server according to persisted settings.
   *
   * @private
   * @returns {Promise<void>}
   */
  async _initializeMcpServer() {
    this._mcpProtocolHandler = new MCPProtocolHandler(this.homey, this.mcpAdapter);
    this._mcpServer = new MCPHttpServer(this.homey, this._mcpProtocolHandler);

    const isEnabled = this.homey.settings.get(SETTINGS_KEYS.ENABLED) === true;
    const port = normalizePort(this.homey.settings.get(SETTINGS_KEYS.PORT));
    const accessMode = normalizeAccessMode(this.homey.settings.get(SETTINGS_KEYS.ACCESS_MODE));

    this.log(`[MCPServer:init] External MCP Server is currently ${isEnabled ? `ENABLED (port: ${port}, mode: ${accessMode})` : 'DISABLED in app settings'}`);

    if (isEnabled) {
      this._ensureMcpToken();
      await this._mcpServer.start(port);
    }
  }

  /**
   * Reconciles HTTP server lifecycle and SSE notifications when MCP settings change.
   *
   * @private
   * @param {string} changedKey - Settings key that changed.
   * @returns {Promise<void>}
   */
  async _reconcileMcpServerState(changedKey) {
    if (!this._mcpProtocolHandler) {
      this._mcpProtocolHandler = new MCPProtocolHandler(this.homey, this.mcpAdapter);
    }
    if (!this._mcpServer) {
      this._mcpServer = new MCPHttpServer(this.homey, this._mcpProtocolHandler);
    }

    if (changedKey === SETTINGS_KEYS.HOME_NAME || changedKey === SETTINGS_KEYS.IS_PRIMARY_HOME) {
      const homeIdentity = this.mcpAdapter ? await this.mcpAdapter.getHomeIdentity(true) : null;
      this.log(`[MCPServer:config] Home identity updated (name=${homeIdentity?.homeName || 'Homey Pro'}, primary=${Boolean(homeIdentity?.isPrimaryHome)})`);
      return;
    }

    if (changedKey === SETTINGS_KEYS.ACCESS_MODE) {
      const accessMode = normalizeAccessMode(this.homey.settings.get(SETTINGS_KEYS.ACCESS_MODE));
      this.log(`[MCPServer:config] Access mode updated to: ${accessMode}`);
      if (this._mcpServer.isRunning()) {
        this._mcpServer.notifyToolsListChanged();
      }
      return;
    }

    if (changedKey === SETTINGS_KEYS.ENABLED || changedKey === SETTINGS_KEYS.PORT) {
      const enabled = this.homey.settings.get(SETTINGS_KEYS.ENABLED) === true;
      const targetPort = normalizePort(this.homey.settings.get(SETTINGS_KEYS.PORT));
      this.log(`[MCPServer:config] External MCP Server state changed: ${enabled ? `ENABLED (port: ${targetPort})` : 'DISABLED'}`);

      if (!enabled) {
        if (this._mcpServer.isRunning()) {
          await this._mcpServer.stop();
        }
        return;
      }

      this._ensureMcpToken();
      if (!this._mcpServer.isRunning() || this._mcpServer.getPort() !== targetPort) {
        await this._mcpServer.start(targetPort);
      }
    }
  }

  /**
   * Returns the stored MCP secret token, generating a 256-bit token if missing.
   * Must only be called when the MCP Server feature flag is enabled.
   *
   * @private
   * @returns {string} Active 64-character hex secret token.
   */
  _ensureMcpToken() {
    let token = this.homey.settings.get(SETTINGS_KEYS.TOKEN);
    if (typeof token !== 'string' || token.trim().length < 16) {
      token = crypto.randomBytes(32).toString('hex');
      this.homey.settings.set(SETTINGS_KEYS.TOKEN, token);
      this.log(`[GeminiApp:_ensureMcpToken] Generated new MCP secret token (***${token.slice(-4)})`);
    }
    return token;
  }

  /**
   * Performs constant-time string equality comparison for secret token checks.
   *
   * @private
   * @param {string} candidate - Candidate token string.
   * @param {string} expected - Stored secret token string.
   * @returns {boolean} `true` if strings match exactly.
   */
  _constantTimeEqual(candidate, expected) {
    if (typeof candidate !== 'string' || typeof expected !== 'string') {
      return false;
    }
    const bufA = Buffer.from(candidate, 'utf8');
    const bufB = Buffer.from(expected, 'utf8');
    if (bufA.length !== bufB.length || bufA.length === 0) {
      return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
  }

};
