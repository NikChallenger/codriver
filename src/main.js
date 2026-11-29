const { Notice, Platform, Plugin, requireApiVersion } = require("obsidian");
const { normalizeDirectPluginApiSettings } = require("./vault/VaultReader");
const { ConnectionRemoval, ConnectionRemovalError } = require("./settings/ConnectionRemoval");
const { ReleaseNotes } = require("./views/ReleaseNotes");
const { normalizeReleaseNotesVersion } = require("./settings/ReleaseNotesSettings");
const { ChatController, COMMAND_ACTION_SESSION_MODE } = require("./chat/ChatController");
const { bindBuiltinSkillSources, getBuiltinSkill } = require("./skills/BuiltinSkills");
const {
  DEFAULT_MAX_MCP_TOOLS,
  DEFAULT_SETTINGS,
  getOpenAiCompatibleEndpointError,
  MAX_MCP_TOOLS_SETTING,
  MAX_REQUEST_CONTEXT_CHARS_SETTING,
  MIN_MCP_TOOLS,
  MIN_REQUEST_CONTEXT_CHARS,
  REQUEST_CONTEXT_CHARS_STEP
} = require("./settings/defaults");
const { CoDriverSettingTab } = require("./settings/CoDriverSettingTab");
const { ProviderCredentialError, ProviderCredentialService, validateKey } = require("./settings/ProviderCredentials");
const {
  normalizeAudioTranscriptionSettings,
  normalizeVoiceInputSettings,
  resolveVoiceInputSelection,
  resolveAudioTranscriptionSelection
} = require("./settings/AudioTranscriptionSettings");
const {
  ANTHROPIC_PROVIDER_TYPE,
  DEFAULT_ANTHROPIC_BASE_ENDPOINT,
  DEFAULT_ANTHROPIC_MAX_OUTPUT_TOKENS,
  DEFAULT_ANTHROPIC_PROVIDER_ID,
  DEFAULT_ANTHROPIC_PROVIDER_NAME,
  DEFAULT_GEMINI_API_VERSION,
  DEFAULT_GEMINI_BASE_ENDPOINT,
  DEFAULT_GEMINI_PROVIDER_ID,
  DEFAULT_GEMINI_PROVIDER_NAME,
  DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
  DEFAULT_OPENAI_COMPATIBLE_PROVIDER_ID,
  DEFAULT_OPENAI_COMPATIBLE_PROVIDER_NAME,
  GEMINI_PROVIDER_TYPE,
  MCP_HTTP_TRANSPORT,
  MCP_STDIO_TRANSPORT,
  OPENAI_PROVIDER_TYPE,
  VIEW_TYPE_CODRIVER
} = require("./constants");
const { ProviderRegistry } = require("./providers/ProviderRegistry");
const { ChatGptConnection } = require("./providers/chatgpt/ChatGptConnection");
const { ChatGptConnectionError, canUseDesktopOAuth } = require("./providers/chatgpt/ChatGptOAuth");
const { OpenAiCompatibleProvider } = require("./providers/openai-compatible/OpenAiCompatibleProvider");
const { supportsCatalogEffortDiscovery } = require("./providers/openai-compatible/OpenAiCompatibleClient");
const { GeminiProvider } = require("./providers/gemini/GeminiProvider");
const { AnthropicProvider } = require("./providers/anthropic/AnthropicProvider");
const { SessionStorage } = require("./chat/SessionStorage");
const { ChatView, createCanvasWriteGuard } = require("./views/ChatView");
const {
  CommandActionModal,
  CommandActionPickerModal,
  filterCommandActionChoices
} = require("./views/CommandActionModal");
const {
  DEFAULT_SKILL_FOLDER_PATH,
  LEGACY_HIDDEN_SKILL_FOLDER_PATH,
  SkillFolderLoader,
  createDuplicateSkillError,
  normalizeSkillFolderPath,
  validateSkillFolderPath
} = require("./skills/SkillFolderLoader");
const {
  CommandFolderLoader,
  DEFAULT_COMMAND_FOLDER_PATH,
  createDuplicateCommandError,
  normalizeCommandFolderPath,
  validateCommandFolderPath
} = require("./commands/CommandFolderLoader");
const { DiagnosticLogger } = require("./diagnostics/DiagnosticLogger");
const { McpHttpClient } = require("./mcp/McpHttpClient");
const { McpCredentialError, McpCredentialService } = require("./mcp/McpCredentials");
const { McpOAuthService } = require("./mcp/McpOAuthService");
const { bindingKey } = require("./mcp/McpOAuthProtocol");
const { McpStdioClient } = require("./mcp/McpStdioClient");
const {
  STDIO_MCP_UNAVAILABLE_MESSAGE,
  getStdioMcpRuntimeSupport
} = require("./mcp/McpRuntimeSupport");
const {
  CODRIVER_VAULT_CONFIGURABLE_AUTO_TOOL_NAMES,
  TEXT_DOCUMENT_AUTO_CONSENT_VERSION,
  TEXT_DOCUMENT_MUTATION_TOOLS,
  CODRIVER_VAULT_TRANSCRIBE_AUDIO_TOOL_NAME,
  VAULT_AUDIO_AUTO_CONSENT_VERSION,
  CODRIVER_VAULT_TOOL_NAMES,
  CODRIVER_VAULT_SERVER_ID
} = require("./mcp/CodriverVaultMcpServer");

function cloneDefaultSettings() {
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
}

function createPersistableSettings(settings) {
  const persistable = JSON.parse(JSON.stringify(settings));

  for (const provider of persistable.providers ?? []) {
    delete provider.apiKey;
    delete provider.credentialInput;
    delete provider.credentialAction;
  }

  persistable.mcpServers = (persistable.mcpServers ?? []).map((server, index) => {
    return normalizeMcpServerSettings(server, index);
  });
  return persistable;
}

function hasPersistedApiKey(settings) {
  return Array.isArray(settings?.providers) && settings.providers.some(
    (provider) => Object.prototype.hasOwnProperty.call(provider ?? {}, "apiKey")
  );
}

function mcpConnectionFingerprint(server, ignoreEnabled = false) {
  return JSON.stringify([server.name, server.transport, server.command, server.args, server.env, server.endpoint,
    server.headers, server.credentialSchemaVersion, server.authMode, server.authSecretName, server.authHeaderPolicy, server.migrationSecretName,
    server.oauthRegistration, server.oauthClientId, server.oauthCallbackPort, server.oauthSession, ignoreEnabled ? null : server.enabled]);
}

function normalizeSettings(settings) {
  settings.releaseNotesAcknowledgedVersion = normalizeReleaseNotesVersion(settings.releaseNotesAcknowledgedVersion);
  const providers = Array.isArray(settings.providers)
    ? settings.providers
    : [];

  settings.providers = providers.map((provider, index) => normalizeProviderSettings(provider, index));

  for (const provider of settings.providers) {
    if (!Array.isArray(provider.models)) {
      provider.models = [];
    }

    if (!Array.isArray(provider.hiddenModels)) {
      provider.hiddenModels = [];
    }
  }

  settings.mcpServers = Array.isArray(settings.mcpServers)
    ? settings.mcpServers.map((server, index) => normalizeMcpServerSettings(server, index))
    : [];
  settings.voiceInput = normalizeVoiceInputSettings(settings.voiceInput, settings.audioTranscription);
  settings.audioTranscription = normalizeAudioTranscriptionSettings(settings.audioTranscription);

  const enabledProviders = settings.providers.filter((provider) => provider.enabled !== false);
  let selectedProvider = enabledProviders.find((provider) => provider.id === settings.selectedProviderId);
  if (!selectedProvider) {
    selectedProvider = enabledProviders[0] ?? null;
    settings.selectedProviderId = selectedProvider?.id ?? null;
  }

  if (selectedProvider) {
    const visibleModels = getVisibleProviderModelIds(selectedProvider);
    const availableModels = new Set([
      ...(Array.isArray(selectedProvider.models) ? selectedProvider.models : []),
      selectedProvider.model
    ].filter(Boolean));

    if (
      settings.selectedModelId &&
      (!availableModels.has(settings.selectedModelId) || !visibleModels.includes(settings.selectedModelId))
    ) {
      settings.selectedModelId = getPreferredVisibleProviderModel(selectedProvider);
    } else if (!settings.selectedModelId) {
      settings.selectedModelId = getPreferredVisibleProviderModel(selectedProvider);
    } else if (selectedProvider.model && settings.selectedModelId !== selectedProvider.model && visibleModels.includes(selectedProvider.model)) {
      settings.selectedModelId = selectedProvider.model;
    } else if (settings.selectedModelId && !availableModels.has(settings.selectedModelId)) {
      settings.selectedModelId = getPreferredVisibleProviderModel(selectedProvider);
    }
  } else {
    settings.selectedModelId = null;
  }

  settings.skillSettings = normalizeSkillSettings(settings.skillSettings);
  delete settings.ignoredPluginApiSkills;
  delete settings.suggestBuiltinSkills;
  delete settings.builtinSkillSuggestionsShown;
  settings.commandSettings = normalizeSkillSettings(settings.commandSettings);
  settings.commandFolderPath = normalizeCommandFolderPath(settings.commandFolderPath ?? DEFAULT_COMMAND_FOLDER_PATH);
  settings.skillFolderPath = normalizeSkillFolderPath(
    settings.skillFolderPath ?? DEFAULT_SKILL_FOLDER_PATH
  );
  if (settings.skillFolderPath === LEGACY_HIDDEN_SKILL_FOLDER_PATH) {
    settings.skillFolderPath = DEFAULT_SKILL_FOLDER_PATH;
  }
  settings.enableAutomaticActiveNoteContext = settings.enableAutomaticActiveNoteContext !== false;
  settings.enableSessionHistory = settings.enableSessionHistory !== false;
  settings.maxSessionHistory = normalizeMaxSessionHistory(settings.maxSessionHistory);
  settings.sessionStartupBehavior = normalizeSessionStartupBehavior(settings.sessionStartupBehavior);
  settings.maxMcpTools = normalizeMaxMcpTools(settings.maxMcpTools);
  settings.maxAutomaticMcpToolCalls = normalizeMaxAutomaticMcpToolCalls(settings.maxAutomaticMcpToolCalls);
  settings.mcpToolTimeoutSeconds = normalizeMcpToolTimeoutSeconds(settings.mcpToolTimeoutSeconds);
  delete settings.maxRecentMcpToolResults;
  delete settings.maxRecentMcpToolResultContextChars;
  settings.maxRequestContextChars = normalizeMaxRequestContextChars(settings.maxRequestContextChars);
  settings.enableCoDriverVaultTools = settings.enableCoDriverVaultTools !== false;
  settings.enableDirectObsidianApiAccess = settings.enableDirectObsidianApiAccess === true;
  settings.allowAutomaticDirectObsidianApiAccess = settings.allowAutomaticDirectObsidianApiAccess === true;
  settings.enableDirectPluginApiAccess = settings.enableDirectPluginApiAccess === true;
  settings.directPluginApiSettings = normalizeDirectPluginApiSettings(settings.directPluginApiSettings);
  settings.codriverVaultToolSettings = normalizeCodriverVaultToolSettings(settings.codriverVaultToolSettings);
  settings.enableDiagnosticLogging = settings.enableDiagnosticLogging === true;
  settings.diagnosticLogLevel = normalizeDiagnosticLogLevel(settings.diagnosticLogLevel);
  settings.diagnosticLogTarget = normalizeDiagnosticLogTarget(settings.diagnosticLogTarget);

  return settings;
}

function createProviderSettings(type, id = "") {
  const providerType = normalizeProviderType(type);
  if (providerType === ANTHROPIC_PROVIDER_TYPE) {
    return {
      id: id || DEFAULT_ANTHROPIC_PROVIDER_ID,
      type: ANTHROPIC_PROVIDER_TYPE,
      name: DEFAULT_ANTHROPIC_PROVIDER_NAME,
      endpoint: DEFAULT_ANTHROPIC_BASE_ENDPOINT,
      apiKeySecretName: "",
      model: "",
      models: [],
      hiddenModels: [],
      enabled: true,
      maxOutputTokens: String(DEFAULT_ANTHROPIC_MAX_OUTPUT_TOKENS),
      enablePromptCaching: true,
      promptCacheTtl: "5m"
    };
  }

  if (providerType === GEMINI_PROVIDER_TYPE) {
    return {
      id: id || DEFAULT_GEMINI_PROVIDER_ID,
      type: GEMINI_PROVIDER_TYPE,
      name: DEFAULT_GEMINI_PROVIDER_NAME,
      endpoint: DEFAULT_GEMINI_BASE_ENDPOINT,
      apiVersion: DEFAULT_GEMINI_API_VERSION,
      apiKeySecretName: "",
      model: "",
      models: [],
      hiddenModels: [],
      enabled: true,
      temperature: "",
      topP: "",
      maxOutputTokens: "",
      topK: "",
      thinkingBudget: "",
      thinkingLevel: "",
      enableGoogleSearch: false
    };
  }

  return {
    id: id || DEFAULT_OPENAI_COMPATIBLE_PROVIDER_ID,
    type: OPENAI_PROVIDER_TYPE,
    name: DEFAULT_OPENAI_COMPATIBLE_PROVIDER_NAME,
    endpoint: DEFAULT_OPENAI_COMPATIBLE_BASE_URL,
    apiKeySecretName: "",
    model: "",
    models: [],
    hiddenModels: [],
    enabled: true,
    temperature: "",
    topP: "",
    topK: "",
    reasoningEffort: "",
    enableCors: false
  };
}

function normalizeProviderSettings(provider, index = 0) {
  const providerType = normalizeProviderType(provider?.type);
  const defaultProvider = createProviderSettings(providerType);
  const fallbackId = index === 0 && providerType === OPENAI_PROVIDER_TYPE
    ? DEFAULT_OPENAI_COMPATIBLE_PROVIDER_ID
    : createProviderId(providerType, index + 1);
  const id = typeof provider?.id === "string" && provider.id.trim()
    ? provider.id.trim()
    : fallbackId;
  const name = typeof provider?.name === "string" && provider.name.trim()
    ? provider.name.trim()
    : defaultProvider.name;
  const configuredEndpoint = typeof provider?.endpoint === "string"
    ? provider.endpoint.trim()
    : "";
  const endpoint = configuredEndpoint || defaultProvider.endpoint;

  const normalizedProvider = {
    ...provider,
    id,
    name,
    type: providerType,
    endpoint,
    model: typeof provider?.model === "string" ? provider.model : defaultProvider.model,
    apiKeySecretName: typeof provider?.apiKeySecretName === "string" ? provider.apiKeySecretName : "",
    models: normalizeStringArray(provider?.models),
    hiddenModels: normalizeStringArray(provider?.hiddenModels),
    enabled: provider?.enabled !== false
  };

  if (providerType !== ANTHROPIC_PROVIDER_TYPE) {
    normalizedProvider.temperature = normalizeOptionalRangedNumberText(provider?.temperature, 0, 2);
    normalizedProvider.topP = normalizeOptionalRangedNumberText(provider?.topP, 0, 1);
    normalizedProvider.topK = normalizeOptionalIntegerText(provider?.topK);
  }

  if (providerType === OPENAI_PROVIDER_TYPE) {
    normalizedProvider.enableCors = provider?.enableCors === true;
  } else {
    delete normalizedProvider.enableCors;
  }
  if (providerType !== OPENAI_PROVIDER_TYPE || !supportsCatalogEffortDiscovery(endpoint) ||
    !Array.isArray(provider?.modelReasoningEfforts)) {
    delete normalizedProvider.modelReasoningEfforts;
  }

  if (providerType === ANTHROPIC_PROVIDER_TYPE) {
    normalizedProvider.endpoint = DEFAULT_ANTHROPIC_BASE_ENDPOINT;
    normalizedProvider.maxOutputTokens = normalizeOptionalIntegerText(provider?.maxOutputTokens) || String(DEFAULT_ANTHROPIC_MAX_OUTPUT_TOKENS);
    normalizedProvider.enablePromptCaching = provider?.enablePromptCaching !== false;
    normalizedProvider.promptCacheTtl = provider?.promptCacheTtl === "1h" ? "1h" : "5m";
    delete normalizedProvider.temperature;
    delete normalizedProvider.topP;
    delete normalizedProvider.topK;
    delete normalizedProvider.reasoningEffort;
    delete normalizedProvider.apiVersion;
    delete normalizedProvider.thinkingBudget;
    delete normalizedProvider.thinkingLevel;
    delete normalizedProvider.includeThoughts;
    delete normalizedProvider.enableGoogleSearch;
    delete normalizedProvider.enableGroundedCustomTools;
  } else if (providerType === GEMINI_PROVIDER_TYPE) {
    normalizedProvider.maxOutputTokens = normalizeOptionalIntegerText(provider?.maxOutputTokens);
    normalizedProvider.apiVersion = typeof provider?.apiVersion === "string" && provider.apiVersion.trim()
      ? provider.apiVersion.trim()
      : defaultProvider.apiVersion;
    normalizedProvider.thinkingBudget = normalizeOptionalNonNegativeIntegerText(provider?.thinkingBudget);
    normalizedProvider.thinkingLevel = normalizeThinkingLevel(provider?.thinkingLevel);
    normalizedProvider.enableGoogleSearch = provider?.enableGoogleSearch === true;
    delete normalizedProvider.enableGroundedCustomTools;
    delete normalizedProvider.reasoningEffort;
    delete normalizedProvider.includeThoughts;
  } else {
    delete normalizedProvider.apiVersion;
    delete normalizedProvider.thinkingBudget;
    delete normalizedProvider.thinkingLevel;
    delete normalizedProvider.includeThoughts;
    delete normalizedProvider.enableGoogleSearch;
    delete normalizedProvider.enableGroundedCustomTools;
    delete normalizedProvider.maxOutputTokens;
    normalizedProvider.reasoningEffort = normalizeReasoningEffort(provider?.reasoningEffort);
  }

  if (normalizedProvider.reasoningEffort || normalizedProvider.thinkingLevel) {
    normalizedProvider.reasoningEffortModel = typeof provider?.reasoningEffortModel === "string"
      ? provider.reasoningEffortModel
      : normalizedProvider.model;
  } else {
    delete normalizedProvider.reasoningEffortModel;
  }

  delete normalizedProvider.apiKey;
  delete normalizedProvider.credentialInput;
  delete normalizedProvider.credentialAction;

  return normalizedProvider;
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return Array.from(new Set(
    value
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean)
  ));
}

function getVisibleProviderModelIds(provider) {
  const models = Array.isArray(provider?.models) ? provider.models : [];
  const hiddenModels = new Set(Array.isArray(provider?.hiddenModels) ? provider.hiddenModels : []);
  const fallbackModels = provider?.model ? [provider.model] : [];
  return Array.from(new Set([...models, ...fallbackModels]))
    .filter((model) => model && !hiddenModels.has(model));
}

function getPreferredVisibleProviderModel(provider) {
  const visibleModels = getVisibleProviderModelIds(provider);
  if (provider?.model && visibleModels.includes(provider.model)) {
    return provider.model;
  }

  return visibleModels[0] ?? null;
}

function normalizeOptionalRangedNumberText(value, min, max) {
  if (value === null || value === undefined) {
    return "";
  }

  const text = String(value).trim();
  if (!text) {
    return "";
  }

  const number = Number(text);
  return Number.isFinite(number) && number >= min && number <= max ? text : "";
}

function normalizeOptionalIntegerText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  const text = String(value).trim();
  if (!text) {
    return "";
  }

  const number = Number(text);
  return Number.isInteger(number) && number > 0 ? String(number) : "";
}

function normalizeMaxAutomaticMcpToolCalls(value) {
  const defaultValue = cloneDefaultSettings().maxAutomaticMcpToolCalls;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return defaultValue;
  }

  return Math.min(20, Math.max(1, Math.trunc(number)));
}

function normalizeMaxMcpTools(value) {
  if (value === null || value === undefined || (typeof value === "string" && !value.trim())) {
    return DEFAULT_MAX_MCP_TOOLS;
  }
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return DEFAULT_MAX_MCP_TOOLS;
  }

  return Math.min(MAX_MCP_TOOLS_SETTING, Math.max(MIN_MCP_TOOLS, Math.trunc(number)));
}

function normalizeSkillSettings(value) {
  const source = isPlainObject(value) ? value : {};
  return Object.fromEntries(Object.entries(source)
    .map(([skillId, setting]) => [String(skillId || "").trim(), {
      enabled: setting?.enabled !== false
    }])
    .filter(([skillId]) => Boolean(skillId)));
}

function normalizeMcpToolTimeoutSeconds(value) {
  const defaultValue = cloneDefaultSettings().mcpToolTimeoutSeconds;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return defaultValue;
  }

  return Math.min(600, Math.max(5, Math.trunc(number)));
}

function normalizeMaxRequestContextChars(value) {
  const defaultValue = cloneDefaultSettings().maxRequestContextChars;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return defaultValue;
  }

  if (number <= 0) {
    return 0;
  }

  const clamped = Math.min(
    MAX_REQUEST_CONTEXT_CHARS_SETTING,
    Math.max(MIN_REQUEST_CONTEXT_CHARS, Math.trunc(number))
  );
  return Math.round(clamped / REQUEST_CONTEXT_CHARS_STEP) * REQUEST_CONTEXT_CHARS_STEP;
}

function normalizeMaxSessionHistory(value) {
  const defaultValue = cloneDefaultSettings().maxSessionHistory;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    return defaultValue;
  }

  return Math.min(100, Math.max(1, Math.trunc(number)));
}

function normalizeSessionStartupBehavior(value) {
  const text = String(value || "").trim().toLowerCase();
  return text === "last" ? "last" : "new";
}

function normalizeDiagnosticLogLevel(value) {
  const text = String(value || "").trim().toLowerCase();
  return text === "detailed" ? "detailed" : text === "errors" ? "errors" : "all";
}

function normalizeDiagnosticLogTarget(value) {
  const text = String(value || "").trim().toLowerCase();
  return text === "console" ? "console" : "file";
}

function normalizeOptionalNonNegativeIntegerText(value) {
  if (value === null || value === undefined) {
    return "";
  }

  const text = String(value).trim();
  if (!text) {
    return "";
  }

  const number = Number(text);
  return Number.isInteger(number) && number >= 0 ? String(number) : "";
}

function normalizeReasoningEffort(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return ["minimal", "low", "medium", "high"].includes(text) ? text : "";
}

function normalizeThinkingLevel(value) {
  const text = typeof value === "string" ? value.trim().toUpperCase() : "";
  return ["MINIMAL", "LOW", "MEDIUM", "HIGH"].includes(text) ? text : "";
}

function normalizeProviderType(type) {
  if (type === ANTHROPIC_PROVIDER_TYPE) {
    return ANTHROPIC_PROVIDER_TYPE;
  }

  if (type === GEMINI_PROVIDER_TYPE) {
    return GEMINI_PROVIDER_TYPE;
  }

  if (type === OPENAI_PROVIDER_TYPE) {
    return OPENAI_PROVIDER_TYPE;
  }

  return OPENAI_PROVIDER_TYPE;
}

function createProviderId(type, count) {
  const providerType = normalizeProviderType(type);
  const prefix = providerType === GEMINI_PROVIDER_TYPE
    ? "gemini"
    : (providerType === ANTHROPIC_PROVIDER_TYPE ? "anthropic" : "openai");
  return `${prefix}-${count}`;
}

function createMcpServerSettings(id = "") {
  return {
    id: id || "mcp-server-1",
    name: "MCP server",
    transport: MCP_STDIO_TRANSPORT,
    command: "",
    args: "",
    env: "",
    endpoint: "",
    credentialSchemaVersion: 1,
    authMode: "none",
    authSecretName: "",
    enabled: true,
    tools: []
  };
}

function normalizeMcpServerSettings(server, index = 0) {
  const defaults = createMcpServerSettings(`mcp-server-${index + 1}`);
  const id = typeof server?.id === "string" && server.id.trim()
    ? server.id.trim()
    : defaults.id;
  const name = typeof server?.name === "string" && server.name.trim()
    ? server.name.trim()
    : defaults.name;

  return {
    id,
    name,
    transport: normalizeMcpTransport(server?.transport),
    command: typeof server?.command === "string" ? server.command.trim() : "",
    args: typeof server?.args === "string" ? server.args.trim() : "",
    env: typeof server?.env === "string" ? server.env.trim() : "",
    endpoint: typeof server?.endpoint === "string" ? server.endpoint.trim() : "",
    ...(server?.headers != null ? { headers: server.headers } : {}),
    ...(server?.credentialSchemaVersion != null ? { credentialSchemaVersion: server.credentialSchemaVersion } : {}),
    ...(typeof server?.authMode === "string" ? { authMode: server.authMode } : {}),
    ...(typeof server?.authSecretName === "string" ? { authSecretName: server.authSecretName } : {}),
    ...(server?.authHeaderPolicy != null ? { authHeaderPolicy: server.authHeaderPolicy } : {}),
    ...(typeof server?.migrationSecretName === "string" ? { migrationSecretName: server.migrationSecretName } : {}),
    ...(server?.authMode === "oauth" ? {
      oauthRegistration: server.oauthRegistration ?? "automatic",
      oauthClientId: typeof server.oauthClientId === "string" ? server.oauthClientId : "",
      oauthCallbackPort: server.oauthCallbackPort ?? "",
      ...(isPlainObject(server.oauthSession) ? { oauthSession: {
        issuer: typeof server.oauthSession.issuer === "string" ? server.oauthSession.issuer : "",
        tokenAuthMethod: typeof server.oauthSession.tokenAuthMethod === "string" ? server.oauthSession.tokenAuthMethod : "",
        connected: server.oauthSession.connected === true,
        ...(typeof server.oauthSession.resource === "string" ? { resource: server.oauthSession.resource } : {}),
        ...(server.oauthRegistration !== "existing" && typeof server.oauthSession.clientId === "string" ? { clientId: server.oauthSession.clientId } : {})
      } } : {})
    } : {}),
    enabled: server?.enabled !== false,
    tools: Array.isArray(server?.tools) ? server.tools.map(normalizeMcpToolSettings).filter(Boolean) : []
  };
}

function normalizeMcpTransport(transport) {
  return transport === MCP_HTTP_TRANSPORT ? MCP_HTTP_TRANSPORT : MCP_STDIO_TRANSPORT;
}

function normalizeMcpToolSettings(tool) {
  const name = typeof tool?.name === "string" && tool.name.trim()
    ? tool.name.trim()
    : "";
  if (!name) {
    return null;
  }

  return {
    name,
    title: typeof tool?.title === "string" ? tool.title : "",
    description: typeof tool?.description === "string" ? tool.description : "",
    inputSchema: isPlainObject(tool?.inputSchema) ? tool.inputSchema : null,
    outputSchema: isPlainObject(tool?.outputSchema) ? tool.outputSchema : null,
    annotations: isPlainObject(tool?.annotations) ? tool.annotations : null,
    enabled: tool?.enabled !== false,
    allowAutomaticExecution: tool?.allowAutomaticExecution === true
  };
}

function normalizeCodriverVaultToolSettings(value) {
  const source = isPlainObject(value) ? value : {};
  return Object.fromEntries(CODRIVER_VAULT_TOOL_NAMES.map((toolName) => [
    toolName,
    {
      ...(TEXT_DOCUMENT_MUTATION_TOOLS.includes(toolName) ? { documentAutoConsentVersion: TEXT_DOCUMENT_AUTO_CONSENT_VERSION } : {}),
      ...(toolName === CODRIVER_VAULT_TRANSCRIBE_AUDIO_TOOL_NAME
        ? { autoConsentVersion: VAULT_AUDIO_AUTO_CONSENT_VERSION }
        : { enabled: source[toolName]?.enabled !== false }),
      ...(CODRIVER_VAULT_CONFIGURABLE_AUTO_TOOL_NAMES.includes(toolName)
        ? { allowAutomaticExecution: source[toolName]?.allowAutomaticExecution === true &&
            (!TEXT_DOCUMENT_MUTATION_TOOLS.includes(toolName) || source[toolName]?.documentAutoConsentVersion === TEXT_DOCUMENT_AUTO_CONSENT_VERSION) &&
            (toolName !== CODRIVER_VAULT_TRANSCRIBE_AUDIO_TOOL_NAME || source[toolName]?.autoConsentVersion === VAULT_AUDIO_AUTO_CONSENT_VERSION) }
        : {})
    }
  ]));
}

function mergeDiscoveredMcpTools(existingTools, discoveredTools) {
  const existingByName = new Map(
    (Array.isArray(existingTools) ? existingTools : [])
      .map((tool) => [tool.name, tool])
  );

  return discoveredTools
    .map((tool) => {
      const existing = existingByName.get(tool.name);
      return normalizeMcpToolSettings({
        ...tool,
        enabled: existing?.enabled !== false,
        allowAutomaticExecution: existing?.allowAutomaticExecution === true
      });
    })
    .filter(Boolean);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

class CoDriverPlugin extends Plugin {
  async onload() {
    this.setChatStartupPending(true);
    if (typeof window !== "undefined") {
      this.registerDomEvent(window, "beforeunload", () => {
        this.windowClosing = true;
        this.setChatStartupPending(true);
      });
    }
    this.settings = cloneDefaultSettings();
    this.providerRegistry = new ProviderRegistry();
    this.chatController = null;
    this.commandActionModal = null;

    await this.loadSettings();
    this.releaseNotes = new ReleaseNotes(this.app, {
      version: this.manifest.version,
      getAcknowledgedVersion: () => this.settings.releaseNotesAcknowledgedVersion,
      acknowledge: async (version) => {
        await this.persistSettings(version);
      },
      refresh: () => this.refreshChatViews()
    });
    this.sessionStorage = new SessionStorage(this.app, this.manifest.id);
    this.skillFolderLoader = new SkillFolderLoader(this.app, this.settings.skillFolderPath);
    this.commandFolderLoader = new CommandFolderLoader(this.app, this.settings.commandFolderPath);
    this.diagnosticLogger = new DiagnosticLogger(
      this.app,
      this.manifest.id,
      () => Boolean(this.settings.enableDiagnosticLogging),
      {
        getLogLevel: () => this.settings.diagnosticLogLevel,
        getLogTarget: () => this.settings.diagnosticLogTarget,
        isMobileApp: () => Boolean(Platform?.isMobileApp)
      }
    );
    await this.diagnosticLogger.refresh();
    this.registerProviders();
    this.chatController = new ChatController(
      this.app,
      this.settings,
      this.providerRegistry,
      this.sessionStorage,
      this.diagnosticLogger,
      async () => this.saveSettings(),
      this.createChatRuntimeSupport()
    );
    this.registerView(
      VIEW_TYPE_CODRIVER,
      (leaf) => new ChatView(leaf, this.chatController, this.diagnosticLogger, this.releaseNotes)
    );

    this.addRibbonIcon("messages-square", "Open CoDriver", () => {
      void this.activateView();
    });

    this.addCommand({
      id: "open-codriver-chat",
      name: "Open CoDriver chat",
      callback: () => {
        void this.activateView();
      }
    });

    this.addCommand({
      id: "reload-codriver-skills",
      name: "Reload CoDriver skills",
      callback: () => {
        void this.reloadSkills(true);
      }
    });

    this.addCommand({
      id: "reload-codriver-commands",
      name: "Reload CoDriver commands",
      callback: () => { void this.reloadCommands(true); }
    });

    this.addCommand({
      id: "run-codriver-command",
      name: "Run command",
      callback: () => { void this.openCommandActionPicker(); }
    });

    this.addCommand({
      id: "run-codriver-command-instantly",
      name: "Run command instantly",
      callback: () => { void this.openCommandActionPicker({ instant: true }); }
    });

    this.addSettingTab(new CoDriverSettingTab(this.app, this));
    this.app.workspace.onLayoutReady(() => {
      this.workspaceInitializationPromise = this.initializeAfterLayoutReady();
      return this.workspaceInitializationPromise;
    });
  }

  onunload() {
    if (!this.windowClosing) this.setChatStartupPending(false);
    this.diagnosticLogger?.dispose();
    this.chatController?.cancelVoiceInput?.();
    this.chatController?.directApiAccess?.dispose();
    this.mcpOAuthService?.dispose();
    this.chatGptConnection?.cancel();
    this.releaseNotes?.dispose();
    this.commandActionModal?.close?.();
    this.commandActionModal = null;
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_CODRIVER);
  }

  createChatRuntimeSupport(overrides = {}) {
    return {
      guardCanvasWrite: (file, before) => createCanvasWriteGuard(this.app, file, before),
      mcpCredentialService: this.getMcpCredentialService(),
      mcpOAuthService: this.getMcpOAuthService(),
      getChatGptConnection: () => this.getChatGptConnection(),
      getPlatform: () => Platform.isMobile ? "mobile" : "desktop",

      isStdioMcpSupported: () => this.isStdioMcpSupported(),
      getStdioMcpUnavailableMessage: () => this.getStdioMcpUnavailableMessage(),
      ...overrides
    };
  }

  async openCommandActionPicker(options = {}) {
    if (this.commandActionModal) {
      new Notice("A CoDriver command session is already open.");
      return;
    }

    await this.reloadCommands(false);
    const instant = options.instant === true;
    const commands = filterCommandActionChoices(this.chatController.getCommandChoices(), { instant });
    if (commands.length === 0) {
      new Notice(instant
        ? "No enabled CoDriver commands without a text placeholder are available."
        : "No enabled CoDriver commands are available.");
      return;
    }

    new CommandActionPickerModal(this.app, commands, async (command) => {
      await this.openCommandActionModal(command, { instant });
    }, {
      placeholder: instant ? "Run command instantly" : "Run command"
    }).open();
  }

  async openCommandActionModal(command, options = {}) {
    if (this.commandActionModal) {
      new Notice("A CoDriver command session is already open.");
      return;
    }

    const diagnostics = this.diagnosticLogger?.createSessionScope?.() ?? this.diagnosticLogger;
    const controller = new ChatController(
      this.app,
      this.settings,
      this.providerRegistry,
      this.sessionStorage,
      diagnostics,
      async () => this.saveSettings(),
      this.createChatRuntimeSupport({
        sessionMode: COMMAND_ACTION_SESSION_MODE,
        initialChatGptSelection: this.chatController.getChatGptPlanState()
      })
    );
    controller.loadCommands(this.chatController.commands);
    const selectedCommand = controller.getCommandChoices().find((item) => item.id === command?.id);
    if (!selectedCommand) {
      new Notice("The selected command is unavailable. Reload commands and try again.");
      return;
    }
    controller.configureCommandActionContext(selectedCommand);

    const instant = options.instant === true;
    if (instant && selectedCommand.requiresText) {
      new Notice("Commands with a text placeholder cannot run instantly.");
      return;
    }
    if (instant && !controller.getSelectedModelId()) {
      new Notice("Select a visible chat model before running a command instantly.");
      return;
    }
    if (instant && selectedCommand.requiresActiveNote && !controller.getActiveNotePathContextForRequest().path) {
      new Notice("This command requires an active Markdown note.");
      return;
    }

    const modal = new CommandActionModal(
      this.app,
      controller,
      selectedCommand,
      diagnostics,
      () => {
        if (this.commandActionModal === modal) this.commandActionModal = null;
      },
      { instant }
    );
    this.commandActionModal = modal;
    modal.open();
  }

  async loadSettings() {
    this.mcpCredentialService = new McpCredentialService(this.app?.secretStorage, { oauthService: this.getMcpOAuthService() });
    this.providerCredentialService = new ProviderCredentialService(this.app?.secretStorage);
    const savedSettings = await this.loadData();
    const needsSkillOfferCleanup = Object.hasOwn(savedSettings ?? {}, "suggestBuiltinSkills") ||
      Object.hasOwn(savedSettings ?? {}, "builtinSkillSuggestionsShown") ||
      Object.hasOwn(savedSettings ?? {}, "ignoredPluginApiSkills");
    const needsMaxMcpToolsMigration = Boolean(savedSettings) && !Object.prototype.hasOwnProperty.call(
      savedSettings,
      "maxMcpTools"
    );
    const needsSkillFolderPathMigration = Boolean(savedSettings) && !Object.prototype.hasOwnProperty.call(
      savedSettings,
      "skillFolderPath"
    );
    const needsAudioTranscriptionMigration = Boolean(savedSettings) && !Object.prototype.hasOwnProperty.call(
      savedSettings,
      "audioTranscription"
    );
    const needsVoiceInputMigration = Boolean(savedSettings) &&
      (!Object.hasOwn(savedSettings, "voiceInput") ||
        Object.hasOwn(savedSettings.voiceInput ?? {}, "speechSensitivity") ||
        Object.hasOwn(savedSettings.audioTranscription ?? {}, "voiceInputEnabled"));
    const needsVaultAudioConsentMigration = Boolean(savedSettings) &&
      savedSettings.codriverVaultToolSettings?.[CODRIVER_VAULT_TRANSCRIBE_AUDIO_TOOL_NAME]?.autoConsentVersion !== VAULT_AUDIO_AUTO_CONSENT_VERSION;
    const needsTextDocumentConsentMigration = Boolean(savedSettings) && TEXT_DOCUMENT_MUTATION_TOOLS.some((name) =>
      savedSettings.codriverVaultToolSettings?.[name]?.documentAutoConsentVersion !== TEXT_DOCUMENT_AUTO_CONSENT_VERSION);
    const needsHiddenSkillFolderPathMigration = normalizeSkillFolderPath(
      savedSettings?.skillFolderPath ?? DEFAULT_SKILL_FOLDER_PATH
    ) === LEGACY_HIDDEN_SKILL_FOLDER_PATH;
    this.settings = normalizeSettings({
      ...cloneDefaultSettings(),
      ...(savedSettings ?? {}),
      voiceInput: Object.hasOwn(savedSettings ?? {}, "voiceInput") ? savedSettings.voiceInput
        : normalizeVoiceInputSettings(undefined, savedSettings?.audioTranscription)
    });
    // Content consent belongs to this launch, never persisted settings.
    if (this.settings.diagnosticLogLevel === "detailed") {
      this.settings.enableDiagnosticLogging = false;
      if (!Platform.isMobileApp && this.settings.diagnosticLogTarget === "console") this.settings.diagnosticLogLevel = "all";
    }

    // Hold legacy material outside normalized settings. Never serialize it again.
    this.pendingProviderKeys = (Array.isArray(savedSettings?.providers) ? savedSettings.providers : []).flatMap((provider, index) =>
      Object.prototype.hasOwnProperty.call(provider ?? {}, "apiKey")
        ? [{ id: this.settings.providers[index].id, raw: provider.apiKey }] : []);
    this.providerMigrationOverrides = new Map();
    this.providerCredentialErrors = new Map();
    await this.retryProviderCredentialMigration();
    if (this.pendingProviderKeys.length) new Notice("Provider key migration needs attention. Open provider settings to retry or repair. Existing credentials were preserved.");

    await this.retryMcpCredentialMigration();

    const resetDocumentAutoTools = TEXT_DOCUMENT_MUTATION_TOOLS.filter((name) =>
      savedSettings?.codriverVaultToolSettings?.[name]?.allowAutomaticExecution === true &&
      savedSettings?.codriverVaultToolSettings?.[name]?.documentAutoConsentVersion !== TEXT_DOCUMENT_AUTO_CONSENT_VERSION);
    if (resetDocumentAutoTools.length) {
      const titles = resetDocumentAutoTools.map((name) => name === "codriver_vault_create_note" ? "Create note" : "Patch note");
      new Notice(`Canvas support expanded the tool scope. Previous Auto permissions were reset for ${titles.join(" and ")}; enable them again in Settings if desired.`);
    }

    if (
      (
        hasPersistedApiKey(savedSettings) ||
        needsAudioTranscriptionMigration ||
        needsVoiceInputMigration ||
        needsVaultAudioConsentMigration ||
        needsTextDocumentConsentMigration ||
        needsMaxMcpToolsMigration ||
        needsSkillFolderPathMigration ||
        needsHiddenSkillFolderPathMigration
        || needsSkillOfferCleanup
      ) &&
      typeof this.saveData === "function" &&
      !this.pendingProviderKeys.length
    ) {
      await this.persistSettings();
    }
  }

  async saveSettings() {
    this.settings = normalizeSettings(this.settings);
    this.chatController?.voiceInput?.revalidate();
    await this.persistSettings();
    this.registerProviders();
    this.chatController?.updateSettings(this.settings, this.providerRegistry);
    this.commandActionModal?.chatController?.updateSettings(this.settings, this.providerRegistry);
    await this.diagnosticLogger?.refresh();
    this.refreshChatViews();
    this.commandActionModal?.render?.();
  }

  getMcpCredentialService() {
    this.mcpCredentialService ??= new McpCredentialService(this.app?.secretStorage, { oauthService: this.getMcpOAuthService() });
    return this.mcpCredentialService;
  }

  getMcpOAuthService() {
    this.mcpOAuthService ??= new McpOAuthService({
      storage: this.app?.secretStorage,
      diagnostics: () => this.diagnosticLogger,
      isSupported: () => !Platform.isMobile && typeof requireApiVersion === "function" && requireApiVersion("1.11.5"),
      getServer: (id) => this.settings?.mcpServers?.filter((server) => server.id === id).length === 1 ? this.getMcpServerSettings(id) : null,
      isShared: (name, id) => this.getConnectionRemoval().shared(name, "MCP server", id),
      saveSession: async (server, session, assertCurrent) => {
        this.assertProviderMigrationComplete();
        assertCurrent();
        const current = this.getMcpServerSettings(server.id);
        const record = { ...current, oauthSession: session };
        const snapshot = { ...this.settings, mcpServers: this.settings.mcpServers.map((item) => item.id === server.id ? record : item) };
        await this.saveData(createPersistableSettings(snapshot));
        assertCurrent();
        this.settings.mcpServers = this.settings.mcpServers.map((item) => item.id === server.id ? { ...item, oauthSession: session } : item);
      },
      queue: (action) => {
        const pending = (this.settingsWritePromise || Promise.resolve()).then(action);
        this.settingsWritePromise = pending.catch(() => {});
        return pending;
      }
    });
    return this.mcpOAuthService;
  }

  getChatGptConnection() {
    this.chatGptConnection ??= new ChatGptConnection({
      storage: this.app?.secretStorage,
      onChange: (kind) => {
        this.chatController?.handleChatGptConnectionChange(kind);
        void this.commandActionModal?.chatController?.notifyStateChanged();
      },
      getRuntimeProblem: () => {
        if (Platform?.isMobile) return "ChatGPT sign-in is unavailable on mobile.";
        if (!Platform?.isDesktopApp || (!Platform.isWin && !Platform.isLinux && !Platform.isMacOS)) {
          return "ChatGPT sign-in requires Obsidian Desktop on Windows, Linux, or macOS.";
        }
        if (!requireApiVersion?.("1.11.5")) return "Update Obsidian to 1.11.5 or later to use protected Secret Storage.";
        if (!canUseDesktopOAuth()) return "This Obsidian installation does not provide the required desktop networking and cryptography.";
        if (typeof globalThis.navigator?.locks?.request !== "function") return "This Obsidian installation does not support ChatGPT connection locking.";
        let electron;
        try {
          electron = require("electron");
        } catch { /* The browser opener may be unavailable in the desktop runtime. */ }
        if (typeof electron?.shell?.openExternal !== "function") return "CoDriver cannot open the system browser from this Obsidian installation.";
        if (!Platform.isLinux && !Platform.isMacOS) return "";
        try {
          // Obsidian Desktop exposes main-process Safe Storage through its Electron bridge.
          const safeStorage = electron.safeStorage ?? electron.remote?.safeStorage;
          const supportedBackend = !Platform.isLinux ||
            ["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"].includes(safeStorage?.getSelectedStorageBackend?.());
          if (supportedBackend && safeStorage?.isEncryptionAvailable?.() === true &&
            this.app?.secretStorage?.isEncryptionAvailable?.() === true) return "";
        } catch { /* An unavailable bridge cannot confirm encrypted storage. */ }
        return Platform.isLinux
          ? "ChatGPT sign-in requires encrypted Obsidian Secret Storage on Linux. Check GNOME Keyring or KWallet."
          : "ChatGPT sign-in requires encrypted Obsidian Secret Storage on macOS. Check access to Keychain.";
      },
      withLock: (name, action) => globalThis.navigator.locks.request(name, { ifAvailable: true }, (lock) => {
        if (!lock) throw new ChatGptConnectionError("busy");
        return action();
      }),
      openBrowser: (url) => require("electron").shell.openExternal(url)
    });
    return this.chatGptConnection;
  }

  getProviderCredentialService() {
    this.providerCredentialService ??= new ProviderCredentialService(this.app?.secretStorage);
    return this.providerCredentialService;
  }

  discardProviderCredentialDraft(draft) {
    if (!draft) return;
    const staged = this.providerMigrationOverrides?.get(draft.id);
    if (staged?.owner === draft) this.providerMigrationOverrides.delete(draft.id);
    this.getProviderCredentialService().stagedDrafts.delete(draft);
  }

  assertProviderMigrationComplete() {
    if (this.pendingProviderKeys?.length) throw new ProviderCredentialError("migration-pending");
  }

  getProviderCredentialStatus(provider) {
    if (this.settings.providers.filter((entry) => entry.id === provider.id).length !== 1) {
      return "Duplicate provider ID. Review the saved configuration before migration.";
    }
    const pending = this.pendingProviderKeys?.some((entry) => entry.id === provider.id);
    if (pending && this.providerMigrationOverrides?.has(provider.id)) {
      return "An API key change is prepared in memory. Resolve the remaining legacy keys and retry migration. Restart discards prepared changes.";
    }
    if (pending) return new ProviderCredentialError(this.providerCredentialErrors?.get(provider.id) || "migration-pending").message;
    try { this.getProviderCredentialService().resolve(provider); return ""; }
    catch (error) { return error instanceof ProviderCredentialError ? error.message : "Provider credentials are unavailable."; }
  }

  async retryProviderCredentialMigration() {
    const write = async () => {
      if (!this.pendingProviderKeys?.length) return [];
      const candidates = new Map();
      const results = [];
      for (const entry of this.pendingProviderKeys) {
        try {
          const provider = this.getProviderSettings(entry.id);
          if (!provider || this.settings.providers.filter((item) => item.id === entry.id).length !== 1) {
            throw new ProviderCredentialError("needs-review");
          }
          const override = this.providerMigrationOverrides?.get(entry.id);
          if (override && override.expected !== JSON.stringify(provider)) throw new ProviderCredentialError("needs-review");
          if (override?.key && this.getProviderCredentialService().readReference(override.candidate.apiKeySecretName) !== override.key) {
            throw new ProviderCredentialError("verification-failed");
          }
          candidates.set(entry.id, override?.candidate || this.getProviderCredentialService().migrate(provider, entry.raw));
          results.push({ id: entry.id, ok: true });
          this.providerCredentialErrors?.delete(entry.id);
        } catch (error) {
          const code = error instanceof ProviderCredentialError ? error.code : "save-failed";
          this.providerCredentialErrors?.set(entry.id, code);
          results.push({ id: entry.id, ok: false, code });
        }
      }
      // Batch commit: never rewrite remaining plaintext into a partial snapshot.
      if (results.some((result) => !result.ok)) return results;
      const providers = this.settings.providers.map((provider) => candidates.get(provider.id) || provider);
      const snapshot = normalizeSettings({ ...this.settings, providers });
      try { await this.saveData(createPersistableSettings(snapshot)); }
      catch {
        for (const result of results) {
          result.ok = false;
          result.code = "save-failed";
          this.providerCredentialErrors?.set(result.id, result.code);
        }
        return results;
      }
      this.settings = snapshot;
      this.pendingProviderKeys = [];
      this.providerMigrationOverrides?.clear();
      this.providerCredentialErrors?.clear();
      this.getProviderCredentialService().migrationNames.clear();
      return results;
    };
    const pending = (this.settingsWritePromise ?? Promise.resolve()).then(write);
    this.settingsWritePromise = pending.catch(() => {});
    const results = await pending;
    // Startup registers providers once, after diagnostics have been initialized.
    if (results.length && this.chatController) {
      this.registerProviders();
      this.chatController.updateSettings(this.settings, this.providerRegistry);
      this.refreshChatViews();
    }
    return results;
  }

  async commitMcpServerRecord(candidate, expected = null, preserveEnabled = false, verifyCredential = null) {
    const write = async () => {
      this.assertProviderMigrationComplete();
      const current = this.getMcpServerSettings(candidate.id);
      const matchingCount = this.settings.mcpServers.filter((server) => server.id === candidate.id).length;
      if (expected ? matchingCount !== 1 : matchingCount !== 0) throw new McpCredentialError("save-failed");
      if (expected && (!current || mcpConnectionFingerprint(current, preserveEnabled) !== mcpConnectionFingerprint(expected, preserveEnabled))) {
        throw new McpCredentialError("save-failed");
      }
      const record = { ...candidate, tools: current?.tools ?? candidate.tools ?? [],
        ...(preserveEnabled && current ? { enabled: current.enabled } : {}) };
      const servers = this.settings.mcpServers.filter((server) => server.id !== record.id);
      const index = this.settings.mcpServers.findIndex((server) => server.id === record.id);
      servers.splice(index < 0 ? servers.length : index, 0, record);
      const snapshot = { ...this.settings, mcpServers: servers };
      verifyCredential?.();
      if (current?.authMode === "oauth" && bindingKey(current) !== bindingKey(record)) this.mcpOAuthService?.invalidate(current.id);
      await this.saveData(createPersistableSettings(snapshot));
      const live = this.getMcpServerSettings(candidate.id);
      if (expected && (!live || mcpConnectionFingerprint(live, preserveEnabled) !== mcpConnectionFingerprint(expected, preserveEnabled))) {
        throw new McpCredentialError("save-failed");
      }
      const committed = { ...record, tools: live?.tools ?? record.tools,
        ...(preserveEnabled && live ? { enabled: live.enabled } : {}) };
      this.settings.mcpServers = live
        ? this.settings.mcpServers.map((server) => server.id === committed.id ? committed : server)
        : [...this.settings.mcpServers, committed];
    };
    const pending = (this.settingsWritePromise ?? Promise.resolve()).then(write);
    this.settingsWritePromise = pending.catch(() => {});
    try { await pending; } catch { throw new McpCredentialError("save-failed"); }
  }

  async retryMcpCredentialMigration(serverId = null) {
    const service = this.getMcpCredentialService();
    const results = [];
    for (const original of [...this.settings.mcpServers]) {
      if (serverId && original.id !== serverId) continue;
      try {
        let expected = { ...original };
        await service.migrateServer(original, async (candidate, verifyCredential) => {
          await this.commitMcpServerRecord(candidate, expected, true, verifyCredential);
          expected = { ...this.getMcpServerSettings(original.id) };
        });
        results.push({ id: original.id, ok: true });
      } catch (error) {
        results.push({ id: original.id, ok: false, code: error instanceof McpCredentialError ? error.code : "save-failed" });
      }
    }
    this.chatController?.updateSettings(this.settings, this.providerRegistry);
    if (this.chatController) this.refreshChatViews();
    return results;
  }

  getMcpCredentialStatus(server) {
    if (this.settings.mcpServers.filter((entry) => entry.id === server.id).length !== 1) {
      return "Duplicate MCP server ID. Review the saved configuration before migration.";
    }
    return this.getMcpCredentialService().getStatus(server);
  }

  persistSettings(acknowledgedVersion = null) {
    // Serialize snapshots so another settings save cannot overwrite acknowledgement.
    const write = async () => {
      this.assertProviderMigrationComplete();
      const snapshot = acknowledgedVersion === null ? this.settings
        : { ...this.settings, releaseNotesAcknowledgedVersion: acknowledgedVersion };
      await this.saveData(createPersistableSettings(snapshot));
      if (acknowledgedVersion !== null) this.settings.releaseNotesAcknowledgedVersion = acknowledgedVersion;
    };
    const pending = (this.settingsWritePromise ?? Promise.resolve()).then(write);
    this.settingsWritePromise = pending.catch(() => {});
    return pending;
  }

  getDiagnosticLogPath() {
    return this.diagnosticLogger?.getCurrentLogPath() ?? "";
  }

  async readDiagnosticLogForSharing() {
    if (!this.diagnosticLogger) {
      return {
        ok: false,
        reason: "unavailable",
        path: "",
        content: ""
      };
    }

    return this.diagnosticLogger.readCurrentLog();
  }

  async restoreStartupSession() {
    if (
      this.settings.enableSessionHistory === false ||
      this.settings.sessionStartupBehavior !== "last"
    ) {
      return;
    }

    await this.chatController?.restoreLatestSavedSession();
  }

  async initializeAfterLayoutReady() {
    try {
      await this.reloadSkills(false);
      await this.reloadCommands(false);
      await this.restoreStartupSession();
    } catch {
      // Workspace initialization is best-effort and must not block the plugin UI.
    }
    try {
      this.refreshChatViews();
    } finally {
      this.setChatStartupPending(false);
    }
    void this.chatController?.preloadChatGptModels();
  }

  setChatStartupPending(pending) {
    if (typeof document === "undefined") return;
    document.body?.classList?.toggle("codriver-chat-initializing", pending);
    if (pending) {
      for (const view of document.querySelectorAll?.(".codriver-chat-view") ?? []) {
        view.classList.remove("codriver-chat-ready");
      }
    }
  }

  getStdioMcpRuntimeSupport() {
    return getStdioMcpRuntimeSupport();
  }

  isStdioMcpSupported() {
    return this.getStdioMcpRuntimeSupport().supported === true;
  }

  getStdioMcpUnavailableMessage() {
    const support = this.getStdioMcpRuntimeSupport();
    return support.message || STDIO_MCP_UNAVAILABLE_MESSAGE;
  }

  isMcpServerRuntimeBlocked(server) {
    return server?.transport === MCP_STDIO_TRANSPORT && !this.isStdioMcpSupported();
  }

  createProviderDraft(type = OPENAI_PROVIDER_TYPE) {
    const providerType = normalizeProviderType(type);
    const existingOfType = this.settings.providers.filter((provider) => provider.type === providerType).length;
    const provider = createProviderSettings(providerType, this.createUniqueProviderId(providerType));
    if (providerType === OPENAI_PROVIDER_TYPE) provider.endpoint = "";

    if (existingOfType > 0) {
      provider.name = `${provider.name} ${existingOfType + 1}`;
    }

    return provider;
  }

  createMcpServerDraft() {
    const server = createMcpServerSettings(this.createUniqueMcpServerId());
    server.authMode = "bearer";
    const count = this.settings.mcpServers.length + 1;
    server.name = count > 1 ? `MCP server ${count}` : server.name;
    if (!this.isStdioMcpSupported()) {
      server.transport = MCP_HTTP_TRANSPORT;
    }
    return server;
  }

  async saveProviderDraft(draft) {
    const existing = this.getProviderSettings(draft?.id);
    const providerType = normalizeProviderType(draft?.type);
    if (providerType === OPENAI_PROVIDER_TYPE) {
      const endpointError = getOpenAiCompatibleEndpointError(draft?.endpoint);
      if (endpointError) throw new Error(endpointError);
    }
    const id = existing?.id ?? this.createUniqueProviderId(providerType);
    const wasSelected = this.settings.selectedProviderId === existing?.id;
    const hadEnabledProvider = this.settings.providers.some((provider) => provider.enabled !== false);
    if (existing && this.settings.providers.filter((item) => item.id === id).length !== 1) {
      throw new ProviderCredentialError("needs-review");
    }
    const expected = existing ? JSON.stringify(existing) : null;
    const replacementKey = draft.credentialAction === "replace" ? validateKey(draft.credentialInput) : null;
    const prepared = this.getProviderCredentialService().prepareDraft(draft, existing);
    const provider = normalizeProviderSettings({
      ...prepared,
      id
    }, this.settings.providers.length);

    if (this.pendingProviderKeys?.length) {
      if (!existing || !this.pendingProviderKeys.some((entry) => entry.id === id) || !["replace", "clear"].includes(draft.credentialAction)) {
        throw new ProviderCredentialError("migration-pending");
      }
      this.providerMigrationOverrides.set(id, { expected, candidate: provider, key: replacementKey, owner: draft });
      const results = await this.retryProviderCredentialMigration();
      if (this.pendingProviderKeys.length) {
        throw new ProviderCredentialError(results.some((item) => !item.ok && item.id !== id) ? "other-pending" : "save-failed");
      }
      await this.refreshProviderSettings();
      return this.getProviderSettings(id);
    }

    const write = async () => {
      this.assertProviderMigrationComplete();
      const current = this.getProviderSettings(id);
      if (expected === null ? Boolean(current) : !current || JSON.stringify(current) !== expected) {
        throw new ProviderCredentialError("save-failed");
      }
      if (replacementKey && this.getProviderCredentialService().readReference(provider.apiKeySecretName) !== replacementKey) {
        throw new ProviderCredentialError("verification-failed");
      }
      const providers = current ? this.settings.providers.map((item) => item.id === id ? provider : item)
        : [...this.settings.providers, provider];
      const snapshot = { ...this.settings, providers };
      if (wasSelected || (!existing && !hadEnabledProvider && provider.enabled !== false)) {
        snapshot.selectedProviderId = provider.id;
        snapshot.selectedModelId = provider.model || null;
      }
      normalizeSettings(snapshot);
      try { await this.saveData(createPersistableSettings(snapshot)); }
      catch { throw new ProviderCredentialError("save-failed"); }
      this.settings = snapshot;
    };
    const pending = (this.settingsWritePromise ?? Promise.resolve()).then(write);
    this.settingsWritePromise = pending.catch(() => {});
    await pending;
    await this.refreshProviderSettings();

    return provider;
  }

  async refreshProviderSettings() {
    this.registerProviders();
    this.chatController?.updateSettings(this.settings, this.providerRegistry);
    await this.diagnosticLogger?.refresh();
    this.refreshChatViews();
  }

  async saveMcpServerDraft(draft) {
    const existing = this.getMcpServerSettings(draft?.id);
    if (existing?.authMode === "oauth" && this.getMcpOAuthService().locked(existing)) {
      if (mcpConnectionFingerprint({ ...draft, name: existing.name }) !== mcpConnectionFingerprint(existing)
        || (draft.credentialAction && draft.credentialAction !== "keep")) throw new McpCredentialError("invalid-credential");
    }
    const expected = existing ? { ...existing } : null;
    const id = existing?.id ?? this.createUniqueMcpServerId();
    if (draft?.transport === MCP_STDIO_TRANSPORT && !this.isStdioMcpSupported()) {
      throw new Error(this.getStdioMcpUnavailableMessage());
    }
    const credentialService = this.getMcpCredentialService();
    const prepared = await credentialService.prepareDraft(draft, existing);
    const server = normalizeMcpServerSettings({
      ...prepared,
      id
    }, this.settings.mcpServers.length);

    await this.commitMcpServerRecord(server, expected, false, () => credentialService.verifyDraft(draft, server));
    this.chatController?.updateSettings(this.settings, this.providerRegistry);
    if (this.chatController) this.refreshChatViews();

    return server;
  }

  createUniqueProviderId(type) {
    const providerType = normalizeProviderType(type);
    let count = this.settings.providers.filter((provider) => provider.type === providerType).length + 1;
    let id = createProviderId(providerType, count);

    while (this.getProviderSettings(id)) {
      count += 1;
      id = createProviderId(providerType, count);
    }

    return id;
  }

  createUniqueMcpServerId() {
    let count = this.settings.mcpServers.length + 1;
    let id = `mcp-server-${count}`;

    while (this.getMcpServerSettings(id)) {
      count += 1;
      id = `mcp-server-${count}`;
    }

    return id;
  }

  async updateProviderSettings(providerId, update) {
    const provider = this.getProviderSettings(providerId);
    if (!provider) {
      return;
    }

    const nextType = update?.type ? normalizeProviderType(update.type) : provider.type;
    const typeChanged = nextType !== provider.type;
    const nextDefaults = createProviderSettings(nextType, provider.id);

    Object.assign(provider, update, {
      type: nextType
    });

    if (typeChanged) {
      provider.name = nextDefaults.name;
      provider.endpoint = nextDefaults.endpoint;
      provider.apiVersion = nextDefaults.apiVersion;
      provider.temperature = nextDefaults.temperature;
      provider.maxOutputTokens = nextDefaults.maxOutputTokens;
      provider.model = "";
      provider.models = [];
      provider.hiddenModels = [];
      provider.apiKeySecretName = "";
      provider.enablePromptCaching = nextDefaults.enablePromptCaching;
      provider.promptCacheTtl = nextDefaults.promptCacheTtl;
    }

    await this.saveSettings();
  }

  async updateMcpServerSettings(serverId, update) {
    const server = this.getMcpServerSettings(serverId);
    if (!server) {
      return;
    }

    const nextTransport = update?.transport ?? server.transport;
    if (nextTransport === MCP_STDIO_TRANSPORT && update?.enabled === true && !this.isStdioMcpSupported()) {
      return;
    }

    if (update?.transport === MCP_STDIO_TRANSPORT && !this.isStdioMcpSupported()) {
      return;
    }

    Object.assign(server, update);
    await this.saveSettings();
  }

  getLoadedSkillsForSettings() {
    return this.chatController?.getSkillsForSettings() ?? [];
  }

  getLoadedCommandsForSettings() {
    return this.chatController?.getCommandsForSettings() ?? [];
  }

  async updateCommandSettings(commandId, update) {
    const id = String(commandId ?? "").trim().toLowerCase();
    if (!id || !Object.prototype.hasOwnProperty.call(update ?? {}, "enabled")) return;
    this.settings.commandSettings ??= {};
    this.settings.commandSettings[id] = { enabled: update.enabled !== false };
    await this.saveSettings();
    this.chatController.loadCommands(this.chatController.commands);
  }

  async updateCommandFolderPath(value) {
    const nextPath = validateCommandFolderPath(value);
    const candidate = new CommandFolderLoader(this.app, nextPath);
    await candidate.ensureDirectory();
    const previousPath = this.settings.commandFolderPath;
    const previousLoader = this.commandFolderLoader;
    this.settings.commandFolderPath = nextPath;
    this.commandFolderLoader = candidate;
    try { await this.saveSettings(); }
    catch (error) { this.settings.commandFolderPath = previousPath; this.commandFolderLoader = previousLoader; throw error; }
    return this.reloadCommands(false);
  }

  async openCommandFile(path, newLeaf = true) {
    const file = this.commandFolderLoader.getCommandFile(path);
    const workspace = this.app.workspace;
    const leaf = workspace?.getLeaf?.(newLeaf ? "tab" : false);
    if (leaf?.openFile) { await leaf.openFile(file); workspace?.revealLeaf?.(leaf); return { opened: true, path: file.path }; }
    if (workspace?.openLinkText) { await workspace.openLinkText(file.path, "", newLeaf === true); return { opened: true, path: file.path }; }
    throw new Error("Obsidian workspace file opening API is not available.");
  }

  async createUserCommand(name) {
    const existing = this.getLoadedCommandsForSettings().find((command) => command.id === String(name ?? "").toLowerCase());
    if (existing) throw createDuplicateCommandError(name, existing.sourcePath);
    const created = await this.commandFolderLoader.createCommand(name);
    return { ...created, reloadResult: await this.reloadCommands(false) };
  }

  async updateSkillSettings(skillId, update) {
    const normalizedSkillId = String(skillId || "").trim();
    if (!normalizedSkillId || !this.chatController?.skillRegistry.get(normalizedSkillId)) {
      return;
    }

    if (!Object.prototype.hasOwnProperty.call(update ?? {}, "enabled")) {
      return;
    }

    this.settings.skillSettings ??= {};
    this.settings.skillSettings[normalizedSkillId] = {
      enabled: update.enabled !== false
    };
    await this.saveSettings();
  }

  async updateSkillFolderPath(value) {
    const nextPath = validateSkillFolderPath(value);
    const candidateLoader = new SkillFolderLoader(this.app, nextPath);
    await candidateLoader.ensureDirectory();

    const previousPath = this.settings.skillFolderPath;
    const previousLoader = this.skillFolderLoader;
    this.settings.skillFolderPath = nextPath;
    this.skillFolderLoader = candidateLoader;
    try {
      await this.saveSettings();
    } catch (error) {
      this.settings.skillFolderPath = previousPath;
      this.skillFolderLoader = previousLoader;
      throw error;
    }

    return this.reloadSkills(false);
  }

  async openSkillFile(path, newLeaf = true) {
    const file = this.skillFolderLoader.getSkillFile(path);
    const workspace = this.app.workspace;
    const leaf = workspace?.getLeaf?.(newLeaf ? "tab" : false);
    if (leaf?.openFile) {
      await leaf.openFile(file);
      workspace?.revealLeaf?.(leaf);
      return { opened: true, path: file.path };
    }
    if (workspace?.openLinkText) {
      await workspace.openLinkText(file.path, "", newLeaf === true);
      return { opened: true, path: file.path };
    }
    throw new Error("Obsidian workspace file opening API is not available.");
  }

  async createUserSkill(name) {
    const existing = this.getLoadedSkillsForSettings().find((skill) => skill.id === name);
    if (existing) {
      throw createDuplicateSkillError(name, existing.sourcePath);
    }

    const created = await this.skillFolderLoader.createSkill(name);
    const reloadResult = await this.reloadSkills(false);
    return {
      ...created,
      reloadResult
    };
  }

  async updateMcpToolSettings(serverId, toolName, update) {
    if (serverId === CODRIVER_VAULT_SERVER_ID) {
      if (!CODRIVER_VAULT_TOOL_NAMES.includes(toolName)) {
        return;
      }

      this.settings.codriverVaultToolSettings ??= {};
      const current = this.settings.codriverVaultToolSettings[toolName] ?? {};
      const next = {
        ...current
      };
      let changed = false;
      if (
        toolName !== CODRIVER_VAULT_TRANSCRIBE_AUDIO_TOOL_NAME &&
        Object.prototype.hasOwnProperty.call(update ?? {}, "enabled")
      ) {
        next.enabled = update.enabled !== false;
        changed = true;
      }
      if (
        CODRIVER_VAULT_CONFIGURABLE_AUTO_TOOL_NAMES.includes(toolName) &&
        Object.prototype.hasOwnProperty.call(update ?? {}, "allowAutomaticExecution")
      ) {
        next.allowAutomaticExecution = update.allowAutomaticExecution === true;
        if (TEXT_DOCUMENT_MUTATION_TOOLS.includes(toolName)) next.documentAutoConsentVersion = TEXT_DOCUMENT_AUTO_CONSENT_VERSION;
        if (toolName === CODRIVER_VAULT_TRANSCRIBE_AUDIO_TOOL_NAME) {
          next.autoConsentVersion = VAULT_AUDIO_AUTO_CONSENT_VERSION;
        }
        changed = true;
      }
      if (!changed) {
        return;
      }
      this.settings.codriverVaultToolSettings[toolName] = next;
      await this.saveSettings();
      return;
    }

    const server = this.getMcpServerSettings(serverId);
    if (!server || !Array.isArray(server.tools)) {
      return;
    }

    if (this.isMcpServerRuntimeBlocked(server)) {
      return;
    }

    const tool = server.tools.find((item) => item.name === toolName);
    if (!tool) {
      return;
    }

    Object.assign(tool, update);
    await this.saveSettings();
  }

  async updateMcpToolsEnabled(serverId, toolNames, enabled) {
    const requestedToolNames = new Set(normalizeStringArray(toolNames));
    if (requestedToolNames.size === 0) {
      return;
    }

    const nextEnabled = enabled !== false;
    let changed = false;
    if (serverId === CODRIVER_VAULT_SERVER_ID) {
      this.settings.codriverVaultToolSettings ??= {};
      for (const toolName of CODRIVER_VAULT_TOOL_NAMES) {
        if (
          toolName === CODRIVER_VAULT_TRANSCRIBE_AUDIO_TOOL_NAME ||
          !requestedToolNames.has(toolName)
        ) {
          continue;
        }

        const current = this.settings.codriverVaultToolSettings[toolName] ?? { enabled: true };
        if (current.enabled !== nextEnabled) {
          this.settings.codriverVaultToolSettings[toolName] = {
            ...current,
            enabled: nextEnabled
          };
          changed = true;
        }
      }
    } else {
      const server = this.getMcpServerSettings(serverId);
      if (!server || !Array.isArray(server.tools) || this.isMcpServerRuntimeBlocked(server)) {
        return;
      }

      for (const tool of server.tools) {
        if (!requestedToolNames.has(tool.name) || tool.available === false) {
          continue;
        }

        if (tool.enabled !== nextEnabled) {
          tool.enabled = nextEnabled;
          changed = true;
        }
      }
    }

    if (changed) {
      await this.saveSettings();
    }
  }

  async updateAudioTranscriptionSettings(update) {
    const current = normalizeAudioTranscriptionSettings(this.settings.audioTranscription);
    const next = normalizeAudioTranscriptionSettings({
      ...current,
      ...(update ?? {})
    });
    const validation = resolveAudioTranscriptionSelection({
      ...this.settings,
      audioTranscription: next
    }, {
      requireEnabled: false
    });
    if (next.enabled && !validation.ok) {
      return validation;
    }

    this.settings.audioTranscription = next;
    await this.saveSettings();
    return {
      ok: true,
      ...next
    };
  }

  async updateVoiceInputSettings(update) {
    const next = normalizeVoiceInputSettings({ ...normalizeVoiceInputSettings(this.settings.voiceInput), ...(update ?? {}) });
    const validation = resolveVoiceInputSelection({ ...this.settings, voiceInput: next }, { requireEnabled: false });
    if (next.enabled && !validation.ok) return validation;
    this.settings.voiceInput = next;
    await this.saveSettings();
    return { ok: true, ...next };
  }

  async selectProvider(providerId) {
    const provider = this.getProviderSettings(providerId);
    if (!provider) {
      return;
    }

    provider.enabled = true;
    this.settings.selectedProviderId = provider.id;
    this.settings.selectedModelId = getPreferredVisibleProviderModel(provider);
    await this.saveSettings();
    if (this.chatController?.getPreferredChatGptSelection()) {
      return this.chatController.setDefaultChatGptSelection(null);
    }
  }

  getConnectionRemoval() {
    this.connectionRemoval ??= new ConnectionRemoval(this, async (snapshot) => {
      const normalized = normalizeSettings(snapshot);
      await this.saveData(createPersistableSettings(normalized));
      return normalized;
    });
    return this.connectionRemoval;
  }

  prepareConnectionRemoval(kind, id) {
    return this.getConnectionRemoval().prepare(kind, id);
  }

  forgetConnectionRemoval(review) {
    this.connectionRemoval?.forget(review);
  }

  async applyConnectionRemoval(review, removeSecret, retry = false, signal = null) {
    const result = await this.getConnectionRemoval().execute(review, removeSecret, retry, signal);
    this.registerProviders();
    this.chatController?.updateSettings(this.settings, this.providerRegistry);
    await this.diagnosticLogger?.refresh();
    this.refreshChatViews();
    return result;
  }

  async removeProvider(providerId, options = null) {
    if (options?.review) {
      if (options.review.kind !== "provider" || options.review.id !== providerId) throw new ConnectionRemovalError("stale");
      return this.applyConnectionRemoval(options.review, options.removeSecret === true, false, options.signal);
    }
    const provider = this.getProviderSettings(providerId);
    if (!provider) {
      return;
    }

    this.settings.providers = this.settings.providers.filter((item) => item.id !== providerId);
    if (this.settings.selectedProviderId === providerId) {
      const nextProvider = this.settings.providers.find((item) => item.enabled !== false);
      this.settings.selectedProviderId = nextProvider?.id ?? null;
      this.settings.selectedModelId = nextProvider?.model || null;
    }

    await this.saveSettings();
  }

  async removeMcpServer(serverId, options = null) {
    if (options?.review) {
      if (options.review.kind !== "MCP server" || options.review.id !== serverId) throw new ConnectionRemovalError("stale");
      return this.applyConnectionRemoval(options.review, options.removeSecret === true, false, options.signal);
    }
    const server = this.getMcpServerSettings(serverId);
    if (!server) {
      return;
    }

    this.settings.mcpServers = this.settings.mcpServers.filter((item) => item.id !== serverId);
    await this.saveSettings();
  }

  async discoverMcpServerTools(serverId) {
    const server = this.getMcpServerSettings(serverId);
    if (!server) {
      return {
        ok: false,
        message: "MCP server is not configured.",
        tools: []
      };
    }

    if (this.isMcpServerRuntimeBlocked(server)) {
      return {
        ok: false,
        message: this.getStdioMcpUnavailableMessage(),
        tools: server.tools ?? []
      };
    }

    if (server.transport === MCP_STDIO_TRANSPORT && !server.command) {
      return {
        ok: false,
        message: "Set an MCP stdio command before discovering tools.",
        tools: server.tools ?? []
      };
    }

    if (server.transport === MCP_HTTP_TRANSPORT && !server.endpoint) {
      return {
        ok: false,
        message: "Set an MCP HTTP endpoint before discovering tools.",
        tools: server.tools ?? []
      };
    }

    try {
      const Client = server.transport === MCP_STDIO_TRANSPORT
        ? McpStdioClient
        : McpHttpClient;
      const client = new Client(server, {
        credentialService: this.getMcpCredentialService(),
        oauthService: this.getMcpOAuthService(),
        diagnostics: this.diagnosticLogger
      });
      const discoveredTools = await client.discoverTools();
      server.tools = mergeDiscoveredMcpTools(server.tools, discoveredTools);
      await this.saveSettings();

      return {
        ok: true,
        message: `Discovered ${server.tools.length} MCP tool(s).`,
        tools: server.tools
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown MCP discovery error.";
      return {
        ok: false,
        message: `Unable to discover MCP tools. ${detail}`,
        tools: server.tools ?? []
      };
    }
  }

  async testProviderDraftConnection(draft) {
    if (normalizeProviderType(draft?.type) === OPENAI_PROVIDER_TYPE) {
      const endpointError = getOpenAiCompatibleEndpointError(draft?.endpoint);
      if (endpointError) return { ok: false, message: endpointError, models: [] };
    }
    const providerSettings = normalizeProviderSettings({
      ...draft,
      id: draft?.id || "provider-draft"
    }, 0);

    if (!providerSettings.endpoint) {
      return {
        ok: false,
        message: "Set a provider endpoint before testing the connection.",
        models: []
      };
    }

    try {
      const action = draft.credentialAction || "keep";
      let storage;
      if (action === "replace") {
        const key = validateKey(draft.credentialInput);
        providerSettings.apiKeySecretName = "codriver-provider-draft";
        storage = { getSecret: () => key };
      } else if (action === "clear") {
        providerSettings.apiKeySecretName = "";
        storage = { getSecret: () => null };
      } else if (action !== "keep") throw new ProviderCredentialError("invalid-credential");
      const provider = this.createProvider(providerSettings, storage);
      const result = await provider.testConnection();
      const modelText = `Model list endpoint responded with ${result.modelCount} model(s).`;

      return {
        ok: true,
        message: `Connected to the provider. ${modelText}`,
        models: result.models,
        ...(result.modelReasoningEfforts ? { modelReasoningEfforts: result.modelReasoningEfforts } : {})
      };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof ProviderCredentialError ? error.message : "Unable to connect to the provider. Check the endpoint, API key and account access.",
        models: []
      };
    }
  }

  getProviderSettings(providerId) {
    return this.settings.providers.find((item) => item.id === providerId);
  }

  getMcpServerSettings(serverId) {
    return this.settings.mcpServers.find((item) => item.id === serverId);
  }

  registerProviders() {
    this.providerRegistry.clear();

    for (const providerSettings of this.settings.providers) {
      if (providerSettings.enabled === false) {
        continue;
      }

      const provider = this.createProvider(providerSettings);
      if (provider) {
        this.providerRegistry.register(provider);
      }
    }
  }

  refreshChatViews() {
    const leaves = this.app.workspace.getLeavesOfType?.(VIEW_TYPE_CODRIVER) ?? [];
    for (const leaf of leaves) {
      leaf.view?.render?.();
    }
  }

  createProvider(providerSettings, draftStorage = null) {
    const pendingWithoutReference = this.pendingProviderKeys?.some((entry) => entry.id === providerSettings.id) && !providerSettings.apiKeySecretName;
    const secretStorage = draftStorage || { getSecret: () => {
      if (pendingWithoutReference) {
        throw new ProviderCredentialError("migration-pending");
      }
      return this.getProviderCredentialService().resolve(providerSettings);
    } };
    // Ensure adapter no-key paths cannot silently bypass a pending legacy key.
    if (!draftStorage && pendingWithoutReference) providerSettings = { ...providerSettings, apiKeySecretName: "codriver-provider-migration-pending" };
    if (providerSettings.type === ANTHROPIC_PROVIDER_TYPE) {
      return new AnthropicProvider(providerSettings, {
        secretStorage,
        diagnostics: this.diagnosticLogger
      });
    }

    if (providerSettings.type === GEMINI_PROVIDER_TYPE) {
      return new GeminiProvider(providerSettings, {
        secretStorage,
        diagnostics: this.diagnosticLogger
      });
    }

    if (providerSettings.type === OPENAI_PROVIDER_TYPE) {
      return new OpenAiCompatibleProvider(providerSettings, {
        secretStorage,
        diagnostics: this.diagnosticLogger
      });
    }

    return null;
  }

  async reloadSkills(showNotice = true) {
    const pending = (this.skillReloadPromise ?? Promise.resolve()).then(() => this.reloadSkillsNow(showNotice));
    this.skillReloadPromise = pending.catch(() => {});
    return pending;
  }

  async reloadSkillsNow(showNotice = true) {
    const loader = this.skillFolderLoader;
    const directory = loader.getDirectory();
    const assertCurrent = () => {
      if (loader !== this.skillFolderLoader || directory !== this.settings.skillFolderPath) {
        throw new Error("The skills folder changed. Reload skills again.");
      }
    };
    let sources = [];
    const errors = [];
    try {
      let loadResult = await loader.loadSkillSources();
      assertCurrent();
      const initialSources = Array.isArray(loadResult) ? loadResult : loadResult?.sources ?? [];
      sources = initialSources;
      const installation = await loader.ensureBuiltinSkills(initialSources, assertCurrent);
      errors.push(...installation.errors);
      if (installation.created) {
        loadResult = await loader.loadSkillSources();
        assertCurrent();
      }
      errors.push(...(Array.isArray(loadResult) ? [] : loadResult?.errors ?? []));
      if (Array.isArray(loadResult)) {
        sources = loadResult;
      } else {
        sources = Array.isArray(loadResult?.sources) ? loadResult.sources : [];
      }
    } catch (error) {
      errors.push({
        path: this.skillFolderLoader.getDirectory(),
        message: error instanceof Error ? error.message : "Unknown user skill load error."
      });
    }

    if (loader !== this.skillFolderLoader || directory !== this.settings.skillFolderPath) {
      return { loaded: [], errors: [{ path: directory, message: "The skills folder changed. Reload skills again." }] };
    }
    const result = this.chatController.loadExternalSkillSources(bindBuiltinSkillSources(sources, directory));
    result.errors.push(...errors);
    this.skillReloadResult = result;
    if (showNotice) {
      new Notice(createSkillReloadMessage(result));
    }
    this.refreshChatViews();
    return result;
  }

  async prepareBuiltinSkillReset(id, path) {
    const builtin = getBuiltinSkill(id);
    const skill = this.getLoadedSkillsForSettings().find((item) => item.builtinId === id && item.sourcePath === path);
    if (!builtin || !skill) throw new Error("The built-in skill is no longer available. Reload skills.");
    const loader = this.skillFolderLoader;
    const file = loader.getSkillFile(path);
    const before = await loader.readVaultFile(file);
    const review = Object.freeze({ id, path });
    this.builtinSkillResetReviews ??= new WeakMap();
    this.builtinSkillResetReviews.set(review, { loader, file, before, skillId: skill.id });
    return review;
  }

  async resetBuiltinSkill(review, isCurrent) {
    const state = this.builtinSkillResetReviews?.get(review);
    const builtin = getBuiltinSkill(review?.id);
    if (!state || !builtin || typeof isCurrent !== "function" || !isCurrent()) {
      throw new Error("The skill reset confirmation expired.");
    }
    const assertCurrent = () => {
      if (!isCurrent() || state.loader !== this.skillFolderLoader || state.loader.getDirectory() !== this.settings.skillFolderPath ||
          state.loader.getSkillFile(review.path) !== state.file) throw new Error("The skill changed. Confirm its reset again.");
      if (this.getLoadedSkillsForSettings().some((skill) => skill.id === review.id && skill.sourcePath !== review.path)) {
        throw new Error("Another local skill already uses the default name. Resolve the conflict before resetting.");
      }
      this.app.workspace?.iterateAllLeaves?.((leaf) => {
        const view = leaf?.view;
        if (view?.file === state.file && (view.dirty === true || view.saving === true ||
            (typeof view.getViewData === "function" && view.getViewData() !== state.before))) {
          throw new Error("Save the skill editor before restoring defaults.");
        }
      });
    };
    assertCurrent();
    if (typeof this.app.vault.process !== "function") throw new Error("Skill reset requires Obsidian Vault.process.");
    this.builtinSkillResetReviews.delete(review);
    await this.app.vault.process(state.file, (current) => {
      assertCurrent();
      if (current !== state.before) throw new Error("The skill changed. Confirm its reset again.");
      return builtin.content;
    });
    let reloadResult;
    try {
      if (state.skillId !== builtin.id) {
        this.settings.skillSettings ??= {};
        this.settings.skillSettings[builtin.id] = { enabled: this.settings.skillSettings[state.skillId]?.enabled !== false };
        await this.saveSettings();
      }
    } finally { reloadResult = await this.reloadSkills(false); }
    return { path: review.path, reloadResult };
  }

  async reloadCommands(showNotice = true) {
    let commands = [];
    const errors = [];
    try {
      const result = await this.commandFolderLoader.loadCommands();
      commands = result.commands;
      errors.push(...result.errors);
    } catch (error) {
      errors.push({ path: this.commandFolderLoader.getDirectory(), message: error instanceof Error ? error.message : "Unknown command load error." });
    }
    const loaded = this.chatController.loadCommands(commands);
    const result = { loaded, errors };
    this.commandReloadResult = result;
    if (showNotice) new Notice(errors.length ? `Loaded ${loaded.length} commands. ${errors.length} command(s) failed.` : `Loaded ${loaded.length} commands`);
    this.refreshChatViews();
    return result;
  }

  async activateView() {
    const existingLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CODRIVER);
    if (existingLeaves.length > 0) {
      this.app.workspace.revealLeaf(existingLeaves[0]);
      return;
    }

    const leaf = this.app.workspace.getRightLeaf(false);
    if (!leaf) {
      new Notice("Unable to open CoDriver.");
      return;
    }

    await leaf.setViewState({
      type: VIEW_TYPE_CODRIVER,
      active: true
    });

    this.app.workspace.revealLeaf(leaf);
  }
}

module.exports = CoDriverPlugin;

function createSkillReloadMessage(result) {
  if (result.errors.length > 0) {
    return `Loaded ${result.loaded.length} skills. ${formatSkillErrors(result.errors)}`;
  }

  return `Loaded ${result.loaded.length} skills`;
}

function formatSkillErrors(errors) {
  const firstError = errors[0];
  if (!firstError) {
    return "";
  }

  return `${errors.length} skill(s) failed. First error: ${firstError.path}: ${firstError.message}`;
}
