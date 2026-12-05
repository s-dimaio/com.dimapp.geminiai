'use strict';

/**
 * Default Gemini models for each functional role in the application.
 *
 * @public
 * @constant
 * @type {{ chat: string, shGeneric: string, shFlow: string, image: string }}
 */
const DEFAULT_MODELS = {
  chat: 'gemini-3.5-flash-lite',
  shGeneric: 'gemini-3.8-flash',
  shFlow: 'gemini-3.8-flash',
  image: 'gemini-nano-banana-2.1'
};

/**
 * List of all currently supported and active Gemini models selectable in UI settings.
 * Ordered by family and capability tier (Flash-Lite -> 3.8 Flash -> Gemini 4 series).
 *
 * @public
 * @constant
 * @type {string[]}
 */
const SUPPORTED_MODELS = [
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-4-argon',
  'gemini-4-neon',
  'gemini-4-carbon'
];

/**
 * Localization keys for supported models in UI dropdowns.
 *
 * @public
 * @constant
 * @type {Object<string, string>}
 */
const MODEL_I18N_KEYS = {
  'gemini-3.1-flash-lite': 'settings.api.models.flash3_lite',
  'gemini-3.5-flash-lite': 'settings.api.models.flash35_lite',
  'gemini-3.8-flash': 'settings.api.models.flash38',
  'gemini-4-hydrogen': 'settings.api.models.hydrogen4',
  'gemini-4-argon': 'settings.api.models.argon4',
  'gemini-4-neon': 'settings.api.models.neon4',
  'gemini-4-carbon': 'settings.api.models.carbon4'
};

/**
 * Capability definitions, family categorization, supported thinking levels, and tier availability
 * for all active Gemini models.
 *
 * Note: Gemini 4 models (`hydrogen`, `argon`, `neon`, `carbon`) reject `thinking_level: 'minimal'`
 * with HTTP 400 and default to `medium` or `high`, so explicit `thinking_level: 'low'` is used
 * for smart home and automation tasks to keep token usage and latency low.
 *
 * @public
 * @constant
 * @type {Object<string, { family: string, defaultThinking: boolean, supportedThinkingLevels: string[], defaultThinkingLevel: string, paidOnly: boolean }>}
 */
const MODEL_CAPABILITIES = {
  'gemini-3.1-flash-lite': {
    family: '3.1',
    defaultThinking: false,
    supportedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinkingLevel: 'minimal',
    paidOnly: false
  },
  'gemini-3.5-flash-lite': {
    family: '3.5',
    defaultThinking: false,
    supportedThinkingLevels: ['minimal', 'low', 'medium', 'high'],
    defaultThinkingLevel: 'minimal',
    paidOnly: false
  },
  'gemini-3.8-flash': {
    family: '3.8',
    defaultThinking: true,
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'medium',
    paidOnly: false
  },
  'gemini-4-hydrogen': {
    family: '4',
    defaultThinking: true,
    supportedThinkingLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultThinkingLevel: 'high',
    paidOnly: false
  },
  'gemini-4-argon': {
    family: '4',
    defaultThinking: true,
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'medium',
    paidOnly: true
  },
  'gemini-4-neon': {
    family: '4',
    defaultThinking: true,
    supportedThinkingLevels: ['low', 'medium', 'high', 'xhigh'],
    defaultThinkingLevel: 'high',
    paidOnly: true
  },
  'gemini-4-carbon': {
    family: '4',
    defaultThinking: true,
    supportedThinkingLevels: ['low', 'medium', 'high'],
    defaultThinkingLevel: 'medium',
    paidOnly: true
  },
  'gemini-nano-banana-2.1': {
    family: 'nano-banana',
    defaultThinking: true,
    supportedThinkingLevels: ['minimal', 'medium', 'high'],
    defaultThinkingLevel: 'medium',
    paidOnly: false
  },
  'gemini-3.1-flash-lite-image': {
    family: 'nano-banana',
    defaultThinking: true,
    supportedThinkingLevels: ['minimal', 'medium', 'high'],
    defaultThinkingLevel: 'minimal',
    paidOnly: false
  }
};

/**
 * Explicit migration mapping for deprecated, preview, or superseded model identifiers
 * to their current active replacement.
 *
 * @public
 * @constant
 * @type {Object<string, string>}
 */
const MODEL_DEPRECATION_FALLBACKS = {
  'gemini-1.5-flash': 'gemini-3.5-flash-lite',
  'gemini-1.5-pro': 'gemini-4-hydrogen',
  'gemini-2.0-flash': 'gemini-3.8-flash',
  'gemini-2.0-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
  'gemini-2.5-flash': 'gemini-3.8-flash',
  'gemini-2.5-pro': 'gemini-4-argon',
  'gemini-3.1-flash-lite-preview': 'gemini-3.5-flash-lite',
  'gemini-3-flash-preview': 'gemini-3.8-flash',
  'gemini-3-pro-preview': 'gemini-4-neon',
  'gemini-3.1-pro-preview': 'gemini-4-neon',
  'gemini-3.5-flash': 'gemini-3.8-flash',
  'gemini-3.6-flash': 'gemini-3.8-flash',
  'gemini-3.7-flash': 'gemini-3.8-flash',
  'gemini-3.1-flash-image': 'gemini-nano-banana-2.1'
};

/**
 * Resolves a model identifier for a specific role slot, applying deprecation mappings
 * or falling back to the slot's default if the model is not supported.
 *
 * @public
 * @param {('chat'|'shGeneric'|'shFlow'|'image')} slot - The role category slot.
 * @param {?string} currentModel - The current model identifier string from settings or input.
 * @returns {string} A valid, supported model identifier.
 * @example
 * const validModel = ModelConfig.resolveModel('chat', 'gemini-2.5-flash-lite');
 * // returns 'gemini-3.5-flash-lite'
 *
 * const fallbackModel = ModelConfig.resolveModel('shFlow', 'unknown-model-id');
 * // returns 'gemini-3.8-flash'
 */
function resolveModel(slot, currentModel) {
  if (typeof currentModel === 'string' && currentModel.trim().length > 0) {
    const trimmed = currentModel.trim();

    if (slot === 'image' && (trimmed === 'gemini-nano-banana-2.1' || trimmed === 'gemini-3.1-flash-lite-image')) {
      return trimmed;
    }

    // 1. Direct match with a supported model
    if (SUPPORTED_MODELS.includes(trimmed)) {
      return trimmed;
    }

    // 2. Explicit deprecation mapping fallback
    if (MODEL_DEPRECATION_FALLBACKS[trimmed]) {
      const targetModel = MODEL_DEPRECATION_FALLBACKS[trimmed];
      if (slot === 'image' || SUPPORTED_MODELS.includes(targetModel)) {
        return targetModel;
      }
    }
  }

  // 3. Fallback to category default
  return DEFAULT_MODELS[slot] || DEFAULT_MODELS.shGeneric;
}

/**
 * Inspects and automatically migrates all model keys stored in Homey settings.
 * If an obsolete, preview, or deprecated model is detected, it is updated in settings
 * and logged.
 *
 * @public
 * @param {import('homey')} homey - The Homey application instance.
 * @returns {{ chatModel: string, shGenericModel: string, shFlowModel: string }} Resolved model identifiers.
 * @example
 * const { chatModel, shGenericModel, shFlowModel } = ModelConfig.migrateSettings(this.homey);
 */
function migrateSettings(homey) {
  if (!homey || !homey.settings) {
    return {
      chatModel: DEFAULT_MODELS.chat,
      shGenericModel: DEFAULT_MODELS.shGeneric,
      shFlowModel: DEFAULT_MODELS.shFlow
    };
  }

  const legacySmartHomeModel = homey.settings.get('gemini_model');
  const storedChat = homey.settings.get('gemini_model_chat');
  const storedShGeneric = homey.settings.get('gemini_model_sh_generic') || legacySmartHomeModel;
  const storedShFlow = homey.settings.get('gemini_model_sh_flow') || legacySmartHomeModel;

  const resolvedChat = resolveModel('chat', storedChat);
  const resolvedShGeneric = resolveModel('shGeneric', storedShGeneric);
  const resolvedShFlow = resolveModel('shFlow', storedShFlow);

  // Migrate chat model if needed
  if (storedChat && storedChat !== resolvedChat) {
    homey.settings.set('gemini_model_chat', resolvedChat);
    homey.log(`[ModelConfig:migrateSettings] Migrated setting "gemini_model_chat" from "${storedChat}" to "${resolvedChat}"`);
  }

  // Migrate smart home generic model if needed
  if (storedShGeneric && storedShGeneric !== resolvedShGeneric) {
    homey.settings.set('gemini_model_sh_generic', resolvedShGeneric);
    homey.log(`[ModelConfig:migrateSettings] Migrated setting "gemini_model_sh_generic" from "${storedShGeneric}" to "${resolvedShGeneric}"`);
  }

  // Migrate smart home flow model if needed
  if (storedShFlow && storedShFlow !== resolvedShFlow) {
    homey.settings.set('gemini_model_sh_flow', resolvedShFlow);
    homey.log(`[ModelConfig:migrateSettings] Migrated setting "gemini_model_sh_flow" from "${storedShFlow}" to "${resolvedShFlow}"`);
  }

  // Clean up legacy setting if it was deprecated
  if (legacySmartHomeModel && MODEL_DEPRECATION_FALLBACKS[legacySmartHomeModel]) {
    const resolvedLegacy = resolveModel('shGeneric', legacySmartHomeModel);
    homey.settings.set('gemini_model', resolvedLegacy);
    homey.log(`[ModelConfig:migrateSettings] Migrated legacy setting "gemini_model" from "${legacySmartHomeModel}" to "${resolvedLegacy}"`);
  }

  return {
    chatModel: resolvedChat,
    shGenericModel: resolvedShGeneric,
    shFlowModel: resolvedShFlow
  };
}

/**
 * Determines whether a given model engages in internal reasoning / thinking by default.
 *
 * @public
 * @param {string} modelName - The model identifier to check.
 * @returns {boolean} `true` if the model has thinking mode active by default, `false` otherwise.
 * @example
 * const isThinking = ModelConfig.isThinkingModel('gemini-4-hydrogen');
 * // returns true
 *
 * const isLiteThinking = ModelConfig.isThinkingModel('gemini-3.5-flash-lite');
 * // returns false
 */
function isThinkingModel(modelName) {
  if (typeof modelName !== 'string' || modelName.trim().length === 0) {
    return false;
  }
  const clean = modelName.toLowerCase().trim();
  return MODEL_CAPABILITIES[clean]?.defaultThinking ?? false;
}

/**
 * Resolves the optimal `thinking_level` string for a model and application role,
 * balancing low token usage and low latency for home automation while respecting
 * per-model supported thinking level constraints (preventing HTTP 400 errors).
 *
 * - For `image`: prefers `'minimal'` when supported (e.g. Nano Banana 2.1).
 * - For `chat`: prefers `'minimal'` when supported (Flash-Lite), else `'low'`.
 * - For `shGeneric` and `shFlow`: uses `'low'` across all supported models to
 *   optimize tool-calling precision and flow JSON synthesis without `high`/`xhigh` token overhead.
 *
 * @public
 * @param {string} modelName - The Gemini model identifier.
 * @param {('chat'|'shGeneric'|'shFlow'|'image')} [role='shGeneric'] - The functional slot/role.
 * @param {?string} [overrideLevel=null] - Optional explicit thinking level override.
 * @returns {string|undefined} A supported `thinking_level` string, or `undefined` if unknown.
 * @example
 * const level = ModelConfig.resolveThinkingLevel('gemini-4-hydrogen', 'shFlow');
 * // returns 'low'
 *
 * const chatLevel = ModelConfig.resolveThinkingLevel('gemini-3.5-flash-lite', 'chat');
 * // returns 'minimal'
 */
function resolveThinkingLevel(modelName, role = 'shGeneric', overrideLevel = null) {
  if (typeof modelName !== 'string' || modelName.trim().length === 0) {
    return undefined;
  }

  const clean = modelName.toLowerCase().trim();
  const caps = MODEL_CAPABILITIES[clean];
  if (!caps || !Array.isArray(caps.supportedThinkingLevels) || caps.supportedThinkingLevels.length === 0) {
    return overrideLevel || 'low';
  }

  const supported = caps.supportedThinkingLevels;

  if (overrideLevel && supported.includes(overrideLevel)) {
    return overrideLevel;
  }

  if (role === 'image' || role === 'chat') {
    if (supported.includes('minimal')) {
      return 'minimal';
    }
    return supported.includes('low') ? 'low' : supported[0];
  }

  // For shGeneric and shFlow: 'low' provides the optimal smart home token/accuracy trade-off
  if (supported.includes('low')) {
    return 'low';
  }

  return supported[0];
}

/**
 * Determines whether a given model requires a Paid API tier (no Free tier available).
 *
 * @public
 * @param {string} modelName - The Gemini model identifier to check.
 * @returns {boolean} `true` if the model is only available on Paid tier API keys.
 * @example
 * const paidOnly = ModelConfig.isPaidOnlyModel('gemini-4-neon'); // true
 * const freeSupported = ModelConfig.isPaidOnlyModel('gemini-4-hydrogen'); // false
 */
function isPaidOnlyModel(modelName) {
  if (typeof modelName !== 'string' || modelName.trim().length === 0) {
    return false;
  }
  const clean = modelName.toLowerCase().trim();
  return MODEL_CAPABILITIES[clean]?.paidOnly === true;
}

/**
 * Returns the list of all supported model identifiers that require a Paid tier API key.
 *
 * @public
 * @returns {string[]} Array of paid-only model identifiers.
 * @example
 * const paidModels = ModelConfig.getPaidOnlyModels();
 * // ['gemini-4-argon', 'gemini-4-neon', 'gemini-4-carbon']
 */
function getPaidOnlyModels() {
  return SUPPORTED_MODELS.filter(id => isPaidOnlyModel(id));
}

module.exports = {
  DEFAULT_MODELS,
  SUPPORTED_MODELS,
  MODEL_I18N_KEYS,
  MODEL_CAPABILITIES,
  MODEL_DEPRECATION_FALLBACKS,
  resolveModel,
  migrateSettings,
  isThinkingModel,
  resolveThinkingLevel,
  isPaidOnlyModel,
  getPaidOnlyModels
};
