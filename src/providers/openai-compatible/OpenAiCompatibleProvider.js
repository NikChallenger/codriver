const { Platform } = require("obsidian");
const { OPENAI_COMPATIBLE_PROVIDER_TYPE } = require("../../constants");
const { OpenAiCompatibleClient, getCatalogEffortSettings } = require("./OpenAiCompatibleClient");
const { OpenAiCompatibleTranscriptionAdapter } = require("./OpenAiCompatibleTranscriptionAdapter");
const { getOpenAiReasoningEffortOptions } = require("../OpenAiReasoningEffort");

class OpenAiCompatibleProvider {
  constructor(settings, options = {}) {
    this.id = settings.id;
    this.name = settings.name;
    this.type = OPENAI_COMPATIBLE_PROVIDER_TYPE;
    const enableCors = settings.enableCors === true;
    const desktopCorsStreaming = enableCors && Platform?.isDesktopApp === true;
    this.supportsStreaming = !enableCors || desktopCorsStreaming;
    this.allowResponseRetries = !enableCors;
    this.defaultModel = settings.model;
    this.legacyEffort = parseOptionalString(settings.reasoningEffort);
    this.legacyEffortModel = settings.reasoningEffortModel ?? settings.model;
    this.models = Array.isArray(settings.models) ? settings.models : [];
    this.modelReasoningEfforts = new Map();
    if (Array.isArray(settings.modelReasoningEfforts)) {
      const listed = new Set(this.models);
      for (const entry of settings.modelReasoningEfforts) {
        if (!Array.isArray(entry)) continue;
        const [model, levels] = entry;
        if (!listed.has(model) || !Array.isArray(levels)) continue;
        const options = getCatalogEffortSettings(settings.endpoint, model, levels);
        if (options.size) this.modelReasoningEfforts.set(model, options);
      }
    }
    this.hiddenModels = Array.isArray(settings.hiddenModels) ? settings.hiddenModels : [];
    this.apiKeySecretName = settings.apiKeySecretName;
    this.endpoint = settings.endpoint;
    this.secretStorage = options.secretStorage;
    this.diagnostics = options.diagnostics ?? null;
    this.continuationBinding = JSON.stringify({
      id: this.id,
      endpoint: settings.endpoint,
      apiKeySecretName: this.apiKeySecretName,
      temperature: settings.temperature,
      topP: settings.topP,
      topK: settings.topK,
      reasoningEffort: settings.reasoningEffort,
      reasoningEffortModel: this.legacyEffort ? this.legacyEffortModel : undefined,
      enableCors,
      desktopCorsStreaming
    });
    this.client = new OpenAiCompatibleClient(settings.endpoint, () => this.resolveApiKey(), {
      diagnostics: this.diagnostics,
      fetch: options.fetch,
      enableCors,
      desktopCorsStreaming,
      requestOptions: {
        temperature: parseOptionalNumber(settings.temperature),
        top_p: parseOptionalNumber(settings.topP),
        top_k: parseOptionalInteger(settings.topK)
      }
    });
  }

  resolveApiKey() {
    if (!this.apiKeySecretName || !this.secretStorage?.getSecret) {
      return "";
    }

    return this.secretStorage.getSecret(this.apiKeySecretName) ?? "";
  }

  getReasoningEffortOptions(model) {
    return this.client.baseUrl === "https://api.openai.com/v1"
      ? getOpenAiReasoningEffortOptions(model)
      : [...(this.modelReasoningEfforts.get(model)?.keys() ?? [])];
  }

  getLegacyReasoningEffort(model) {
    if (model === this.legacyEffortModel && this.getReasoningEffortOptions(model).includes(this.legacyEffort)) return this.legacyEffort;
  }

  async sendMessage(request) {
    if (request.reasoningEffort && !this.getReasoningEffortOptions(request.model).includes(request.reasoningEffort)) {
      throw new Error("The selected reasoning effort is unavailable for this model.");
    }
    return this.client.createChatCompletion(request.model, request.messages, request.signal, {
      reasoningEffort: this.modelReasoningEfforts.get(request.model)?.get(request.reasoningEffort) ?? request.reasoningEffort,
      legacyReasoningEffort: request.model && request.model === this.legacyEffortModel ? this.legacyEffort : undefined,
      nativeTools: request.nativeTools,
      providerContext: request.providerContext,
      continuationMessages: request.continuationMessages,
      toolResults: request.toolResults,
      onProgress: request.onProgress,
      onDiagnosticSecret: request.onDiagnosticSecret
    });
  }

  getContinuationBinding() {
    const apiKey = this.resolveApiKey();
    const keyFingerprint = typeof apiKey === "string" ? fingerprintSecret(apiKey) : "async-secret";
    return `${this.continuationBinding}:${keyFingerprint}`;
  }

  async testConnection() {
    return this.client.testConnection();
  }

  async listModels() {
    return this.client.listModels();
  }

  createAudioTranscriptionAdapter() {
    return new OpenAiCompatibleTranscriptionAdapter(
      this.endpoint,
      () => this.resolveApiKey(),
      {
        authenticationRequired: Boolean(String(this.apiKeySecretName || "").trim())
      }
    );
  }

}

function parseOptionalNumber(value) {
  if (value === null || value === undefined || value === "") {
    return undefined;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseOptionalInteger(value) {
  if (value === null || value === undefined || value === "") {
    return undefined;
  }

  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function parseOptionalString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function fingerprintSecret(value) {
  let hash = 2166136261;
  const text = String(value ?? "");
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

module.exports = {
  OpenAiCompatibleProvider
};
