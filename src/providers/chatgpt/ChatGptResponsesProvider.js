const { openDesktopStreamingResponse } = require("../DesktopStreamingTransport");
const { consumeServerSentEvents } = require("../StreamingTransport");
const { getOpenAiReasoningEffortOptions } = require("../OpenAiReasoningEffort");
const { validateExternalMcpToolArguments } = require("../../mcp/McpArgumentValidator");
const { CODRIVER_API_CALL_TOOL_NAME, CODRIVER_VAULT_SERVER_ID } = require("../../mcp/CodriverVaultMcpServer");
const { MAX_CITATIONS, normalizeWebSearch } = require("../../chat/WebSearchCitations");
const { assertActive, ChatGptConnectionError, RESOURCE } = require("./ChatGptOAuth");

const CHATGPT_PLAN_PROVIDER_ID = "chatgpt-plan";
const CHATGPT_PLAN_PROVIDER_NAME = "ChatGPT Subscription";
const CHATGPT_USAGE_URL = "https://chatgpt.com/settings/usage";
const MAX_STREAM_CHARACTERS = 2 * 1024 * 1024;
const MAX_COMMENTARY_ITEMS = 32;
const MAX_COMMENTARY_CHARACTERS = 64 * 1024;
const MAX_TRACKED_COMMENTARY_IDS = 256;
const STREAM_TIMEOUT_MS = 180000;
const TOOL_NAMESPACE = "codriver";
const WEB_SEARCH_EVENT_STATUS = {
  "response.web_search_call.in_progress": "in_progress",
  "response.web_search_call.searching": "searching",
  "response.web_search_call.completed": "completed"
};
const WEB_SEARCH_TERMINAL_STATUSES = new Set(["completed", "failed", "incomplete"]);
const WEB_SEARCH_ACTIONS = new Set(["search", "open_page", "find_in_page"]);
const MAX_TRACKED_WEB_SEARCHES = 256;
const MAX_TRACKED_FUNCTION_ITEMS = 64;
const MAX_STREAM_OUTPUT_ITEMS = 64;
const MAX_DIAGNOSTIC_ARGUMENT_CHARACTERS = 4096;
const RESPONSE_ITEM_ID = /^[a-zA-Z0-9_-]{1,200}$/;
const INLINE_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const continuations = new WeakMap();
const responseFailures = new WeakMap();
const DIAGNOSTIC_EVENT_TYPES = new Set([
  "error", "response.failed", "response.incomplete", "response.completed",
  "response.output_item.added", "response.output_item.done",
  "response.output_text.delta", "response.output_text.done", "response.refusal.delta", "response.refusal.done",
  "response.function_call_arguments.done", ...Object.keys(WEB_SEARCH_EVENT_STATUS)
]);
const DIAGNOSTIC_PROVIDER_CODES = new Set([
  "subscription_sharing_usage_limit_exceeded", "subscription_sharing_usage_unavailable",
  "subscription_sharing_user_not_eligible", "subscription_sharing_unsupported_capability", "model_not_found"
]);

class ChatGptResponsesProvider {
  constructor(connection, selection, openStream = openDesktopStreamingResponse) {
    this.connection = connection;
    this.selection = selection;
    this.openStream = openStream;
    const view = connection?.getView?.();
    this.internetAccessRevision = view?.accountId === selection.accountId ? view.internetAccessRevision ?? "" : "";
    this.internetAccess = view?.accountId === selection.accountId && view.internetAccess === true;
    this.id = CHATGPT_PLAN_PROVIDER_ID;
    this.type = CHATGPT_PLAN_PROVIDER_ID;
    this.name = CHATGPT_PLAN_PROVIDER_NAME;
    this.supportsStreaming = true;
    this.allowResponseRetries = false;
  }

  getContinuationBinding() {
    return JSON.stringify([this.selection.accountId, this.selection.model, this.internetAccessRevision]);
  }

  getReasoningEffortOptions(model) {
    return model === this.selection.model ? getOpenAiReasoningEffortOptions(model) : [];
  }

  validateImageAttachment(url) {
    if (typeof url !== "string" || !INLINE_IMAGE_DATA_URL.test(url)) throw new ChatGptConnectionError("image-format");
  }

  async sendMessage(request) {
    assertActive(request.signal);
    if (request.model !== this.selection.model) throw new ChatGptConnectionError("model");
    const routing = request.purpose === "skill-routing";
    const followUp = request.purpose === "mcp-follow-up";
    if (request.purpose && !routing && !followUp) throw new ChatGptConnectionError("text-only");
    if (routing && (request.nativeTools?.length || request.providerContext || request.toolResults?.length)) {
      throw new ChatGptConnectionError("text-only");
    }
    if (request.reasoningEffort && !this.getReasoningEffortOptions(request.model).includes(request.reasoningEffort)) {
      throw new ChatGptConnectionError("effort");
    }
    const webSearch = this.internetAccess && request.allowInternetAccess === true && (!request.purpose || followUp);
    const definitions = collectTools(request.nativeTools ?? []);
    const fingerprint = JSON.stringify([webSearch, [...definitions.values()].map(({ declaration, target }) => [declaration, target])]);
    const previous = request.providerContext && continuations.get(request.providerContext);
    const identity = this.getContinuationBinding();
    if (followUp || request.providerContext || request.toolResults?.length) {
      if (!previous || previous.signal?.aborted || previous.isCurrent?.() === false || previous.identity !== identity ||
        previous.connection !== this.connection || previous.fingerprint !== fingerprint ||
        !followUp) throw new ChatGptConnectionError("tool-context");
    }

    let instructions = [];
    let input = [];
    let imageCharacters = 0;
    if (previous) {
      instructions = previous.instructions;
      input = [...previous.input, ...previous.output, ...createFunctionResults(previous.calls, request.toolResults, Boolean(previous.mixedSearch))];
      imageCharacters = previous.imageCharacters;
    } else {
      for (const message of request.messages) {
        const { role, content } = message;
        if (typeof content === "string" && (role === "system" || role === "developer")) instructions.push(content);
        else if (typeof content === "string" && (role === "user" || role === "assistant")) input.push({ role, content });
        else if (role === "user" && !routing && Array.isArray(content) && content.length) {
          const parts = content.map((part) => {
            if (part?.type === "text" && typeof part.text === "string") return { type: "input_text", text: part.text };
            if (part?.type !== "image_url") throw new ChatGptConnectionError("text-only");
            const url = part.image_url?.url;
            this.validateImageAttachment(url);
            imageCharacters += url.length;
            return { type: "input_image", image_url: url, detail: "auto" };
          });
          input.push({ role, content: parts });
        } else throw new ChatGptConnectionError("text-only");
      }
    }
    if (!instructions.length || !input.some((message) => message.role === "user")) throw new ChatGptConnectionError("text-only");
    const tools = [];
    if (definitions.size) tools.push({ type: "namespace", name: TOOL_NAMESPACE,
      description: "Request-bound CoDriver tools for Obsidian and attached MCP servers.",
      tools: [...definitions.values()].map(({ declaration }) => declaration) });
    if (webSearch) tools.push({ type: "web_search", external_web_access: true });
    const toolOptions = { ...(tools.length ? { tools } : {}), ...(definitions.size ? { include: ["reasoning.encrypted_content"] } : {}) };
    const body = JSON.stringify({ model: request.model, instructions: instructions.join("\n\n"), input, stream: true, store: false, ...toolOptions,
      ...(request.reasoningEffort ? { reasoning: { effort: request.reasoningEffort } } : {}) });
    if (previous && body.length - imageCharacters > MAX_STREAM_CHARACTERS) throw new ChatGptConnectionError("tool-context");
    // Claim the continuation synchronously before the first asynchronous dispatch.
    if (previous) continuations.delete(request.providerContext);
    const response = await this.connection.runInference(this.selection,
      { ...request, internetAccessRevision: this.internetAccessRevision }, (accessToken, signal) =>
        this.stream(body, accessToken, signal, request.onProgress, definitions, imageCharacters > 0, webSearch, previous?.mixedSearch));
    assertActive(request.signal);
    if (response.isCurrent?.() === false) throw new ChatGptConnectionError("tool-context");
    const { toolOutput, mixedSearch, ...result } = response;
    if (!result.toolCalls?.length) return result;
    const calls = result.toolCalls.map(({ providerCallId, serverId, toolName }) => ({ providerCallId, serverId, toolName }));
    const seen = new Set(previous?.seen ?? []);
    for (const { providerCallId } of calls) {
      if (seen.has(providerCallId)) throw new ChatGptConnectionError("tool-output");
      seen.add(providerCallId);
    }
    const providerContext = Object.freeze({});
    const providerContextCharacters = body.length - imageCharacters + JSON.stringify(toolOutput).length;
    if (providerContextCharacters > MAX_STREAM_CHARACTERS) throw new ChatGptConnectionError("tool-context");
    continuations.set(providerContext, { identity, connection: this.connection, fingerprint,
      instructions, input, output: toolOutput, calls, seen, imageCharacters, mixedSearch,
      signal: request.signal, isCurrent: result.isCurrent });
    return { ...result, providerContext, providerContextCharacters };
  }

  async stream(body, accessToken, signal, onProgress, definitions, hasImages, webSearch, priorMixedSearch) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    const deadline = setTimeout(abort, STREAM_TIMEOUT_MS);
    let stage = "transport-open";
    let httpStatus = null;
    let lastEventType = null;
    let providerCode = null;
    let content = "";
    let completed = null;
    let terminalOutput;
    let searchSeen = false;
    let functionSeen = false;
    let textPartDoneSeen = false;
    let finishedAssistantTextSeen = false;
    const commentaryIds = new Set();
    const streamedCommentary = new Map();
    let commentaryCharacters = 0;
    const functionDiagnostics = createFunctionStreamDiagnostics(definitions);
    // Hosted web search can leave the terminal output empty while the stream still carries complete items.
    const streamOutput = webSearch && definitions.size ? new ChatGptStreamOutput() : null;
    try {
      assertActive(signal);
      const response = await this.openStream(new URL(`${RESOURCE}/responses`), {
        method: "POST", body, signal: controller.signal,
        headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", Accept: "text/event-stream" }
      });
      assertActive(signal);
      httpStatus = Number.isInteger(response.status) && response.status >= 100 && response.status <= 599 ? response.status : null;
      stage = "http-status";
      const failure = { 401: "account", 403: webSearch ? "internet-policy" : "ineligible", 404: "model", 429: "limit" }[response.status];
      if (response.status !== 200) {
        const rejected = response.status === 400 || response.status === 422;
        throw new ChatGptConnectionError(failure || (rejected && webSearch ? "internet-rejected" :
          rejected && hasImages ? "image-request" : rejected && definitions.size ? "tool-rejected" : "generation"));
      }
      stage = "response-stream";
      const streamedSearches = new Map();
      let streamedAnswer = null;
      const reportWebActivity = createWebActivityReporter(onProgress);
      await consumeServerSentEvents(response, ({ data }) => {
        assertActive(controller.signal);
        lastEventType = "invalid-json";
        const event = JSON.parse(data);
        lastEventType = DIAGNOSTIC_EVENT_TYPES.has(event?.type) ? event.type : "other";
        if (!event || typeof event.type !== "string") throw new ChatGptConnectionError("generation");
        if (event.type === "error" || event.type === "response.failed") {
          stage = "provider-event";
          const code = event.response?.error?.code ?? event.code ?? event.error?.code;
          providerCode = DIAGNOSTIC_PROVIDER_CODES.has(code) ? code : code == null ? null : "other";
          throw new ChatGptConnectionError(code === "subscription_sharing_usage_limit_exceeded" ? "limit" :
            code === "subscription_sharing_usage_unavailable" ? "usage-unavailable" :
            code === "subscription_sharing_user_not_eligible" ? (webSearch ? "internet-policy" : "ineligible") :
            code === "subscription_sharing_unsupported_capability" && webSearch ? "internet-rejected" :
            code === "model_not_found" ? "model" : "generation");
        }
        if (event.type === "response.incomplete") {
          stage = "provider-event";
          throw new ChatGptConnectionError("incomplete");
        }
        streamOutput?.observe(event, data.length);
        if (event.type === "response.output_item.added" || event.type === "response.output_item.done") {
          assertOutput([event.item], definitions, webSearch);
          if (event.item.type === "web_search_call") {
            searchSeen = true;
            const { id, status, action } = event.item;
            recordWebSearch(streamedSearches, id, event.type === "response.output_item.done" ? status : undefined, action?.type);
            reportWebActivity(id, event.output_index, status, action?.type);
          }
          if (event.item.type === "function_call") {
            functionSeen = true;
            functionDiagnostics.observeItem(event.item, event.type === "response.output_item.done");
          }
          if (event.item.type === "message" && event.item.role === "assistant" && event.item.phase === "commentary") {
            if (!isResponseItemId(event.item.id) ||
              (!commentaryIds.has(event.item.id) && commentaryIds.size >= MAX_TRACKED_COMMENTARY_IDS)) {
              throw new ChatGptConnectionError("generation");
            }
            commentaryIds.add(event.item.id);
            if (event.type === "response.output_item.done" &&
              (streamedCommentary.has(event.item.id) || streamedCommentary.size < MAX_COMMENTARY_ITEMS)) {
              const text = readAssistantCommentary(event.item);
              if (text) streamedCommentary.set(event.item.id, { index: event.output_index, text });
            }
          }
          if (event.type === "response.output_item.done" && !finishedAssistantTextSeen) {
            finishedAssistantTextSeen = hasDiagnosticAssistantText(event.item, commentaryIds);
          }
          if (webSearch && event.type === "response.output_item.done" && isCompletedAssistantMessage(event.item) &&
            typeof event.item.id === "string" && event.item.id && !commentaryIds.has(event.item.id)) {
            const index = Number.isSafeInteger(event.output_index) ? event.output_index : -1;
            const answer = extractWebAnswer([event.item]);
            if (answer.content.trim() && (!streamedAnswer || index >= streamedAnswer.index)) {
              streamedAnswer = { ...answer, id: event.item.id, index };
            }
          }
        }
        if (event.type.startsWith("response.web_search_call.")) {
          if (!webSearch) throw new ChatGptConnectionError("tool-output");
          searchSeen = true;
          const status = WEB_SEARCH_EVENT_STATUS[event.type];
          if (status === "completed") recordWebSearch(streamedSearches, event.item_id, status);
          reportWebActivity(event.item_id, event.output_index, status);
        }
        if (event.type === "response.function_call_arguments.done") functionDiagnostics.observeArguments(event);
        if (event.type === "response.output_text.done" || event.type === "response.refusal.done") textPartDoneSeen = true;
        if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") {
          if (commentaryIds.has(event.item_id)) {
            const remaining = MAX_COMMENTARY_CHARACTERS - commentaryCharacters;
            if (remaining > 0 && event.type === "response.output_text.delta" && typeof event.delta === "string") {
              const delta = event.delta.slice(0, remaining);
              commentaryCharacters += delta.length;
              if (delta) onProgress?.({ type: "commentary-delta", itemId: event.item_id, delta });
            }
            return;
          }
          if (typeof event.delta !== "string" || content.length + event.delta.length > MAX_STREAM_CHARACTERS) {
            throw new ChatGptConnectionError("generation");
          }
          content += event.delta;
          onProgress?.({ type: "text-delta", delta: event.delta });
        }
        if (event.type === "response.completed") {
          stage = "terminal-validation";
          terminalOutput = event.response?.output;
          if (event.response?.status !== "completed") throw new ChatGptConnectionError("incomplete");
          assertOutput(event.response.output, definitions, webSearch);
          completed = event.response;
          return false;
        }
      }, { maxEventCharacters: MAX_STREAM_CHARACTERS });
      assertActive(signal);
      assertActive(controller.signal);
      if (!completed) {
        stage = "missing-completion";
        throw new ChatGptConnectionError("incomplete");
      }
      let output = completed.output;
      const hostedObserved = searchSeen || output.some((item) => item.type === "web_search_call");
      const terminalHasFunction = completed.output.some((item) => item.type === "function_call");
      const hasFunction = terminalHasFunction || functionSeen || streamOutput?.argumentCompletionSeen;
      const mixed = hostedObserved && hasFunction;
      const strictOutput = mixed || Boolean(priorMixedSearch);
      if (streamOutput && (hasFunction || strictOutput)) {
        stage = "stream-output-validation";
        output = streamOutput.resolve(completed, strictOutput);
      }
      const toolCalls = parseFunctionCalls(output, definitions);
      const commentary = collectAssistantCommentary(output, !strictOutput && streamedCommentary);
      const searches = output.filter((item) => item.type === "web_search_call");
      const searchSummary = hostedObserved ? summarizeWebSearch(searches, streamedSearches) : null;
      if ((mixed && (!searches.length || !toolCalls.length)) || (strictOutput && toolCalls.length && output.some(hasRefusal))) {
        throw new ChatGptConnectionError("tool-output");
      }
      const mixedSearch = strictOutput ? {
        searched: true,
        pagesOpened: (priorMixedSearch?.pagesOpened ?? 0) + searches.filter(({ action }) => action?.type === "open_page").length
      } : undefined;
      let webActivity;
      if (strictOutput) {
        // Only completed output owns text and citation ranges on a mixed chain.
        const answer = extractWebAnswer(output, commentaryIds);
        content = answer.content;
        if (!toolCalls.length) {
          if (!content.trim()) {
            stage = "empty-completion";
            throw new ChatGptConnectionError("internet-answer-missing");
          }
          webActivity = normalizeWebSearch({ ...mixedSearch, citations: answer.citations }, content);
        }
      } else if (hostedObserved) {
        let answer = extractWebAnswer(completed.output, commentaryIds);
        if (!answer.content.trim() && streamedAnswer && !commentaryIds.has(streamedAnswer.id) &&
          !completed.output.some((item) => item.type === "message" && item.id === streamedAnswer.id &&
            (item.phase === "commentary" || (item.role && item.role !== "assistant") ||
              (item.status && item.status !== "completed")))) answer = streamedAnswer;
        if (!answer.content.trim()) {
          stage = "empty-completion";
          throw new ChatGptConnectionError("internet-answer-missing");
        }
        content = answer.content;
        webActivity = normalizeWebSearch({ ...searchSummary, citations: answer.citations }, content);
      } else if (commentary.length) {
        // When phase metadata arrives late, completed items own the answer if available.
        const answer = extractWebAnswer(output, commentaryIds);
        if (answer.content || toolCalls.length) content = answer.content;
      }
      if (!content.trim() && !toolCalls.length) {
        stage = "empty-completion";
        throw new ChatGptConnectionError("generation");
      }
      const usage = completed.usage;
      const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
      return { content, ...(commentary.length ? { commentary } : {}), ...(webActivity ? { webSearch: webActivity } : {}),
        ...(searchSummary?.searched ? { hostedSearchPerformed: true } : {}),
        ...(toolCalls.length && mixedSearch ? { mixedSearch, ...(mixed ? { webSearchActivity: "searched-web" } : {}) } : {}),
        ...(toolCalls.length ? { toolCalls, toolOutput: prepareOutputForReplay(output) } : {}),
        metadata: { finishReason: "completed", usage: {
        inputTokens: tokenCount(usage?.input_tokens), outputTokens: tokenCount(usage?.output_tokens), totalTokens: tokenCount(usage?.total_tokens),
        reasoningTokens: tokenCount(usage?.output_tokens_details?.reasoning_tokens), cachedTokens: tokenCount(usage?.input_tokens_details?.cached_tokens)
      } } };
    } catch (error) {
      assertActive(signal);
      const failure = controller.signal.aborted ? new ChatGptConnectionError("stream-timeout") :
        error instanceof ChatGptConnectionError ? error : new ChatGptConnectionError("generation");
      if (failure.code !== "cancelled") {
        const inspectedItems = Array.isArray(terminalOutput) ? terminalOutput.slice(0, 64) : [];
        responseFailures.set(failure, {
          stage, httpStatus, category: failure.code, lastEventType, providerCode,
          webSearchEnabled: webSearch,
          webSearchObserved: searchSeen || inspectedItems.some((item) => item?.type === "web_search_call"),
          nativeToolCount: definitions.size,
          completionSeen: lastEventType === "response.completed",
          terminalItemCount: Array.isArray(terminalOutput) ? terminalOutput.length : null,
          terminalItemsInspected: inspectedItems.length,
          terminalAssistantTextPresent: inspectedItems.some((item) => hasDiagnosticAssistantText(item, commentaryIds)),
          terminalToolCallsPresent: inspectedItems.some((item) => item?.type === "function_call"),
          textDeltasPresent: Boolean(content.trim()),
          textPartDoneSeen,
          finishedAssistantTextSeen,
          streamedFunctionSeen: functionSeen,
          functionCallStream: functionDiagnostics.summarize()
        });
      }
      throw failure;
    } finally {
      clearTimeout(deadline);
      signal.removeEventListener("abort", abort);
      controller.abort();
    }
  }
}

function getChatGptResponseFailure(error) {
  return responseFailures.get(error);
}

class ChatGptStreamOutput {
  constructor() {
    this.responseId = null;
    this.eventResponseId = null;
    this.entries = new Map();
    this.characters = 0;
    this.invalid = false;
    this.mixedInvalid = false;
    this.argumentCompletionSeen = false;
  }

  observe(event, characters) {
    if (this.invalid) return;
    if (event.type === "response.created") {
      if (this.responseId || this.entries.size || !isResponseItemId(event.response?.id)) this.invalid = true;
      else this.responseId = event.response.id;
      return;
    }
    if (typeof event.response_id === "string" && this.responseId && event.response_id !== this.responseId) {
      this.invalid = true;
      return;
    }
    if (Object.hasOwn(event, "response_id")) {
      if (!isResponseItemId(event.response_id) || (this.eventResponseId && this.eventResponseId !== event.response_id)) {
        this.mixedInvalid = true;
      }
      this.eventResponseId = event.response_id;
    }
    let field;
    if (event.type === "response.output_item.added") field = "added";
    else if (event.type === "response.output_item.done") field = "done";
    else if (event.type === "response.function_call_arguments.done") {
      this.argumentCompletionSeen = true;
      field = "argumentsDone";
    } else if (event.type.startsWith("response.web_search_call.")) {
      field = "webProgress";
    } else return;

    const index = event.output_index;
    const id = field === "argumentsDone" || field === "webProgress" ? event.item_id : event.item?.id;
    const entry = this.entries.get(index) ?? {};
    this.characters += characters;
    if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_STREAM_OUTPUT_ITEMS ||
      !isResponseItemId(id) || (field !== "webProgress" && entry[field]) || this.characters > MAX_STREAM_CHARACTERS) {
      this.invalid = true;
      this.entries.clear();
      return;
    }
    if (field === "added") {
      const { type, name, namespace, call_id, status, role, phase } = event.item;
      if (entry.done || entry.argumentsDone) this.mixedInvalid = true;
      entry.added = { id, type, name, namespace, call_id, status, role, phase };
    } else if (field === "done") {
      entry.done = event.item;
      entry.finishedInOrder = Boolean(entry.added && (event.item.type !== "function_call" || entry.argumentsDone?.afterAdded));
    } else if (field === "webProgress") {
      const status = WEB_SEARCH_EVENT_STATUS[event.type];
      if (!status || (entry.webProgress && (entry.webProgress.id !== id || entry.webProgress.completed))) {
        this.mixedInvalid = true;
      }
      entry.webProgress = { id, completed: status === "completed" };
    } else {
      if (entry.done) this.mixedInvalid = true;
      entry.argumentsDone = { id, value: event.arguments, afterAdded: Boolean(entry.added) };
    }
    this.entries.set(index, entry);
  }

  resolve(response, strict = false) {
    if (this.invalid || (this.responseId && response.id !== this.responseId)) {
      throw new ChatGptConnectionError("tool-output");
    }
    if (strict && (this.mixedInvalid || !isResponseItemId(response.id) ||
      (this.eventResponseId && response.id !== this.eventResponseId) || response.output.length > MAX_STREAM_OUTPUT_ITEMS)) {
      throw new ChatGptConnectionError("tool-output");
    }
    if (response.output.length) {
      for (const [index, entry] of this.entries) {
        const final = response.output[index];
        if (!this.matchesEntry(entry, final, strict)) throw new ChatGptConnectionError("tool-output");
      }
      if (strict) assertCompleteMixedOutput(response.output);
      return response.output;
    }

    if (!this.responseId) throw new ChatGptConnectionError("tool-output");
    const items = [];
    const ids = new Set();
    for (let index = 0; index < this.entries.size; index += 1) {
      const entry = this.entries.get(index);
      const item = entry?.done;
      if (!item || !entry.finishedInOrder || ids.has(item.id) ||
        (item.type === "function_call" && item.status !== "completed") ||
        (item.status != null && item.status !== "completed") || !this.matchesEntry(entry, item, strict)) {
        throw new ChatGptConnectionError("tool-output");
      }
      ids.add(item.id);
      items.push(item);
    }
    if (strict) assertCompleteMixedOutput(items);
    return items;
  }

  matchesEntry({ added, done, argumentsDone, webProgress }, item, strict) {
    if (!item || (added && !matchesOutputIdentity(added, item)) || (done && !matchesOutputIdentity(done, item))) {
      return false;
    }
    if (done?.type === "function_call" &&
      (done.status !== "completed" || done.name !== item.name || done.namespace !== item.namespace ||
        done.call_id !== item.call_id || done.arguments !== item.arguments)) return false;
    if (strict) {
      if (webProgress && (item.type !== "web_search_call" || webProgress.id !== item.id)) return false;
      if (added && ((added.status != null && !["in_progress", "searching", "completed"].includes(added.status)) ||
        (added.role != null && added.role !== item.role) || (added.phase != null && added.phase !== item.phase))) return false;
      if (done && done !== item && !matchesCompletedItem(done, item)) return false;
    }
    return !argumentsDone || (item.type === "function_call" &&
      argumentsDone.id === item.id && argumentsDone.value === item.arguments);
  }
}

function isResponseItemId(value) {
  return typeof value === "string" && RESPONSE_ITEM_ID.test(value);
}

function matchesOutputIdentity(previous, item) {
  return previous.id === item.id && previous.type === item.type &&
    (item.type !== "function_call" ||
      ["name", "namespace", "call_id"].every((field) => previous[field] == null || previous[field] === item[field]));
}

function assertCompleteMixedOutput(items) {
  const ids = new Set();
  for (const item of items) {
    if (!isResponseItemId(item.id) || ids.has(item.id) ||
      (item.type === "reasoning" ? item.status != null && item.status !== "completed" : item.status !== "completed")) {
      throw new ChatGptConnectionError("tool-output");
    }
    ids.add(item.id);
    if (item.type === "web_search_call") prepareHostedSearch(item);
    if (item.type === "message") {
      if (item.phase != null && item.phase !== "commentary" && item.phase !== "final_answer") {
        throw new ChatGptConnectionError("tool-output");
      }
      prepareAssistantMessage(item);
    }
  }
}

function matchesCompletedItem(left, right) {
  if (left.status !== right.status) return false;
  switch (left.type) {
    case "reasoning": return left.encrypted_content === right.encrypted_content;
    case "web_search_call": return left.encrypted_content === right.encrypted_content && jsonValuesEqual(left.action, right.action);
    case "message": return left.role === right.role && left.phase === right.phase && jsonValuesEqual(left.content, right.content);
    default: return true;
  }
}

function jsonValuesEqual(left, right) {
  const pairs = [[left, right]];
  while (pairs.length) {
    const [first, second] = pairs.pop();
    if (first === second) continue;
    if (!first || !second || typeof first !== "object" || typeof second !== "object" ||
      Array.isArray(first) !== Array.isArray(second)) return false;
    const keys = Object.keys(first);
    if (keys.length !== Object.keys(second).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(second, key)) return false;
      pairs.push([first[key], second[key]]);
    }
  }
  return true;
}

function createFunctionStreamDiagnostics(definitions) {
  const items = new Map();
  let trackingIncomplete = false;
  let argumentsDoneSeen = false;
  let itemDoneSeen = false;
  let completedItemSeen = false;
  let directApiToolSeen = false;

  function getItem(id) {
    if (typeof id !== "string" || !id || id.length > 200 ||
      (!items.has(id) && items.size >= MAX_TRACKED_FUNCTION_ITEMS)) {
      trackingIncomplete = true;
      return null;
    }
    if (!items.has(id)) items.set(id, {});
    return items.get(id);
  }

  return {
    observeItem(item, done) {
      const target = definitions.get(item.name)?.target;
      const directApi = item.namespace === TOOL_NAMESPACE && target?.serverId === CODRIVER_VAULT_SERVER_ID &&
        target.toolName === CODRIVER_API_CALL_TOOL_NAME;
      const completed = done && item.status === "completed";
      itemDoneSeen ||= done;
      completedItemSeen ||= completed;
      directApiToolSeen ||= directApi;
      const entry = getItem(item.id);
      if (!entry) return;
      entry.directApi = directApi;
      if (done) {
        entry.completed = completed;
        entry.completedArgsMatch = directApi && completed ? matchesPluginDiscoveryArguments(item.arguments) : null;
      }
    },
    observeArguments(event) {
      argumentsDoneSeen = true;
      const entry = getItem(event.item_id);
      if (!entry) return;
      entry.argumentsDone = true;
      entry.doneArgsMatch = matchesPluginDiscoveryArguments(event.arguments);
    },
    summarize() {
      const entries = [...items.values()];
      const directApiEntries = entries.filter((entry) => entry.directApi);
      const argumentChecks = directApiEntries.flatMap((entry) => [entry.doneArgsMatch, entry.completedArgsMatch]);
      return {
        argumentsDoneSeen,
        itemDoneSeen,
        completedItemSeen,
        matchingCompletionEventsSeen: entries.some((entry) => entry.argumentsDone && entry.completed),
        directApiToolSeen,
        pluginDiscoveryArgumentsMatched: argumentChecks.includes(true) ? true : argumentChecks.includes(false) ? false : null,
        completedPluginDiscoveryItemSeen: directApiEntries.some((entry) => entry.completed && entry.completedArgsMatch === true),
        matchingPluginDiscoveryCompletionEventsSeen: directApiEntries.some((entry) =>
          entry.completed && entry.doneArgsMatch === true && entry.completedArgsMatch === true),
        trackingIncomplete
      };
    }
  };
}

function matchesPluginDiscoveryArguments(value) {
  if (typeof value !== "string" || value.length > MAX_DIAGNOSTIC_ARGUMENT_CHARACTERS) return null;
  try {
    const args = JSON.parse(value);
    return args?.target === "plugin" && Object.keys(args).every((key) =>
      key === "target" || (key === "args" && Array.isArray(args.args) && args.args.length === 0));
  } catch {
    return false;
  }
}

function hasDiagnosticAssistantText(item, commentaryIds) {
  if (!item || !isCompletedAssistantMessage(item) || commentaryIds.has(item.id)) return false;
  return item.content.slice(0, 64).some((part) => {
    const text = part?.type === "output_text" ? part.text : part?.type === "refusal" ? part.refusal : null;
    return typeof text === "string" && Boolean(text.trim());
  });
}

function collectTools(tools) {
  if (!Array.isArray(tools)) throw new ChatGptConnectionError("tool-schema");
  const definitions = new Map();
  for (const tool of tools) {
    const { name, description, parameters, target } = tool ?? {};
    if (typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(name) || definitions.has(name) ||
      typeof description !== "string" || parameters?.type !== "object" || !validateExternalMcpToolArguments({}, parameters).ok ||
      typeof target?.serverId !== "string" || !target.serverId || typeof target.toolName !== "string" || !target.toolName) {
      throw new ChatGptConnectionError("tool-schema");
    }
    definitions.set(name, { target, declaration: { type: "function", name, description, parameters, strict: false } });
  }
  return definitions;
}

function assertOutput(items, definitions, webSearch) {
  if (!Array.isArray(items) || items.some((item) => item?.type !== "message" && item?.type !== "reasoning" &&
    !(definitions.size && item?.type === "function_call") && !(webSearch && item?.type === "web_search_call"))) {
    throw new ChatGptConnectionError(definitions.size ? "tool-output" : "text-only");
  }
}

function createWebActivityReporter(onProgress) {
  let current = { id: "", index: -1, status: "", action: "", activity: "" };
  return (id, outputIndex, status, action) => {
    if (!onProgress || typeof id !== "string" || !id ||
      (!WEB_SEARCH_TERMINAL_STATUSES.has(status) && status !== "in_progress" && status !== "searching")) return;
    const index = Number.isSafeInteger(outputIndex) && outputIndex >= 0 ? outputIndex : current.index;
    const sameItem = id === current.id;
    const terminal = WEB_SEARCH_TERMINAL_STATUSES.has(status);
    if (index < current.index || (sameItem && !terminal && WEB_SEARCH_TERMINAL_STATUSES.has(current.status))) return;
    const kind = WEB_SEARCH_ACTIONS.has(action) ? action : (sameItem ? current.action : "");
    const activity = status === "failed" || status === "incomplete" ? "web-research" : getWebActivity(kind, terminal);
    const changed = activity !== current.activity;
    current = { id, index, status, action: kind, activity };
    if (changed) onProgress({ type: "web-search-activity", activity });
  };
}

function getWebActivity(action, completed) {
  if (action === "open_page") return completed ? "opened-page" : "opening-page";
  if (action === "find_in_page") return completed ? "searched-page" : "searching-page";
  return completed ? "searched-web" : "searching-web";
}

function recordWebSearch(searches, id, status, action) {
  if (typeof id !== "string" || !id || id.length > 200) return;
  const previous = searches.get(id);
  if (!previous && searches.size >= MAX_TRACKED_WEB_SEARCHES) return;
  searches.set(id, {
    completed: status === "completed" || previous?.completed === true,
    failed: status === "failed" || status === "incomplete" || previous?.failed === true,
    pageOpened: action == null ? previous?.pageOpened === true : action === "open_page"
  });
}

function summarizeWebSearch(items, streamedSearches) {
  const confirmed = new Map();
  for (const [id, { completed, failed, pageOpened }] of streamedSearches) {
    if (completed && !failed) confirmed.set(id, pageOpened);
  }
  for (const { id, status, action } of items) {
    if (typeof id !== "string" || !id) continue;
    if (status === "completed" || (status == null && confirmed.has(id))) {
      confirmed.set(id, action == null ? streamedSearches.get(id)?.pageOpened === true : action.type === "open_page");
    } else confirmed.delete(id);
  }
  return { searched: confirmed.size > 0, pagesOpened: [...confirmed.values()].filter(Boolean).length };
}

function isCompletedAssistantMessage(item) {
  return item.type === "message" && item.role === "assistant" && item.phase !== "commentary" &&
    (item.status == null || item.status === "completed") && Array.isArray(item.content);
}

function readAssistantCommentary(item) {
  if (item?.type !== "message" || item.role !== "assistant" || item.phase !== "commentary" ||
    (item.status != null && item.status !== "completed") || !Array.isArray(item.content)) return "";
  let text = "";
  for (const part of item.content) {
    if (part?.type !== "output_text" || typeof part.text !== "string") continue;
    text += part.text.slice(0, MAX_COMMENTARY_CHARACTERS - text.length);
    if (text.length === MAX_COMMENTARY_CHARACTERS) break;
  }
  return text.trim();
}

function collectAssistantCommentary(output, streamedCommentary) {
  const completed = new Map();
  for (const item of output) {
    const text = readAssistantCommentary(item);
    if (text && completed.size < MAX_COMMENTARY_ITEMS) completed.set(item.id, text);
  }
  const texts = completed.size || !streamedCommentary ? [...completed.values()]
    : [...streamedCommentary.values()].sort((left, right) => (left.index ?? 0) - (right.index ?? 0)).map(({ text }) => text);
  const commentary = [];
  let remaining = MAX_COMMENTARY_CHARACTERS;
  for (const text of texts) {
    commentary.push(text.slice(0, remaining));
    remaining -= text.length;
    if (remaining <= 0) break;
  }
  return commentary;
}

function hasRefusal(item) {
  return item.type === "message" && item.content.some((part) => part.type === "refusal");
}

function extractWebAnswer(output, commentaryIds) {
  let content = "";
  const citations = [];
  for (const item of output) {
    if (!isCompletedAssistantMessage(item) || commentaryIds?.has(item.id)) continue;
    for (const part of item.content) {
      const text = part?.type === "output_text" ? part.text : part?.type === "refusal" ? part.refusal : null;
      if (typeof text !== "string") continue;
      if (content.length + text.length > MAX_STREAM_CHARACTERS) {
        throw new ChatGptConnectionError("internet-answer-limit");
      }
      if (part.type === "output_text") {
        citations.push(...extractPartCitations(text, part.annotations, content.length, MAX_CITATIONS - citations.length));
      }
      content += text;
    }
  }
  return { content, citations };
}

function extractPartCitations(text, annotations, partOffset, limit) {
  if (!limit || !Array.isArray(annotations)) return [];
  const candidates = annotations.slice(0, limit).filter((entry) =>
    entry?.type === "url_citation" && Number.isSafeInteger(entry.start_index) && Number.isSafeInteger(entry.end_index) &&
    entry.start_index >= 0 && entry.end_index > entry.start_index && entry.end_index <= text.length);
  if (!candidates.length) return [];
  const boundaries = new Set(candidates.flatMap(({ start_index, end_index }) => [start_index, end_index]));
  const offsets = new Map();
  // Convert character indices in each output part to offsets in the joined JavaScript string.
  let point = 0;
  let unit = partOffset;
  for (const character of text) {
    if (boundaries.has(point)) offsets.set(point, unit);
    if (offsets.size === boundaries.size) break;
    point += 1;
    unit += character.length;
  }
  if (boundaries.has(point)) offsets.set(point, unit);
  return candidates.filter(({ end_index }) => offsets.has(end_index)).map(({ start_index, end_index, url, title }) =>
    ({ start: offsets.get(start_index), end: offsets.get(end_index), url, title }));
}

function parseFunctionCalls(items, definitions) {
  const ids = new Set();
  return items.filter((item) => item.type === "function_call").map((item) => {
    const definition = definitions.get(item.name);
    if (item.namespace !== TOOL_NAMESPACE || !definition || !isResponseItemId(item.call_id) ||
      ids.has(item.call_id) || typeof item.arguments !== "string" ||
      (item.status && item.status !== "completed")) throw new ChatGptConnectionError("tool-output");
    let args;
    try { args = JSON.parse(item.arguments); } catch { throw new ChatGptConnectionError("tool-output"); }
    if (!validateExternalMcpToolArguments(args, definition.declaration.parameters).ok) throw new ChatGptConnectionError("tool-output");
    ids.add(item.call_id);
    const { serverId, toolName } = definition.target;
    return { serverId, toolName, arguments: args, exactToolName: true, providerCallId: item.call_id };
  });
}

function prepareOutputForReplay(items) {
  return items.map((item) => {
    if (item.type === "reasoning") {
      if (typeof item.encrypted_content !== "string" || !item.encrypted_content) throw new ChatGptConnectionError("tool-context");
      return { type: "reasoning", id: item.id, summary: [], encrypted_content: item.encrypted_content };
    }
    if (item.type === "function_call") {
      const { type, id, call_id, namespace, name, arguments: args, status } = item;
      return { type, id, call_id, namespace, name, arguments: args, status };
    }
    if (item.type === "web_search_call") return prepareHostedSearch(item);
    return prepareAssistantMessage(item);
  });
}

function prepareHostedSearch({ type, id, status, action, encrypted_content }) {
  if ((action != null && !isSupportedHostedAction(action)) ||
    (encrypted_content != null && (typeof encrypted_content !== "string" || !encrypted_content))) {
    throw new ChatGptConnectionError("tool-output");
  }
  return { type, id, status, action, encrypted_content };
}

function isSupportedHostedAction(action) {
  if (!action || typeof action !== "object" || !WEB_SEARCH_ACTIONS.has(action.type)) return false;
  return Object.entries(action).every(([key, value]) => {
    if (key === "type") return true;
    if (key === "sources") return value == null || (Array.isArray(value) && value.every(isHostedActionSource));
    if (action.type === "search" && key === "queries") {
      return value == null || (Array.isArray(value) && value.every((query) => typeof query === "string"));
    }
    const textField = action.type === "search" ? key === "query" : key === "url" ||
      (action.type === "find_in_page" && key === "pattern");
    return textField && (value == null || typeof value === "string");
  });
}

function isHostedActionSource(source) {
  return source && typeof source.url === "string" && (source.type == null || source.type === "url") &&
    Object.keys(source).every((key) => key === "url" || key === "type");
}

function prepareAssistantMessage(item) {
  if (item.role !== "assistant" || !Array.isArray(item.content)) throw new ChatGptConnectionError("tool-output");
  const content = item.content.map((part) => {
    if (part?.type === "output_text" && typeof part.text === "string") return { type: part.type, text: part.text, annotations: [] };
    if (part?.type === "refusal" && typeof part.refusal === "string") return { type: part.type, refusal: part.refusal };
    throw new ChatGptConnectionError("tool-output");
  });
  const phase = ["commentary", "final_answer"].includes(item.phase) ? item.phase : undefined;
  return { type: "message", id: item.id, role: "assistant", status: item.status, content, phase };
}

function createFunctionResults(calls, results, mixed) {
  if (!Array.isArray(results) || results.length !== calls.length) throw new ChatGptConnectionError("tool-context");
  const expected = new Map(calls.map((call) => [call.providerCallId, call]));
  const matched = new Map();
  for (const result of results) {
    const id = result?.providerCallId;
    const call = expected.get(id);
    if (!call || matched.has(id) || (mixed && (result.serverId !== call.serverId || result.toolName !== call.toolName)) ||
      (result.status !== "complete" && result.status !== "error" && (mixed || result.status !== "cancelled"))) {
      throw new ChatGptConnectionError("tool-context");
    }
    const output = typeof result.output === "string" ? result.output : "";
    const error = typeof result.error === "string" ? result.error : "";
    matched.set(id, output || error || "Tool returned no content.");
  }
  return calls.map(({ providerCallId }) => ({ type: "function_call_output", call_id: providerCallId, output: matched.get(providerCallId) }));
}

module.exports = { ChatGptResponsesProvider, getChatGptResponseFailure, CHATGPT_PLAN_PROVIDER_ID, CHATGPT_PLAN_PROVIDER_NAME, CHATGPT_USAGE_URL };
