const { ItemView, Keymap, Scope, MarkdownRenderer, Notice, Platform, setIcon, apiVersion } = require("obsidian");
const { SessionHistoryPopover } = require("./SessionHistoryPopover");
const { bindModelPicker } = require("./ModelPickerPopover");
const { SessionLoadModal } = require("./SessionLoadModal");
const { VIEW_TYPE_CODRIVER } = require("../constants");
const { CHATGPT_PLAN_PROVIDER_ID, CHATGPT_USAGE_URL } = require("../providers/chatgpt/ChatGptResponsesProvider");
const { updateWebSearchActivity, renderWebSearchCitations } = require("./WebSearchSources");
const { formatBytes } = require("../attachments/AttachmentExtractor");
const { canvasDocumentsEqual } = require("../vault/CanvasDocument");
const {
  captureThinkingShimmerSnapshot,
  compareThinkingShimmerSnapshots,
  createThinkingShimmerRuntimeDetail
} = require("../diagnostics/ThinkingShimmerProbe");
const { createInlineDiff, createUnifiedDiffRows, createUnifiedTextChangeRows } = require("../ui/ProposalDiff");
const {
  CODRIVER_VAULT_APPEND_NOTE_TOOL_NAME,
  CODRIVER_VAULT_CREATE_NOTE_TOOL_NAME,
  CODRIVER_VAULT_DELETE_NOTE_TOOL_NAME,
  CODRIVER_VAULT_MOVE_FILE_TOOL_NAME,
  CODRIVER_VAULT_PATCH_NOTE_TOOL_NAME,
  CODRIVER_VAULT_TRANSCRIBE_AUDIO_TOOL_NAME,
  CODRIVER_VAULT_SERVER_ID
} = require("../mcp/CodriverVaultMcpServer");

const TIMELINE_BOTTOM_STICKY_THRESHOLD_PX = 48;
const REASONING_BOTTOM_STICKY_THRESHOLD_PX = 2;
const THINKING_SHIMMER_DURATION_MS = 1800;
const THINKING_SHIMMER_PROBE_DELAY_MS = 320;
const MCP_ARGUMENT_PREVIEW_LIMIT = 96;
const PROPOSAL_COLLAPSE_MS = 180;
let skillSuggestionListSequence = 0;
let toolDetailsSequence = 0;

function findCommandTokenRange(value, commandName) {
  const escapedName = String(commandName ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!escapedName) return null;
  const match = new RegExp(`(^|\\s)(@${escapedName})(?=$|\\s)`, "i").exec(String(value ?? ""));
  if (!match) return null;
  const start = match.index + match[1].length;
  return { start, end: start + match[2].length };
}

function initializeChatSurface(surface, chatController, diagnostics = null) {
  surface.chatController = chatController;
  surface.diagnostics = diagnostics;
  surface.fileInputEl = null;
  surface.sessionHistoryPopover = null;
  surface.sessionHistoryPending = false;
  surface.sessionHistoryRequest = 0;
  surface.messageInputEl = null;
  surface.draftMessage = "";
  surface.draftCommandId = "";
  surface.commandMenuOpen = false;
  surface.commandSuggestionIndex = 0;
  surface.skillSuggestionIndex = 0;
  surface.skillSuggestionQuery = null;
  surface.skillSuggestionDismissed = false;
  surface.skillSelectionPending = false;
  surface.focusCommandInputAfterRender = false;
  surface.draftSelectionStart = null;
  surface.draftSelectionEnd = null;
  surface.voiceCaret = null;
  surface.voiceViewClosed = false;
  surface.contextPickerOpen = false;
  surface.mcpServerPickerOpen = false;
  surface.requestInfoOpen = false;
  surface.collapsedMcpToolCallIds = new Set();
  surface.expandedMcpToolCallIds = new Set();
  surface.expandedMcpArgumentIds = new Set();
  surface.proposalDiffModes = new Map();
  surface.expandedProposals = new Set();
  surface.proposalResolutions = new Map();
  surface.proposalRollbacks = new Set();
  surface.proposalNoteContentCache = new Map();
  surface.internalLinkNavigationBindings = new WeakMap();
  surface.codeBlockCopyBindings = new WeakSet();
  surface.reasoningDisclosureState = new Map();
  surface.reasoningFinalCollapseApplied = new Set();
  surface.reasoningScrollState = new Map();
  surface.reasoningScrollFrameIds = new Map();
  surface.reasoningScrollTargets = new Map();
  surface.messageRenderState = new Map();
  surface.activityProgress = new Map();
  surface.expandedCommentaryTurns = new Set();
  surface.pendingRenderPromise = null;
  surface.pendingFullRender = false;
  surface.pendingProviderProgressMessageIds = new Set();
  surface.thinkingShimmerProbeSequence = 0;
  surface.thinkingShimmerProbeTimers = new Set();
}

class ChatView extends ItemView {
  constructor(leaf, chatController, diagnostics = null, releaseNotes = null) {
    super(leaf);
    initializeChatSurface(this, chatController, diagnostics);
    this.releaseNotes = releaseNotes;
  }

  getViewType() {
    return VIEW_TYPE_CODRIVER;
  }

  getDisplayText() {
    return "CoDriver";
  }

  getIcon() {
    return "messages-square";
  }

  async onOpen() {
    this.voiceViewClosed = false;
    this.chatController.setStateChangeHandler((change) => this.scheduleRender(change));
    this.chatController.handleActiveFileChange();
    this.registerEvent(this.app.workspace.on("file-open", () => {
      this.proposalNoteContentCache.clear();
      this.chatController.handleActiveFileChange();
      this.render();
    }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      this.chatController.handleVaultFileRename(file, oldPath);
      this.render();
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      this.chatController.handleVaultFileDelete(file);
      this.render();
    }));
    this.registerEvent(this.app.metadataCache.on("changed", (file) => {
      this.clearProposalNoteContentCache(file?.path);
      this.render();
    }));
    this.registerDomEvent(document, "click", (event) => this.handleDocumentClick(event));
    this.registerDomEvent(this.containerEl.ownerDocument ?? document, "keydown", (event) => {
      if (event.key === "Escape" && this.chatController.isVoiceInputBusy()) {
        event.preventDefault();
        this.chatController.cancelVoiceInput();
      }
    });
    this.render();
  }

  async onClose() {
    this.voiceViewClosed = true;
    this.chatController.setStateChangeHandler(null);
    this.chatController.cancelVoiceInput?.();
    if (this.chatController.getChatGptPlanState?.() && this.chatController.isSending()) this.chatController.cancelActiveRequest();
    this.modelPickerPopover?.close();
    this.closeSessionHistory();
    this.fileInputEl = null;
    this.messageInputEl = null;
    this.proposalNoteContentCache.clear();
    this.expandedProposals?.clear();
    this.proposalResolutions?.clear();
    this.proposalRollbacks?.clear();
    this.clearReasoningScrollFrames();
    this.clearThinkingShimmerProbeTimers();
    this.reasoningDisclosureState.clear();
    this.reasoningFinalCollapseApplied.clear();
    this.reasoningScrollState.clear();
    this.reasoningScrollTargets.clear();
    this.activityProgress.clear();
    this.expandedCommentaryTurns.clear();
    this.messageRenderState.clear();
    this.pendingProviderProgressMessageIds.clear();
    this.containerEl.empty();
  }

  scheduleRender(change = null) {
    if (this.voiceViewClosed) return Promise.resolve();
    if (change?.type === "chatgpt-model-catalog" && this.refreshChatModelCatalog) {
      this.refreshChatModelCatalog();
      return Promise.resolve();
    }
    const isProviderProgress = change?.type === "provider-progress" &&
      typeof change.messageId === "string" &&
      change.messageId;
    if (isProviderProgress) {
      if (!(this.pendingProviderProgressMessageIds instanceof Set)) {
        this.pendingProviderProgressMessageIds = new Set();
      }
      this.pendingProviderProgressMessageIds.add(change.messageId);
    } else {
      this.pendingFullRender = true;
    }
    if (this.pendingRenderPromise) {
      return this.pendingRenderPromise;
    }

    const renderPendingState = () => {
      const requiresFullRender = this.pendingFullRender === true;
      const progressMessageIds = this.pendingProviderProgressMessageIds instanceof Set
        ? [...this.pendingProviderProgressMessageIds]
        : [];
      this.pendingFullRender = false;
      this.pendingProviderProgressMessageIds?.clear?.();

      if (requiresFullRender) {
        this.render();
        return;
      }

      const updatedEveryMessage = progressMessageIds.length > 0 && progressMessageIds.every((messageId) => (
        this.renderProviderProgress(messageId)
      ));
      if (!updatedEveryMessage) {
        this.render();
      }
    };

    if (typeof requestAnimationFrame === "function") {
      this.pendingRenderPromise = new Promise((resolve) => {
        requestAnimationFrame(() => {
          this.pendingRenderPromise = null;
          renderPendingState();
          resolve();
        });
      });
      return this.pendingRenderPromise;
    }

    renderPendingState();
    return Promise.resolve();
  }

  handleDocumentClick(event) {
    if (!this.contextPickerOpen && !this.mcpServerPickerOpen && !this.requestInfoOpen && !this.commandMenuOpen) {
      return;
    }

    const target = event.target;
    const contextControls = this.containerEl.querySelector(".codriver-context-picker");
    const modelControls = this.containerEl.querySelector(".codriver-model-controls");
    const commandSuggestions = this.containerEl.querySelector(".codriver-skill-suggestions");
    if (
      target instanceof Node &&
      (contextControls?.contains(target) || modelControls?.contains(target) || commandSuggestions?.contains(target))
    ) {
      return;
    }

    this.contextPickerOpen = false;
    this.mcpServerPickerOpen = false;
    this.requestInfoOpen = false;
    this.commandMenuOpen = false;
    this.render();
  }

  render() {
    if (this.voiceViewClosed) return;
    this.modelPickerPopover?.close();
    this.closeSessionHistory();
    this.captureDraftMessage();
    if (this.messageInputEl?.ownerDocument?.activeElement === this.messageInputEl) this.focusCommandInputAfterRender = true;
    const timelineScrollState = this.captureTimelineScrollState();
    const root = this.contentEl;
    root.removeClass("codriver-chat-ready");
    const proposalRenderState = this.captureProposalRenderState(root);
    const focused = root.ownerDocument?.activeElement;
    const focusedCallId = focused?.closest?.("[data-codriver-tool-call-id]")?.getAttribute("data-codriver-tool-call-id");
    const focusedControl = focused?.getAttribute?.("data-codriver-tool-control");
    this.clearReasoningScrollFrames();
    if (!(this.messageRenderState instanceof Map)) {
      this.messageRenderState = new Map();
    } else {
      this.messageRenderState.clear();
    }
    this.activityProgress?.clear();
    root.empty();
    root.addClass("codriver-chat-view");
    this.releaseNotes?.render(root, () => this.messageInputEl?.focus());

    const timeline = this.renderTimeline(root);
    this.renderComposer(root);
    if (focusedCallId && focusedControl) {
      const card = Array.from(timeline.querySelectorAll("[data-codriver-tool-call-id]"))
        .find((element) => element.getAttribute("data-codriver-tool-call-id") === focusedCallId);
      const control = card?.querySelector(`[data-codriver-tool-control="${focusedControl}"]`);
      const target = control && !control.disabled && !control.closest("[hidden]")
        ? control : card?.querySelector(".codriver-mcp-call-toggle, .codriver-proposal-toggle");
      target?.focus({ preventScroll: true });
    }
    this.restoreProposalRenderState(timeline, proposalRenderState);
    this.restoreTimelineScrollState(timeline, timelineScrollState);
    root.addClass("codriver-chat-ready");
  }

  captureDraftMessage() {
    if (this.messageInputEl) {
      this.rememberVoiceCaret(this.messageInputEl);
      this.draftMessage = this.getComposerValue(this.messageInputEl);
      const selection = this.getComposerSelection(this.messageInputEl);
      this.draftSelectionStart = selection.start;
      this.draftSelectionEnd = selection.end;
    }
  }

  renderTimeline(root) {
    const timeline = root.createDiv({ cls: "codriver-chat-timeline" });
    const items = projectPatchProposalItems(this.chatController.getTimelineItems());
    const turns = new Map();
    for (const item of items) {
      const id = item.item?.activityTurnId;
      if (!id) continue;
      if (!turns.has(id)) turns.set(id, []);
      turns.get(id).push(item);
    }
    for (const timelineItem of items) {
      const id = timelineItem.item?.activityTurnId;
      if (id) {
        if (turns.has(id)) this.renderActivityTurn(timeline, id, turns.get(id));
        turns.delete(id);
        continue;
      }
      if (timelineItem.type === "message") {
        this.renderMessage(timeline, timelineItem.item);
        continue;
      }

      if (timelineItem.type === "proposal") {
        this.renderApproval(timeline, timelineItem.item, timelineItem.toolCall);
        continue;
      }

      if (timelineItem.type === "tool-call") {
        this.renderMcpToolCall(timeline, timelineItem.item);
        continue;
      }

      if (timelineItem.type === "attachment") {
        this.renderAttachment(timeline, timelineItem.item);
      }
    }

    return timeline;
  }

  renderActivityTurn(timeline, id, items) {
    this.activityProgress ??= new Map();
    this.expandedCommentaryTurns ??= new Set();
    const turn = timeline.createDiv({ cls: "codriver-activity-turn" });
    const messages = items.filter(({ type }) => type === "message").map(({ item }) => item);
    const comments = [];
    for (const message of messages) {
      for (const text of message.activityCommentary ?? []) {
        comments.push({ role: "assistant", author: message.author, status: "complete", content: text });
      }
      if (message.activityIntermediate && (message.content || message.reasoningBlocks?.length)) comments.push(message);
      if (isActivityPreview(message)) {
        comments.push({ role: "assistant", author: message.author, status: "streaming",
          content: message.activityCommentaryPreview.text, previewOf: message.id });
      }
    }
    const latest = comments.pop();
    if (comments.length) {
      const history = turn.createEl("details", { cls: "codriver-activity-history" });
      history.open = this.expandedCommentaryTurns.has(id);
      history.createEl("summary", { text: "Earlier commentary" });
      history.addEventListener("toggle", () => {
        if (history.open) this.expandedCommentaryTurns.add(id);
        else this.expandedCommentaryTurns.delete(id);
      });
      for (const comment of comments) this.renderMessage(history, comment, { activityTurn: true, scrollTimeline: timeline });
    }
    const preview = latest && this.renderMessage(turn, latest, { activityTurn: true, scrollTimeline: timeline });
    const activity = turn.createDiv({ cls: "codriver-request-activity" });
    const webMessages = messages.filter((message) => message.hostedSearchPerformed || message.webSearchIntermediate ||
      message.webSearchActivity);
    const summary = messages.findLast((message) => message.webSearch?.searched);
    const lastWebRound = webMessages.at(-1) ?? summary;
    const toolRows = items.filter(({ type, toolCall }) => type === "tool-call" || toolCall);
    const proposals = items.filter(({ type, toolCall }) => type === "proposal" && !toolCall).map(({ item }) => item);
    activity.hidden = !lastWebRound && !toolRows.length && !proposals.length;
    const renderTool = ({ item, toolCall }) => {
      if (toolCall) this.renderApproval(activity, item, toolCall);
      else this.renderMcpToolCall(activity, item);
      for (const proposal of proposals) {
        if (proposal.originToolCallId === (toolCall ?? item).id) this.renderApproval(activity, proposal);
      }
    };
    const messageIds = new Set(messages.map(({ id: messageId }) => messageId));
    for (const row of toolRows) {
      if (!messageIds.has((row.toolCall ?? row.item).activityResponseId)) renderTool(row);
    }
    for (const message of messages) {
      const slot = activity.createDiv({ cls: "codriver-hosted-search-slot" });
      const webMessage = message === lastWebRound && summary
        ? { ...message, status: "complete", webSearch: summary.webSearch }
        : { ...message, webSearch: undefined, webSearchIntermediate: message.hostedSearchPerformed || message.webSearchIntermediate };
      const webRow = updateWebSearchActivity(slot, webMessage, null);
      this.activityProgress.set(message.id, {
        activity, slot, webRow, timeline,
        preview: latest?.previewOf === message.id ? preview : null,
        previewId: isActivityPreview(message) ? message.activityCommentaryPreview.id : null
      });
      for (const row of toolRows) {
        if ((row.toolCall ?? row.item).activityResponseId === message.id) renderTool(row);
      }
    }
    const toolIds = new Set(toolRows.map(({ item, toolCall }) => (toolCall ?? item).id));
    for (const proposal of proposals) {
      if (!toolIds.has(proposal.originToolCallId)) this.renderApproval(activity, proposal);
    }
    for (const message of messages) {
      if (!message.activityIntermediate && shouldRenderActivityAnswer(message)) {
        this.renderMessage(turn, message, { activityTurn: true, scrollTimeline: timeline });
      }
    }
  }

  renderAttachment(timeline, attachment) {
    const row = timeline.createDiv({
      cls: `codriver-attachment-row codriver-attachment-row-${attachment.status}`
    });
    const card = row.createDiv({
      cls: `codriver-attachment-card codriver-attachment-card-${attachment.status}`
    });
    const icon = card.createDiv({ cls: "codriver-attachment-icon" });
    setIcon(icon, getAttachmentIcon(attachment));

    const body = card.createDiv({ cls: "codriver-attachment-body" });
    body.createDiv({ cls: "codriver-attachment-name", text: attachment.name });
    body.createDiv({ cls: "codriver-attachment-meta", text: formatAttachmentMeta(attachment) });

    const removeButton = card.createEl("button", {
      cls: "codriver-attachment-remove",
      attr: {
        title: "Remove file"
      }
    });
    setIcon(removeButton, "x");
    removeButton.addEventListener("click", (event) => {
      event.stopPropagation();
      this.chatController.deleteAttachment(attachment.id);
      this.render();
    });
  }

  captureTimelineScrollState(timeline = null) {
    const effectiveTimeline = timeline ?? this.contentEl.querySelector(".codriver-chat-timeline");
    if (!effectiveTimeline) {
      return {
        stickToBottom: true,
        scrollBottomOffset: 0
      };
    }

    const distanceFromBottom = effectiveTimeline.scrollHeight - effectiveTimeline.scrollTop - effectiveTimeline.clientHeight;
    return {
      stickToBottom: distanceFromBottom <= TIMELINE_BOTTOM_STICKY_THRESHOLD_PX,
      scrollBottomOffset: Math.max(0, effectiveTimeline.scrollHeight - effectiveTimeline.scrollTop)
    };
  }

  restoreTimelineScrollState(timeline, state) {
    if (!timeline) {
      return;
    }

    const scroll = () => {
      if (!state || state.stickToBottom) {
        timeline.scrollTop = timeline.scrollHeight;
        return;
      }

      timeline.scrollTop = Math.max(0, timeline.scrollHeight - state.scrollBottomOffset);
    };

    scroll();

    if (state?.stickToBottom && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(scroll);
    }
  }

  renderMessage(timeline, message, { activityTurn = false, scrollTimeline = timeline } = {}) {
    const row = timeline.createDiv({
      cls: `codriver-message-row codriver-message-row-${message.role} codriver-message-row-${message.status ?? "complete"}`
    });

    if (message.role === "assistant") {
      const avatar = row.createDiv({ cls: "codriver-message-avatar" });
      setIcon(avatar, "bot");
    }

    const bubble = row.createDiv({
      cls: `codriver-chat-message codriver-chat-message-${message.role} codriver-chat-message-${message.status ?? "complete"}`
    });

    if (message.maxToolsWarning) {
      bubble.addClass("codriver-context-warning-card");
      this.renderMaxToolsWarning(bubble, message);
      return;
    }

    if (message.mcpLimitWarning) {
      bubble.addClass("codriver-context-warning-card");
      this.renderMcpCallLimitWarning(bubble, message);
      return;
    }

    if (message.contextBudgetWarning) {
      bubble.addClass("codriver-context-warning-card");
      this.renderContextBudgetWarning(bubble, message);
      return;
    }

    let meta = null;
    let thinkingStatus = null;
    if (message.role === "assistant") {
      meta = bubble.createDiv({ cls: "codriver-chat-message-meta" });
      meta.createSpan({ cls: "codriver-chat-message-author", text: message.author ?? "Assistant" });
      if (message.status === "loading" && !message.webSearchActivity) {
        thinkingStatus = this.renderThinkingStatus(meta, "codriver-thinking-status", message.id);
      }
    }

    const content = bubble.createDiv({ cls: "codriver-chat-message-content" });
    const reasoning = this.renderReasoning(content, message);
    const webActivity = activityTurn ? null : updateWebSearchActivity(content, message);
    let answer = null;
    if (message.content || message.commandName) {
      answer = content.createDiv({ cls: "codriver-chat-message-answer" });
      this.renderMessageContent(answer, message);
    }
    if (message.role === "user" && message.attachments?.length) {
      this.renderSentAttachments(content, message.attachments);
    }
    this.renderRequestStatus(content, message);

    if ((!activityTurn || message.id) && message.status !== "loading" && message.status !== "streaming") {
      this.renderMessageActions(bubble, message);
    }

    const rendered = {
      answer, bubble, content, citations: message.webSearch?.citations,
      contentText: String(message.content ?? ""), meta, reasoning, row,
      status: message.status ?? "complete", thinkingStatus, timeline: scrollTimeline, webActivity
    };
    if (typeof message.id === "string" && message.id) {
      if (!(this.messageRenderState instanceof Map)) {
        this.messageRenderState = new Map();
      }
      this.messageRenderState.set(message.id, rendered);
    }
    return rendered;
  }

  renderSentAttachments(container, attachments) {
    const list = container.createDiv({ cls: "codriver-sent-attachments", attr: { role: "list" } });
    for (const attachment of attachments) {
      const chip = list.createSpan({
        cls: "codriver-sent-attachment",
        attr: { role: "listitem", title: attachment.name }
      });
      const icon = chip.createSpan({ cls: "codriver-sent-attachment-icon", attr: { "aria-hidden": "true" } });
      setIcon(icon, getAttachmentIcon(attachment));
      chip.createSpan({ cls: "codriver-sent-attachment-name", text: attachment.name });
    }
  }

  renderProviderProgress(messageId) {
    const rendered = this.messageRenderState?.get(messageId);
    const message = this.chatController.getTimelineItems()
      .find((item) => item.type === "message" && item.item?.id === messageId)
      ?.item;
    if (!message || message.role !== "assistant") {
      return false;
    }

    const active = this.activityProgress?.get(messageId);
    if (!active && !rendered) return false;
    const timeline = active?.timeline ?? rendered.timeline;
    const timelineScrollState = this.captureTimelineScrollState(timeline);
    if (active) {
      const preview = isActivityPreview(message) ? message.activityCommentaryPreview : null;
      if (active.previewId !== (preview?.id ?? null) || Boolean(rendered) !== shouldRenderActivityAnswer(message)) return false;
      active.webRow = updateWebSearchActivity(active.slot, message, active.webRow);
      if (active.webRow) active.activity.hidden = false;
      if (preview && active.preview) {
        this.updateRenderedAnswer(active.preview, { role: "assistant", status: "streaming", content: preview.text });
      }
      if (!rendered) {
        this.restoreTimelineScrollState(timeline, timelineScrollState);
        return true;
      }
    }
    this.updateRenderedMessageStatus(rendered, message);
    this.updateRenderedReasoning(rendered, message);
    if (!active) rendered.webActivity = updateWebSearchActivity(rendered.content, message, rendered.webActivity, rendered.answer);
    this.updateRenderedAnswer(rendered, message);

    const shouldShowThinking = message.status === "loading" && !message.webSearchActivity && !isActivityPreview(message);
    if (shouldShowThinking && !rendered.thinkingStatus) {
      rendered.thinkingStatus = this.renderThinkingStatus(rendered.meta, "codriver-thinking-status", message.id);
    } else if (!shouldShowThinking && rendered.thinkingStatus) {
      removeRenderedElement(rendered.thinkingStatus);
      rendered.thinkingStatus = null;
    }

    this.restoreTimelineScrollState(rendered.timeline, timelineScrollState);
    return true;
  }

  updateRenderedMessageStatus(rendered, message) {
    const nextStatus = message.status ?? "complete";
    if (rendered.status === nextStatus) {
      return;
    }
    rendered.row.removeClass?.(`codriver-message-row-${rendered.status}`);
    rendered.row.addClass?.(`codriver-message-row-${nextStatus}`);
    rendered.bubble.removeClass?.(`codriver-chat-message-${rendered.status}`);
    rendered.bubble.addClass?.(`codriver-chat-message-${nextStatus}`);
    rendered.status = nextStatus;
  }

  updateRenderedReasoning(rendered, message) {
    const blocks = normalizeVisibleReasoningBlocks(message.reasoningBlocks);
    if (blocks.length === 0) {
      return;
    }
    if (!rendered.reasoning) {
      rendered.reasoning = this.renderReasoning(rendered.content, message);
      return;
    }

    const reasoning = rendered.reasoning;
    const disclosureOpen = this.resolveReasoningDisclosureOpen(message);
    if (reasoning.disclosure.open !== disclosureOpen) {
      reasoning.disclosure.open = disclosureOpen;
    }

    let blocksChanged = reasoning.blockElements.length !== blocks.length;
    for (let index = 0; index < blocks.length; index += 1) {
      const blockText = blocks[index];
      const existingBlock = reasoning.blockElements[index];
      if (!existingBlock) {
        reasoning.blockElements.push(reasoning.viewport.createDiv({
          cls: "codriver-reasoning-block",
          text: blockText
        }));
        blocksChanged = true;
        continue;
      }
      if (existingBlock.textContent !== blockText) {
        existingBlock.textContent = blockText;
        blocksChanged = true;
      }
    }
    while (reasoning.blockElements.length > blocks.length) {
      removeRenderedElement(reasoning.blockElements.pop());
      blocksChanged = true;
    }

    if (blocksChanged) {
      this.queueReasoningTailFollow(reasoning.viewport, message, reasoning.disclosure.open);
    }
  }

  updateRenderedAnswer(rendered, message) {
    const contentText = String(message.content ?? "");
    const citations = message.webSearch?.citations;
    if (rendered.contentText === contentText && rendered.citations === citations) {
      return;
    }
    removeRenderedElement(rendered.answer);
    rendered.answer = null;
    rendered.citations = citations;
    rendered.contentText = contentText;
    if (!contentText) {
      return;
    }
    rendered.answer = rendered.content.createDiv({ cls: "codriver-chat-message-answer" });
    this.renderMessageContent(rendered.answer, message);
  }

  renderReasoning(container, message) {
    const blocks = normalizeVisibleReasoningBlocks(message.reasoningBlocks);
    if (blocks.length === 0) {
      return null;
    }
    if (!(this.reasoningDisclosureState instanceof Map)) {
      this.reasoningDisclosureState = new Map();
    }
    if (!(this.reasoningFinalCollapseApplied instanceof Set)) {
      this.reasoningFinalCollapseApplied = new Set();
    }
    if (!(this.reasoningScrollState instanceof Map)) {
      this.reasoningScrollState = new Map();
    }
    if (!(this.reasoningScrollFrameIds instanceof Map)) {
      this.reasoningScrollFrameIds = new Map();
    }
    const disclosure = container.createEl("details", {
      cls: "codriver-reasoning-disclosure"
    });
    disclosure.open = this.resolveReasoningDisclosureOpen(message);
    const summary = disclosure.createEl("summary", {
      cls: "codriver-reasoning-summary"
    });
    summary.createSpan({ text: "Reasoning" });
    const body = disclosure.createDiv({
      cls: "codriver-reasoning-body"
    });
    const viewport = body.createDiv({
      cls: "codriver-reasoning-viewport",
      attr: {
        "aria-label": "Reasoning details",
        role: "region",
        tabindex: "0"
      }
    });
    const blockElements = blocks.map((block) => (
      viewport.createDiv({ cls: "codriver-reasoning-block", text: block })
    ));
    this.bindReasoningScrollState(viewport, message, disclosure.open);
    disclosure.addEventListener("toggle", () => {
      this.reasoningDisclosureState.set(message.id, disclosure.open);
      if (!disclosure.open) {
        this.cancelReasoningScrollFrame(message.id);
        return;
      }
      this.queueReasoningTailFollow(viewport, message, true);
    });
    return {
      blockElements,
      body,
      disclosure,
      viewport
    };
  }

  resolveReasoningDisclosureOpen(message) {
    if (!(this.reasoningDisclosureState instanceof Map)) {
      this.reasoningDisclosureState = new Map();
    }
    if (!(this.reasoningFinalCollapseApplied instanceof Set)) {
      this.reasoningFinalCollapseApplied = new Set();
    }
    if (!(this.reasoningScrollState instanceof Map)) {
      this.reasoningScrollState = new Map();
    }

    if (message.reasoningCollapsed === false) {
      this.reasoningFinalCollapseApplied.delete(message.id);
    } else if (!this.reasoningFinalCollapseApplied.has(message.id)) {
      this.reasoningDisclosureState.delete(message.id);
      this.reasoningScrollState.delete(message.id);
      this.cancelReasoningScrollFrame(message.id);
      this.reasoningFinalCollapseApplied.add(message.id);
      return false;
    }

    const rememberedState = this.reasoningDisclosureState.get(message.id);
    return typeof rememberedState === "boolean"
      ? rememberedState
      : message.reasoningCollapsed === false;
  }

  renderThinkingStatus(container, className, messageId = "") {
    const status = container.createDiv({
      cls: `${className} codriver-thinking-shimmer`,
      text: "Thinking"
    });
    const clock = typeof this.thinkingShimmerClock === "function"
      ? this.thinkingShimmerClock()
      : readAnimationClockMilliseconds();
    const phase = readNonNegativeNumber(clock) % THINKING_SHIMMER_DURATION_MS;
    status.style?.setProperty?.(
      "--codriver-thinking-shimmer-delay",
      `${-phase}ms`
    );
    this.queueThinkingShimmerProbe(status, messageId);
    return status;
  }

  queueThinkingShimmerProbe(status, messageId = "") {
    const diagnostics = this.diagnostics;
    if (!isDetailedDiagnosticLogger(diagnostics)) {
      return;
    }

    if (!(this.thinkingShimmerProbeTimers instanceof Set)) {
      this.thinkingShimmerProbeTimers = new Set();
    }
    this.thinkingShimmerProbeSequence = readNonNegativeNumber(this.thinkingShimmerProbeSequence) + 1;
    const probeId = this.thinkingShimmerProbeSequence;
    const normalizedMessageId = normalizeDiagnosticIdentifier(messageId);
    const environment = typeof this.thinkingShimmerProbeEnvironment === "function"
      ? this.thinkingShimmerProbeEnvironment()
      : globalThis;
    const clock = typeof this.thinkingShimmerProbeClock === "function"
      ? this.thinkingShimmerProbeClock
      : readAnimationClockMilliseconds;
    const startedAt = clock();
    const initialSnapshot = captureThinkingShimmerSnapshot(status, environment);
    this.writeThinkingShimmerDiagnostic("ui.thinking_shimmer.probe.created", {
      probeId,
      ...(normalizedMessageId ? { messageId: normalizedMessageId } : {}),
      ...createThinkingShimmerRuntimeDetail(environment, Boolean(Platform?.isMobileApp)),
      snapshot: initialSnapshot
    });

    const schedule = typeof this.thinkingShimmerProbeScheduler === "function"
      ? this.thinkingShimmerProbeScheduler
      : (callback, delay) => setTimeout(callback, delay);
    let timerId = null;
    const sample = () => {
      if (timerId !== null) {
        this.thinkingShimmerProbeTimers?.delete?.(timerId);
      }
      const sampledAt = clock();
      const sampledSnapshot = captureThinkingShimmerSnapshot(status, environment);
      this.writeThinkingShimmerDiagnostic("ui.thinking_shimmer.probe.sampled", {
        probeId,
        ...(normalizedMessageId ? { messageId: normalizedMessageId } : {}),
        comparison: compareThinkingShimmerSnapshots(
          initialSnapshot,
          sampledSnapshot,
          Math.max(0, sampledAt - startedAt)
        ),
        snapshot: sampledSnapshot
      });
    };
    timerId = schedule(sample, THINKING_SHIMMER_PROBE_DELAY_MS);
    if (timerId !== null && timerId !== undefined) {
      this.thinkingShimmerProbeTimers.add(timerId);
    }
  }

  writeThinkingShimmerDiagnostic(event, detail) {
    try {
      const result = this.diagnostics?.debug?.(event, detail);
      result?.catch?.(() => {});
    } catch {
      // Diagnostics must never affect chat rendering.
    }
  }

  clearThinkingShimmerProbeTimers() {
    if (!(this.thinkingShimmerProbeTimers instanceof Set)) {
      return;
    }
    const clear = typeof this.thinkingShimmerProbeClearer === "function"
      ? this.thinkingShimmerProbeClearer
      : clearTimeout;
    for (const timerId of this.thinkingShimmerProbeTimers) {
      clear(timerId);
    }
    this.thinkingShimmerProbeTimers.clear();
  }

  bindReasoningScrollState(body, message, disclosureOpen) {
    if (!(this.reasoningScrollState instanceof Map)) {
      this.reasoningScrollState = new Map();
    }
    if (!(this.reasoningScrollFrameIds instanceof Map)) {
      this.reasoningScrollFrameIds = new Map();
    }
    if (!(this.reasoningScrollTargets instanceof Map)) {
      this.reasoningScrollTargets = new Map();
    }

    const messageId = message.id;
    const remembered = this.reasoningScrollState.get(messageId) ?? {
      followTail: true,
      scrollTop: 0
    };
    const readScrollMetrics = () => ({
      clientHeight: readNonNegativeNumber(body.clientHeight),
      scrollHeight: readNonNegativeNumber(body.scrollHeight),
      scrollTop: readNonNegativeNumber(body.scrollTop)
    });
    const rememberScroll = () => {
      const metrics = readScrollMetrics();
      const distanceFromBottom = Math.max(
        0,
        metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight
      );
      const atBottom = distanceFromBottom <= REASONING_BOTTOM_STICKY_THRESHOLD_PX;
      const automaticScrollActive = this.reasoningScrollTargets.get(messageId)?.body === body;
      this.reasoningScrollState.set(messageId, {
        followTail: automaticScrollActive ? true : atBottom,
        scrollTop: metrics.scrollTop
      });
    };
    const stopAutomaticScroll = () => {
      this.cancelReasoningScrollFrame(messageId);
      this.reasoningScrollState.set(messageId, {
        followTail: false,
        scrollTop: readScrollMetrics().scrollTop
      });
    };

    body.addEventListener("scroll", rememberScroll);
    body.addEventListener("pointerdown", stopAutomaticScroll);
    body.addEventListener("pointerup", rememberScroll);
    body.addEventListener("touchstart", stopAutomaticScroll);
    body.addEventListener("touchend", rememberScroll);
    body.addEventListener("wheel", (event) => {
      if (readFiniteNumber(event?.deltaY) < 0) {
        stopAutomaticScroll();
      }
    });
    body.addEventListener("keydown", (event) => {
      if (["ArrowUp", "PageUp", "Home"].includes(event?.key)) {
        stopAutomaticScroll();
      }
    });

    const metrics = readScrollMetrics();
    const maximumScrollTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight);
    body.scrollTop = Math.min(remembered.scrollTop, maximumScrollTop);
    this.queueReasoningTailFollow(body, message, disclosureOpen);
  }

  queueReasoningTailFollow(body, message, disclosureOpen) {
    if (!(this.reasoningScrollState instanceof Map)) {
      this.reasoningScrollState = new Map();
    }
    if (!(this.reasoningScrollFrameIds instanceof Map)) {
      this.reasoningScrollFrameIds = new Map();
    }
    if (!(this.reasoningScrollTargets instanceof Map)) {
      this.reasoningScrollTargets = new Map();
    }

    const messageId = message.id;
    const remembered = this.reasoningScrollState.get(messageId) ?? {
      followTail: true,
      scrollTop: readNonNegativeNumber(body.scrollTop)
    };
    if (
      disclosureOpen !== true ||
      message.reasoningStreaming !== true ||
      remembered.followTail !== true
    ) {
      return;
    }

    const targetScrollTop = Math.max(
      0,
      readNonNegativeNumber(body.scrollHeight) - readNonNegativeNumber(body.clientHeight)
    );
    const existingTarget = this.reasoningScrollTargets.get(messageId);
    if (existingTarget?.body === body) {
      existingTarget.targetScrollTop = targetScrollTop;
      return;
    }

    this.cancelReasoningScrollFrame(messageId);
    const scheduleFrame = typeof this.reasoningAnimationFrame === "function"
      ? this.reasoningAnimationFrame
      : typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : null;
    if (!scheduleFrame) {
      body.scrollTop = targetScrollTop;
      this.reasoningScrollState.set(messageId, {
        followTail: true,
        scrollTop: targetScrollTop
      });
      return;
    }

    const target = {
      body,
      targetScrollTop
    };
    this.reasoningScrollTargets.set(messageId, target);
    const step = () => {
      if (this.reasoningScrollTargets.get(messageId) !== target) {
        return;
      }
      target.targetScrollTop = Math.max(
        0,
        readNonNegativeNumber(body.scrollHeight) - readNonNegativeNumber(body.clientHeight)
      );
      const currentScrollTop = readNonNegativeNumber(body.scrollTop);
      const distance = target.targetScrollTop - currentScrollTop;
      if (distance <= 0.5) {
        body.scrollTop = target.targetScrollTop;
        this.reasoningScrollState.set(messageId, {
          followTail: true,
          scrollTop: target.targetScrollTop
        });
        this.reasoningScrollFrameIds.delete(messageId);
        this.reasoningScrollTargets.delete(messageId);
        return;
      }

      const nextScrollTop = Math.min(
        target.targetScrollTop,
        currentScrollTop + Math.max(1, distance * 0.28)
      );
      body.scrollTop = nextScrollTop;
      this.reasoningScrollState.set(messageId, {
        followTail: true,
        scrollTop: nextScrollTop
      });
      const frameId = scheduleFrame(step);
      this.reasoningScrollFrameIds.set(messageId, frameId);
    };
    const frameId = scheduleFrame(step);
    this.reasoningScrollFrameIds.set(messageId, frameId);
  }

  cancelReasoningScrollFrame(messageId) {
    if (!(this.reasoningScrollFrameIds instanceof Map)) {
      return;
    }
    const frameId = this.reasoningScrollFrameIds.get(messageId);
    const cancelFrame = typeof this.reasoningCancelAnimationFrame === "function"
      ? this.reasoningCancelAnimationFrame
      : typeof cancelAnimationFrame === "function"
        ? cancelAnimationFrame
        : null;
    if (frameId !== undefined && cancelFrame) {
      cancelFrame(frameId);
    }
    this.reasoningScrollFrameIds.delete(messageId);
    this.reasoningScrollTargets?.delete?.(messageId);
  }

  clearReasoningScrollFrames() {
    if (!(this.reasoningScrollFrameIds instanceof Map)) {
      return;
    }
    for (const messageId of this.reasoningScrollFrameIds.keys()) {
      this.cancelReasoningScrollFrame(messageId);
    }
  }

  renderRequestStatus(container, message) {
    if (typeof message.requestStatusText === "string" && message.requestStatusText) {
      container.createDiv({
        cls: `codriver-request-status${message.status === "error" ? " is-error" : ""}`,
        text: message.requestStatusText
      });
    }
    if (typeof message.requestError === "string" && message.requestError) {
      container.createDiv({ cls: "codriver-request-error", text: message.requestError });
    }
  }

  renderMessageContent(container, message) {
    if (message.role === "user" && message.commandName) {
      container.createSpan({ cls: "codriver-message-command", text: `@${message.commandName}` });
      if (message.content) container.createSpan({ cls: "codriver-message-command-text", text: ` ${message.content}` });
      return;
    }
    if (!shouldRenderMarkdownMessage(message)) {
      container.textContent = message.content;
      return;
    }

    container.addClass("markdown-rendered");
    container.addClass("codriver-chat-message-markdown");

    const content = message.content;
    const citations = message.status === "complete" ? message.webSearch?.citations : null;
    const sourcePath = this.chatController.getContextState().path || "";
    this.bindInternalLinkNavigation(container, sourcePath);
    this.bindCodeBlockCopy(container);
    const renderCitations = () => {
      if (citations?.length) renderWebSearchCitations(container, content, citations);
    };
    const fallback = () => {
      container.textContent = content;
      renderCitations();
    };
    const onRendered = (result) => {
      if (result && typeof result.then === "function") void result.then(renderCitations, fallback);
      else renderCitations();
    };
    if (MarkdownRenderer && typeof MarkdownRenderer.render === "function") {
      try {
        onRendered(MarkdownRenderer.render(this.app, content, container, sourcePath, this));
      } catch {
        fallback();
      }
      return;
    }

    if (MarkdownRenderer && typeof MarkdownRenderer.renderMarkdown === "function") {
      try {
        onRendered(MarkdownRenderer.renderMarkdown(content, container, sourcePath, this));
      } catch {
        fallback();
      }
      return;
    }

    fallback();
  }

  bindCodeBlockCopy(container) {
    if (typeof container.addEventListener !== "function") return;
    this.codeBlockCopyBindings ??= new WeakSet();
    if (this.codeBlockCopyBindings.has(container)) return;
    this.codeBlockCopyBindings.add(container);
    container.addEventListener("click", (event) => {
      if (!isPrimaryClick(event)) return;
      const button = event.target?.closest?.("button.copy-code-button");
      const block = button?.closest("pre");
      if (!block || !container.contains(block)) return;
      const code = block.querySelector(":scope > code");
      if (!code) return;

      const language = Array.from(code.classList).find((name) => name.startsWith("language-"))?.slice(9) ?? "";
      if (language.toLowerCase() === "mermaid") return;
      event.preventDefault();
      event.stopPropagation();
      void this.copyChatText(formatMarkdownCodeBlock(code.textContent, language), {
        success: "Code block copied.",
        failure: "Unable to copy code block.",
        ownerWindow: container.ownerDocument?.defaultView
      });
    }, true);
  }

  bindInternalLinkNavigation(container, sourcePath) {
    if (!container || typeof container.addEventListener !== "function") {
      return;
    }

    if (!this.internalLinkNavigationBindings || typeof this.internalLinkNavigationBindings.get !== "function") {
      this.internalLinkNavigationBindings = new WeakMap();
    }

    const existingBinding = this.internalLinkNavigationBindings.get(container);
    if (existingBinding) {
      existingBinding.sourcePath = sourcePath;
      return;
    }

    const binding = { sourcePath };
    this.internalLinkNavigationBindings.set(container, binding);
    container.addEventListener("click", (event) => {
      this.handleInternalLinkClick(event, container, binding.sourcePath);
    });
  }

  handleInternalLinkClick(event, container, sourcePath) {
    if (!isPrimaryClick(event)) {
      return;
    }

    const target = event?.target;
    if (!target || typeof target.closest !== "function") {
      return;
    }

    const link = target.closest("a.internal-link");
    if (!link || typeof container.contains !== "function" || !container.contains(link)) {
      return;
    }

    const linktext = getInternalLinkTarget(link);
    const openLinkText = this.app?.workspace?.openLinkText;
    if (!linktext || typeof openLinkText !== "function") {
      return;
    }

    event.preventDefault();
    const newLeaf = isNewLeafLinkEvent(event);
    try {
      const navigation = openLinkText.call(this.app.workspace, linktext, sourcePath, newLeaf);
      if (navigation && typeof navigation.catch === "function") {
        void navigation.catch(() => {});
      }
    } catch {
      // Keep failed workspace navigation local to the clicked link.
    }
  }

  renderMessageActions(bubble, message) {
    const actions = bubble.createDiv({ cls: "codriver-message-actions" });
    actions.createSpan({ cls: "codriver-chat-message-time", text: message.time ?? "" });

    const copyButton = actions.createEl("button", {
      cls: "codriver-message-action-button",
      attr: {
        title: "Copy message"
      }
    });
    setIcon(copyButton, "copy");
    copyButton.addEventListener("click", async (event) => {
      event.stopPropagation();
      await this.copyChatText(message.content);
    });

    const deleteButton = actions.createEl("button", {
      cls: "codriver-message-action-button",
      attr: {
        title: "Delete message"
      }
    });
    setIcon(deleteButton, "trash-2");
    deleteButton.addEventListener("click", (event) => {
      event.stopPropagation();
      this.chatController.deleteMessage(message.id);
      this.render();
    });
  }

  renderContextBudgetWarning(card, message) {
    const warning = message.contextBudgetWarning;
    if (!warning || typeof warning.id !== "string") {
      return;
    }

    const header = card.createDiv({ cls: "codriver-context-warning-header" });
    const heading = header.createDiv({ cls: "codriver-context-warning-heading" });
    const icon = heading.createSpan({
      cls: "codriver-context-warning-icon",
      attr: {
        "aria-hidden": "true"
      }
    });
    setIcon(icon, "triangle-alert");
    heading.createSpan({ cls: "codriver-context-warning-title", text: warning.title || "Context size warning" });
    if (warning.statusText) {
      header.createSpan({ cls: "codriver-context-warning-status", text: warning.statusText });
    }

    const body = card.createDiv({ cls: "codriver-context-warning-body" });
    body.createDiv({
      cls: "codriver-context-warning-copy",
      text: warning.body || "This provider call is larger than Maximum context size. Review the estimate before continuing."
    });
    const values = body.createDiv({ cls: "codriver-context-warning-values" });
    if (warning.commandWarning) {
      this.renderRequestInfoRow(values, "Expanded command", `${formatNumber(warning.commandCharacters)} characters (warning above 12000)`);
    }
    this.renderRequestInfoRow(
      values,
      "Current call",
      `${formatNumber(warning.currentCharacters)} characters (~${formatNumber(warning.estimatedTokens)} tokens)`
    );
    this.renderRequestInfoRow(
      values,
      "Maximum",
      `${formatNumber(warning.maximumCharacters)} characters (~${formatNumber(warning.maximumTokens)} tokens)`
    );
    if (warning.error) {
      body.createDiv({ cls: "codriver-context-warning-error", text: warning.error });
    }

    if (warning.status !== "pending") return;

    const actions = card.createDiv({
      cls: "codriver-context-warning-actions",
      attr: {
        role: "group",
        "aria-label": "Context size warning actions"
      }
    });
    const definitions = [
      {
        decision: "continue",
        label: "Continue",
        title: "Continue this provider call once."
      },
      {
        decision: "continue-session",
        label: "Continue for session",
        title: "Continue and skip context size warnings for this user request."
      },
      {
        decision: "stop",
        label: warning.commandWarning ? "Cancel request" : "Stop",
        title: "Stop this provider call without sending it."
      }
    ].filter((definition) => !warning.commandWarning || definition.decision !== "continue-session");
    const buttons = definitions.map((definition) => {
      const button = actions.createEl("button", {
        cls: `codriver-approval-button codriver-context-warning-${definition.decision}`,
        text: definition.label,
        attr: {
          title: definition.title,
          "aria-label": definition.title
        }
      });
      button.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        for (const item of buttons) item.disabled = true;
        const result = await this.chatController.resolveContextBudgetWarning(warning.id, definition.decision);
        if (result?.ok === false && result.message) new Notice(result.message);
        this.render();
      });
      return button;
    });
  }

  renderMaxToolsWarning(card, message) {
    const warning = message.maxToolsWarning;
    if (!warning) return;
    const header = card.createDiv({ cls: "codriver-context-warning-header" });
    const heading = header.createDiv({ cls: "codriver-context-warning-heading" });
    const icon = heading.createSpan({ cls: "codriver-context-warning-icon", attr: { "aria-hidden": "true" } });
    setIcon(icon, "triangle-alert");
    heading.createSpan({ cls: "codriver-context-warning-title", text: warning.title || "Max tools warning" });
    const body = card.createDiv({ cls: "codriver-context-warning-body" });
    body.createDiv({
      cls: "codriver-context-warning-copy",
      text: warning.status === "pending"
        ? `${formatNumber(warning.totalTools)} MCP tools are available; Max tools is ${formatNumber(warning.maximumTools)}. ${formatNumber(warning.excludedTools)} would be excluded. Continue sends all tools for this request.`
        : message.content
    });
    if (warning.status !== "pending") return;
    const actions = card.createDiv({ cls: "codriver-context-warning-actions", attr: {
      role: "group", "aria-label": "Max tools warning actions"
    } });
    const buttons = [
      ["continue", "Continue", "Send all available MCP tools for this user request."],
      ["stop", "Stop", "Stop this request before sending its MCP tool catalog to the model."]
    ].map(([decision, label, title]) => {
      const button = actions.createEl("button", {
        cls: `codriver-approval-button codriver-context-warning-${decision}`,
        text: label, attr: { title, "aria-label": title }
      });
      button.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        for (const item of buttons) item.disabled = true;
        const result = await this.chatController.resolveMaxToolsWarning(warning.id, decision);
        if (result?.ok === false && result.message) new Notice(result.message);
        this.render();
      });
      return button;
    });
  }

  renderMcpCallLimitWarning(card, message) {
    const warning = message.mcpLimitWarning;
    if (!warning) return;
    const header = card.createDiv({ cls: "codriver-context-warning-header" });
    const heading = header.createDiv({ cls: "codriver-context-warning-heading" });
    const icon = heading.createSpan({ cls: "codriver-context-warning-icon", attr: { "aria-hidden": "true" } });
    setIcon(icon, "triangle-alert");
    heading.createSpan({ cls: "codriver-context-warning-title", text: warning.title || "Max calls warning" });
    const body = card.createDiv({ cls: "codriver-context-warning-body" });
    body.createDiv({
      cls: "codriver-context-warning-copy",
      text: warning.status === "pending"
        ? `Max calls (${formatNumber(warning.maximumCalls)}) was reached before the next automatic MCP tool call.`
        : (message.content || "Automatic MCP tool chain stopped.")
    });
    if (warning.status !== "pending") return;
    const actions = card.createDiv({ cls: "codriver-context-warning-actions", attr: {
      role: "group", "aria-label": "Max calls warning actions"
    } });
    const definitions = [
      ["continue", "Continue", "Run the next automatic MCP call, then warn again at the next limit."],
      ["continue-session", "Continue for session", "Continue this user request without further Max calls warnings."],
      ["stop", "Stop", "Stop the pending automatic MCP tool chain."]
    ];
    const buttons = definitions.map(([decision, label, title]) => {
      const button = actions.createEl("button", {
        cls: `codriver-approval-button codriver-context-warning-${decision}`,
        text: label, attr: { title, "aria-label": title }
      });
      button.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        for (const item of buttons) item.disabled = true;
        const result = await this.chatController.resolveMcpLimitWarning(warning.id, decision);
        if (result?.ok === false && result.message) new Notice(result.message);
        this.render();
      });
      return button;
    });
  }

  async copyChatText(content, { success = "Message copied.", failure = "Unable to copy message.", ownerWindow } = {}) {
    try {
      const clipboard = (ownerWindow?.navigator ?? globalThis.navigator)?.clipboard;
      if (clipboard?.writeText) {
        await clipboard.writeText(content);
      } else if (this.app.clipboardManager?.setClipboard) {
        this.app.clipboardManager.setClipboard(content);
      } else {
        throw new Error("Clipboard is not available.");
      }

      new Notice(success);
    } catch (error) {
      const message = error instanceof Error ? error.message : failure;
      new Notice(message);
    }
  }

  renderApproval(timeline, proposal, toolCall = null) {
    const applying = proposal.applicationState === "applying";
    const resolved = !applying && ["accepted", "rejected", "rolled-back"].includes(proposal.status);
    const approval = timeline.createDiv({
      cls: `codriver-approval codriver-approval-${proposal.status}${resolved ? " is-resolved" : ""}`,
      attr: {
        "data-codriver-proposal-id": proposal.id,
        ...(toolCall ? { "data-codriver-tool-call-id": toolCall.id } : {}),
        "aria-busy": String(applying)
      }
    });
    const bodyId = `codriver-patch-details-${++toolDetailsSequence}`;
    const body = resolved ? this.renderResolvedProposal(approval, proposal, bodyId) : approval;
    this.renderProposalReview(body, proposal, toolCall, bodyId, resolved);
    if (toolCall) this.renderMcpToolOutputWarning(approval, toolCall);
    if (proposal.contentUnavailable || resolved) return;

    const actions = approval.createDiv({ cls: "codriver-approval-actions" });
    if (applying) {
      const stopButton = actions.createEl("button", { text: "Stop continuation",
        attr: { type: "button", "data-codriver-proposal-control": "stop" }
      });
      stopButton.addEventListener("click", () => {
        this.chatController.cancelProposalContinuation(proposal.id);
        this.render();
      });
      return;
    }
    if (proposal.status !== "pending") return;

    const buttons = [
      ["Accept", "accept", "check"],
      ["Reject", "reject", "x"]
    ].map(([label, decision, icon]) => {
      const button = actions.createEl("button", {
        cls: `codriver-approval-button codriver-approval-button-${decision}`,
        attr: { type: "button", "data-codriver-proposal-control": decision }
      });
      setIcon(button.createSpan({ cls: "codriver-approval-button-icon", attr: { "aria-hidden": "true" } }), icon);
      button.createSpan({ text: label });
      button.addEventListener("click", async () => {
        const state = this.trackProposalResolution(approval, proposal.id);
        for (const control of buttons) control.disabled = true;
        if (decision === "reject") {
          this.chatController.rejectProposal(proposal.id);
          return;
        }
        const result = await this.chatController.acceptProposal(proposal.id);
        this.clearProposalNoteContentCache(proposal.notePath);
        new Notice(result.message);
        if (!result.ok) {
          this.proposalResolutions.delete(proposal.id);
          this.render();
          const doc = this.contentEl.ownerDocument;
          if (state.focused && doc.activeElement === doc.body) {
            this.restoreProposalControlFocus(this.contentEl.querySelector(".codriver-chat-timeline"), proposal.id, decision);
          }
        }
      });
      return button;
    });
  }

  renderResolvedProposal(approval, proposal, bodyId) {
    this.expandedProposals ??= new Set();
    const open = this.expandedProposals.has(proposal.id);
    const canRollback = proposal.status === "accepted" && proposal.applicationState !== "unavailable" && !proposal.contentUnavailable;
    const status = getProposalTitle(proposal);
    const row = approval.createDiv({ cls: "codriver-proposal-row" });
    const toggle = row.createEl("button", {
      cls: "codriver-proposal-toggle",
      attr: {
        type: "button", "aria-expanded": String(open), "aria-controls": bodyId,
        "aria-label": `Patch note: ${proposal.notePath}. ${status}`, "data-codriver-proposal-control": "details"
      }
    });
    const title = row.createDiv({ cls: "codriver-proposal-row-title" });
    setIcon(title.createSpan({ cls: "codriver-mcp-call-icon", attr: { "aria-hidden": "true" } }), "pencil");
    title.createSpan({ cls: "codriver-mcp-call-title", text: "Patch note", attr: { title: proposal.notePath } });

    if (canRollback) {
      const rollback = row.createEl("button", {
        cls: "codriver-proposal-rollback",
        attr: { type: "button", "aria-label": `Rollback change to ${proposal.notePath}`,
          "data-codriver-proposal-control": "rollback"
        }
      });
      setIcon(rollback.createSpan({ cls: "codriver-proposal-rollback-icon", attr: { "aria-hidden": "true" } }), "rotate-ccw");
      rollback.createSpan({ text: "Rollback" });
      rollback.addEventListener("click", async () => {
        if (this.proposalRollbacks?.has(proposal.id)) return;
        this.proposalRollbacks ??= new Set();
        const doc = approval.ownerDocument;
        const focused = approval.contains(doc.activeElement);
        this.proposalRollbacks.add(proposal.id);
        rollback.disabled = true;
        const result = await this.chatController.rollbackProposal(proposal.id);
        this.proposalRollbacks.delete(proposal.id);
        this.clearProposalNoteContentCache(proposal.notePath);
        if (result.ok) this.expandedProposals.delete(proposal.id);
        else this.expandedProposals.add(proposal.id);
        new Notice(result.message);
        this.render();
        if (focused && doc.activeElement === doc.body) {
          this.restoreProposalControlFocus(this.contentEl.querySelector(".codriver-chat-timeline"), proposal.id,
            result.ok ? "details" : "rollback");
        }
      });
      rollback.disabled = this.proposalRollbacks?.has(proposal.id) === true;
    } else {
      row.createSpan({ cls: "codriver-proposal-status codriver-mcp-call-status-text", text: status });
    }
    const chevron = row.createSpan({ cls: "codriver-mcp-call-chevron codriver-proposal-chevron", attr: { "aria-hidden": "true" } });
    setIcon(chevron, "chevron-right");

    const body = approval.createDiv({ cls: "codriver-proposal-details", attr: { id: bodyId } });
    body.hidden = !open;
    toggle.addEventListener("click", () => {
      const nextOpen = body.hidden;
      body.hidden = !nextOpen;
      toggle.setAttribute("aria-expanded", String(nextOpen));
      if (nextOpen) this.expandedProposals.add(proposal.id);
      else this.expandedProposals.delete(proposal.id);
    });
    return body;
  }

  renderProposalReview(body, proposal, toolCall, bodyId, resolved) {
    const header = body.createDiv({ cls: "codriver-approval-header" });
    const heading = header.createDiv({ cls: "codriver-approval-heading" });
    if (!resolved) {
      const title = heading.createDiv({ cls: "codriver-proposal-heading" });
      setIcon(title.createSpan({ cls: "codriver-mcp-call-icon", attr: { "aria-hidden": "true" } }), "pencil");
      title.createSpan({ text: "Patch note" });
    }
    heading.createDiv({ cls: "codriver-approval-path", text: proposal.notePath });
    if (resolved || proposal.applicationState === "applying") {
      heading.createDiv({ cls: "codriver-approval-title", text: getProposalTitle(proposal) });
    }

    if (proposal.contentUnavailable) {
      body.createDiv({ cls: "codriver-approval-error", text: "Patch content is not stored in session history. Send a new request to prepare further changes." });
    } else {
      this.renderApprovalViewModeToggle(header, proposal);
      this.renderApprovalDiff(body, proposal);
    }
    const errors = new Set([proposal.error, proposal.continuationError, proposal.canvasSynchronizationWarning, toolCall?.error]);
    for (const error of errors) {
      if (error) body.createDiv({ cls: "codriver-approval-error", text: error });
    }
    if (toolCall) {
      const toolDetails = body.createEl("details", { cls: "codriver-proposal-tool-details" });
      toolDetails.open = toolCall.outputWarning?.status === "pending";
      toolDetails.createEl("summary", { text: "Tool call details" });
      if (proposal.applicationState !== "applying") this.renderMcpToolCancel(toolDetails, toolCall);
      this.renderMcpToolPermission(toolDetails, toolCall);
      this.renderMcpToolInvocation(toolDetails, toolCall, bodyId);
      this.renderMcpToolCallCardActions(toolDetails, toolCall);
    }
    if (proposal.applicationState !== "applying") this.renderApprovalCardActions(body, proposal);
  }

  trackProposalResolution(approval, proposalId) {
    this.proposalResolutions ??= new Map();
    const state = {
      height: approval.getBoundingClientRect?.().height ?? 0,
      focused: approval.contains?.(approval.ownerDocument?.activeElement) === true
    };
    this.proposalResolutions.set(proposalId, state);
    return state;
  }

  captureProposalRenderState(root) {
    const focused = root.ownerDocument?.activeElement;
    return {
      previousTimeline: this.proposalResolutions?.size ? root.querySelector(".codriver-chat-timeline") : null,
      id: focused?.closest?.("[data-codriver-proposal-id]")?.getAttribute("data-codriver-proposal-id"),
      control: focused?.getAttribute?.("data-codriver-proposal-control")
    };
  }

  restoreProposalRenderState(timeline, state) {
    if (state.id && state.control) this.restoreProposalControlFocus(timeline, state.id, state.control);
    this.finishProposalResolutions(timeline, state.previousTimeline);
  }

  restoreProposalControlFocus(timeline, proposalId, controlName) {
    const proposal = findProposalElement(timeline, proposalId);
    const button = proposal?.querySelector(`[data-codriver-proposal-control="${controlName}"]`);
    const target = button && !button.disabled && !button.closest("[hidden]") ? button : proposal?.querySelector(".codriver-proposal-toggle");
    target?.focus({ preventScroll: true });
  }

  finishProposalResolutions(timeline, previousTimeline) {
    for (const [id, state] of this.proposalResolutions ?? []) {
      const approval = findProposalElement(timeline, id);
      if (approval && !approval.classList.contains("is-resolved")) continue;
      this.proposalResolutions.delete(id);
      if (!approval) continue;
      const doc = approval.ownerDocument;
      if (state.focused && (!doc.activeElement || doc.activeElement === doc.body)) {
        this.restoreProposalControlFocus(timeline, id, "details");
      }
      const target = approval.getBoundingClientRect().height;
      if (state.height <= target || !approval.animate ||
        doc.defaultView?.matchMedia("(prefers-reduced-motion: reduce)").matches) continue;
      const preview = findProposalElement(previousTimeline, id)
        ?.querySelector(".codriver-approval-diff, .codriver-approval-unified-diff, .codriver-approval-change-list")
        ?.cloneNode(true);
      approval.addClass("is-collapsing");
      if (preview) {
        const ghost = approval.createDiv({ cls: "codriver-proposal-collapse-preview", attr: { "aria-hidden": "true", inert: "" } });
        ghost.appendChild(preview);
      }
      const animation = approval.animate([
        { height: `${state.height}px` },
        { height: `${target}px` }
      ], { duration: PROPOSAL_COLLAPSE_MS, easing: "cubic-bezier(.24,.75,.32,1)" });
      const cleanup = () => {
        approval.removeClass("is-collapsing");
        approval.querySelector(".codriver-proposal-collapse-preview")?.remove();
      };
      void animation.finished.then(cleanup, cleanup);
    }
  }

  renderApprovalDiff(approval, proposal) {
    if (isTextProposal(proposal) && this.getProposalDiffMode(proposal) === "unified") {
      this.renderApprovalUnifiedDiff(approval, proposal);
      return;
    }

    if (proposal.kind !== "frontmatter" && hasProposalTextChanges(proposal)) {
      this.renderApprovalChangeList(approval, proposal);
      return;
    }

    const before = formatProposalValue(proposal.before);
    const after = formatProposalValue(proposal.after);
    const diff = createInlineDiff(before, after);
    const diffGrid = approval.createDiv({
      cls: "codriver-approval-diff codriver-approval-diff-side-by-side"
    });

    const beforePane = this.renderApprovalDiffPane(diffGrid, getProposalBeforeLabel(proposal), "before", diff.beforeTokens);
    const afterPane = this.renderApprovalDiffPane(diffGrid, getProposalAfterLabel(proposal), "after", diff.afterTokens);
    this.syncApprovalPaneScrolling(beforePane, afterPane);
  }

  renderApprovalViewModeToggle(parent, proposal) {
    if (!isTextProposal(proposal)) {
      return;
    }

    const currentMode = this.getProposalDiffMode(proposal);
    const isActive = currentMode === "side-by-side";
    const button = parent.createEl("button", {
      cls: `codriver-approval-view-toggle-button${isActive ? " is-active" : ""}`,
      text: "Side by side",
      attr: {
        type: "button",
        "aria-label": "Side by side proposal diff view",
        "aria-pressed": String(isActive),
        "data-codriver-proposal-control": "diff-mode",
        title: "Side by side"
      }
    });

    button.addEventListener("click", (event) => {
      event.preventDefault();
      this.proposalDiffModes.set(proposal.id, isActive ? "unified" : "side-by-side");
      this.renderWithProposalAnchor(proposal.id);
    });
  }

  renderWithProposalAnchor(proposalId) {
    const anchorState = this.captureProposalAnchorState(proposalId);
    this.render();
    this.restoreProposalAnchorState(anchorState);
  }

  captureProposalAnchorState(proposalId) {
    const timeline = this.contentEl.querySelector(".codriver-chat-timeline");
    const anchor = findProposalElement(timeline, proposalId);
    if (!timeline || !anchor) {
      return null;
    }

    return {
      proposalId,
      topOffset: anchor.getBoundingClientRect().top - timeline.getBoundingClientRect().top
    };
  }

  restoreProposalAnchorState(state) {
    if (!state) {
      return;
    }

    const scroll = () => {
      const timeline = this.contentEl.querySelector(".codriver-chat-timeline");
      const anchor = findProposalElement(timeline, state.proposalId);
      if (!timeline || !anchor) {
        return;
      }

      const nextOffset = anchor.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
      timeline.scrollTop += nextOffset - state.topOffset;
    };

    scroll();

    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(scroll);
    }
  }

  getProposalDiffMode(proposal) {
    if (!isTextProposal(proposal)) {
      return "side-by-side";
    }

    return this.proposalDiffModes.get(proposal.id) === "side-by-side" ? "side-by-side" : "unified";
  }

  renderApprovalUnifiedDiff(approval, proposal) {
    const changes = getProposalTextChanges(proposal);
    const noteContent = this.getProposalNoteContent(proposal);
    const previewRows = typeof noteContent === "string"
      ? createUnifiedTextChangeRows(noteContent, getProposalPreviewTextChanges(proposal))
      : null;
    if (previewRows) {
      this.renderApprovalUnifiedDiffRows(approval, previewRows);
      return;
    }

    if (changes.length === 0) {
      const before = formatProposalValue(proposal.before);
      const after = formatProposalValue(proposal.after);
      this.renderApprovalUnifiedDiffRows(approval, createUnifiedDiffRows(before, after));
      return;
    }

    const rows = changes.flatMap((change) => {
      const reviewText = getProposalChangeReviewText(change);
      return createUnifiedDiffRows(reviewText.before, reviewText.after);
    });
    this.renderApprovalUnifiedDiffRows(approval, rows);
  }

  renderApprovalUnifiedDiffRows(parent, rows) {
    const diff = parent.createDiv({ cls: "codriver-approval-unified-diff" });
    diff.setAttribute("role", "table");
    diff.setAttribute("aria-label", "Unified proposal diff");

    if (rows.length === 0) {
      const empty = diff.createDiv({ cls: "codriver-approval-unified-empty" });
      empty.createSpan({ cls: "codriver-approval-empty", text: "(empty)" });
      return diff;
    }

    rows.forEach((row) => {
      const rowEl = diff.createDiv({
        cls: `codriver-approval-unified-row codriver-approval-unified-row-${row.type}`
      });
      rowEl.setAttribute("role", "row");
      this.renderApprovalUnifiedDiffCell(
        rowEl,
        formatDiffLineNumber(row.oldLineNumber),
        "codriver-approval-unified-line-number",
        "cell"
      );
      this.renderApprovalUnifiedDiffCell(
        rowEl,
        formatDiffLineNumber(row.newLineNumber),
        "codriver-approval-unified-line-number",
        "cell"
      );
      this.renderApprovalUnifiedDiffCell(rowEl, row.marker, "codriver-approval-unified-marker", "cell");
      this.renderApprovalUnifiedDiffCell(
        rowEl,
        row.content.length > 0 ? row.content : " ",
        `codriver-approval-unified-line${row.content.length === 0 ? " is-empty-line" : ""}`,
        "cell"
      );
    });

    return diff;
  }

  renderApprovalUnifiedDiffCell(rowEl, text, cls, role) {
    const cell = rowEl.createDiv({ cls: `codriver-approval-unified-cell ${cls}`, text });
    cell.setAttribute("role", role);
    return cell;
  }

  getProposalNoteContent(proposal) {
    if (!isTextProposal(proposal) || typeof proposal.notePath !== "string") {
      return null;
    }

    const notePath = normalizeProposalNotePath(proposal.notePath);
    if (!notePath) {
      return null;
    }

    const cached = this.proposalNoteContentCache.get(notePath);
    if (cached?.status === "ready") {
      return cached.content;
    }

    if (!cached) {
      this.loadProposalNoteContent(notePath);
    }

    return null;
  }

  loadProposalNoteContent(notePath) {
    const vault = this.app.vault;
    const file = vault?.getAbstractFileByPath?.(notePath);
    if (!file || !["md", "canvas"].includes(file.extension)) {
      this.proposalNoteContentCache.set(notePath, { status: "unavailable", content: null });
      return;
    }

    const reader = typeof vault.cachedRead === "function" ? vault.cachedRead : vault.read;
    if (typeof reader !== "function") {
      this.proposalNoteContentCache.set(notePath, { status: "unavailable", content: null });
      return;
    }

    this.proposalNoteContentCache.set(notePath, { status: "loading", content: null });
    Promise.resolve(reader.call(vault, file))
      .then((content) => {
        this.proposalNoteContentCache.set(notePath, {
          status: "ready",
          content: String(content ?? "")
        });
        void this.scheduleRender();
      })
      .catch(() => {
        this.proposalNoteContentCache.set(notePath, { status: "unavailable", content: null });
      });
  }

  clearProposalNoteContentCache(notePath = "") {
    const normalizedPath = normalizeProposalNotePath(notePath);
    if (normalizedPath) {
      this.proposalNoteContentCache.delete(normalizedPath);
      return;
    }

    this.proposalNoteContentCache.clear();
  }

  renderApprovalChangeList(approval, proposal) {
    const changes = getProposalTextChanges(proposal);
    const changeList = approval.createDiv({ cls: "codriver-approval-change-list" });

    changes.forEach((change, index) => {
      const hunk = changeList.createDiv({ cls: "codriver-approval-hunk" });
      if (changes.length > 1) {
        hunk.createDiv({ cls: "codriver-approval-hunk-title", text: `Change ${index + 1}` });
      }

      const diffGrid = hunk.createDiv({
        cls: "codriver-approval-diff codriver-approval-diff-side-by-side"
      });

      const beforePane = this.renderApprovalChangePane(diffGrid, "Current", "before", change);
      const afterPane = this.renderApprovalChangePane(diffGrid, "Proposed", "after", change);
      this.syncApprovalPaneScrolling(beforePane, afterPane);
    });
  }

  renderApprovalChangePane(diffGrid, label, side, change) {
    const pane = diffGrid.createDiv({ cls: `codriver-approval-pane codriver-approval-pane-${side}` });
    pane.createDiv({ cls: "codriver-approval-label", text: label });
    const content = pane.createDiv({ cls: "codriver-approval-code" });

    if (change.contextBefore) {
      content.createSpan({ text: change.contextBefore });
    }

    content.createSpan({
      cls: `codriver-approval-token codriver-approval-token-${side === "before" ? "removed" : "added"}`,
      text: side === "before" ? change.before : change.after
    });

    if (change.contextAfter) {
      content.createSpan({ text: change.contextAfter });
    }

    return content;
  }

  renderApprovalDiffPane(diffGrid, label, side, tokens) {
    const pane = diffGrid.createDiv({ cls: `codriver-approval-pane codriver-approval-pane-${side}` });
    pane.createDiv({ cls: "codriver-approval-label", text: label });
    const content = pane.createDiv({ cls: "codriver-approval-code" });

    if (tokens.length === 0) {
      content.createSpan({ cls: "codriver-approval-empty", text: "(empty)" });
      return content;
    }

    for (const token of tokens) {
      if (token.type === "equal") {
        content.createSpan({ text: token.value });
        continue;
      }

      content.createSpan({
        cls: `codriver-approval-token codriver-approval-token-${token.type}`,
        text: token.value
      });
    }

    return content;
  }

  syncApprovalPaneScrolling(...panes) {
    const scrollPanes = panes.filter(Boolean);
    if (scrollPanes.length < 2) {
      return;
    }

    let isSyncing = false;
    const releaseSync = () => {
      isSyncing = false;
    };

    for (const pane of scrollPanes) {
      pane.addEventListener("scroll", () => {
        if (isSyncing) {
          return;
        }

        isSyncing = true;
        for (const target of scrollPanes) {
          if (target === pane) {
            continue;
          }

          target.scrollTop = pane.scrollTop;
          target.scrollLeft = pane.scrollLeft;
        }

        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(releaseSync);
        } else {
          releaseSync();
        }
      }, { passive: true });
    }
  }

  renderApprovalCardActions(approval, proposal) {
    const actions = approval.createDiv({ cls: "codriver-approval-card-actions codriver-message-actions" });
    actions.createSpan({ cls: "codriver-chat-message-time", text: proposal.time ?? "" });

    const deleteButton = actions.createEl("button", {
      cls: "codriver-message-action-button",
      attr: {
        title: "Delete proposal"
      }
    });
    setIcon(deleteButton, "trash-2");
    deleteButton.addEventListener("click", (event) => {
      event.stopPropagation();
      this.proposalDiffModes.delete(proposal.id);
      this.chatController.deleteProposal(proposal.id);
      this.render();
    });
  }

  renderMcpToolCall(timeline, toolCall) {
    this.expandedMcpToolCallIds ??= new Set();
    this.collapsedMcpToolCallIds ??= new Set();
    const defaultOpen = toolCall.status === "pending" || toolCall.status === "output-review";
    const open = this.expandedMcpToolCallIds.has(toolCall.id) ||
      (defaultOpen && !this.collapsedMcpToolCallIds.has(toolCall.id));
    const card = timeline.createDiv({
      cls: `codriver-mcp-call codriver-mcp-call-${toolCall.status}`,
      attr: { "data-codriver-tool-call-id": toolCall.id }
    });
    if (toolCall.toolName === CODRIVER_VAULT_DELETE_NOTE_TOOL_NAME) {
      card.addClass("codriver-mcp-call-destructive");
    }
    const header = card.createDiv({ cls: "codriver-mcp-call-header" });
    const bodyId = `codriver-tool-details-${++toolDetailsSequence}`;
    const toggle = header.createEl("button", {
      cls: "codriver-mcp-call-toggle",
      attr: { type: "button", "aria-expanded": String(open), "aria-controls": bodyId, "data-codriver-tool-control": "details" }
    });
    const icon = toggle.createSpan({ cls: "codriver-mcp-call-icon", attr: { "aria-hidden": "true" } });
    setIcon(icon, getMcpToolCallIcon(toolCall));
    const toolTitle = toolCall.toolTitle || toolCall.toolName;
    toggle.createSpan({
      cls: toolCall.status === "running" ? "codriver-mcp-call-title codriver-thinking-shimmer" : "codriver-mcp-call-title",
      text: toolTitle, attr: { title: toolTitle }
    });
    const status = getMcpToolCallStatusLabel(toolCall.status);
    toggle.createSpan({ cls: "codriver-mcp-call-status-text", text: status });
    const chevron = toggle.createSpan({ cls: "codriver-mcp-call-chevron", attr: { "aria-hidden": "true" } });
    setIcon(chevron, "chevron-right");
    this.renderMcpToolCancel(header, toolCall);
    const body = card.createDiv({ cls: "codriver-mcp-call-body", attr: { id: bodyId } });
    body.hidden = !open;
    toggle.addEventListener("click", () => {
      const nextOpen = body.hidden;
      body.hidden = !nextOpen;
      toggle.setAttribute("aria-expanded", String(nextOpen));
      this.expandedMcpToolCallIds.delete(toolCall.id);
      this.collapsedMcpToolCallIds.delete(toolCall.id);
      (nextOpen ? this.expandedMcpToolCallIds : this.collapsedMcpToolCallIds).add(toolCall.id);
    });
    this.renderMcpToolPermission(body, toolCall);

    if (toolCall.toolName === CODRIVER_VAULT_CREATE_NOTE_TOOL_NAME && toolCall.createNoteReview) {
      this.renderCreateNoteReview(body, toolCall);
    }
    if (toolCall.toolName === CODRIVER_VAULT_DELETE_NOTE_TOOL_NAME) {
      this.renderDeleteNoteReview(body, toolCall);
    }
    if (toolCall.toolName === CODRIVER_VAULT_TRANSCRIBE_AUDIO_TOOL_NAME) {
      this.renderAudioTranscriptionReview(body, toolCall);
    }
    this.renderMcpMutationSummary(body, toolCall);
    this.renderMcpToolCallWritePreview(body, toolCall);
    this.renderMcpToolInvocation(body, toolCall, bodyId);
    this.renderMcpToolOutputWarning(card, toolCall);

    if (toolCall.error) {
      body.createDiv({ cls: "codriver-mcp-call-error-text", text: toolCall.error });
    }

    this.renderMcpToolCallCardActions(body, toolCall);

    const actions = card.createDiv({ cls: "codriver-mcp-call-actions" });
    if (toolCall.executionBlockMessage) {
      actions.createDiv({ cls: "codriver-mcp-call-error-text", text: toolCall.executionBlockMessage });
    }
    if (toolCall.status === "pending") {
      const approveButton = actions.createEl("button", {
        cls: "codriver-approval-button codriver-approval-button-accept", attr: { "data-codriver-tool-control": "approve" }
      });
      approveButton.disabled = Boolean(toolCall.executionBlockMessage);
      const approveIcon = approveButton.createSpan({ cls: "codriver-approval-button-icon" });
      setIcon(approveIcon, toolCall.toolName === CODRIVER_VAULT_DELETE_NOTE_TOOL_NAME ? "trash-2" : "check");
      approveButton.createSpan({
        text: getMcpToolApproveButtonLabel(toolCall)
      });
      approveButton.addEventListener("click", async () => {
        approveButton.disabled = true;
        const approvePromise = this.chatController.approveMcpToolCall(toolCall.id);
        this.render();
        const result = await approvePromise;
        new Notice(result.message);
        this.render();
      });

      const rejectButton = actions.createEl("button", {
        cls: "codriver-approval-button codriver-approval-button-reject", attr: { "data-codriver-tool-control": "reject" }
      });
      const rejectIcon = rejectButton.createSpan({ cls: "codriver-approval-button-icon" });
      setIcon(rejectIcon, "x");
      rejectButton.createSpan({ text: "Reject" });
      rejectButton.addEventListener("click", async () => {
        rejectButton.disabled = true;
        const result = await this.chatController.rejectMcpToolCall(toolCall.id);
        new Notice(result.message);
        this.render();
      });
    }

    if (
      toolCall.toolName === CODRIVER_VAULT_DELETE_NOTE_TOOL_NAME &&
      toolCall.status === "complete" &&
      ["available", "restoring"].includes(toolCall.deleteRecovery?.status)
    ) {
      const restoreButton = actions.createEl("button", {
        cls: "codriver-approval-button codriver-approval-button-rollback"
      });
      const restoreIcon = restoreButton.createSpan({ cls: "codriver-approval-button-icon" });
      setIcon(restoreIcon, "rotate-ccw");
      restoreButton.createSpan({
        text: toolCall.deleteRecovery.status === "restoring" ? "Restoring..." : "Restore note"
      });
      restoreButton.disabled = toolCall.deleteRecovery.status === "restoring";
      restoreButton.addEventListener("click", async (event) => {
        event.stopPropagation();
        restoreButton.disabled = true;
        const restorePromise = this.chatController.restoreDeletedNote(toolCall.id);
        this.render();
        const result = await restorePromise;
        new Notice(result.message);
        this.render();
      });
    }

  }

  renderMcpToolCancel(parent, toolCall) {
    if (toolCall.status === "running" && toolCall.toolName !== CODRIVER_VAULT_MOVE_FILE_TOOL_NAME) {
      const cancel = parent.createEl("button", {
        cls: "codriver-mcp-call-cancel",
        attr: { type: "button", title: "Cancel tool call", "aria-label": "Cancel tool call", "data-codriver-tool-control": "cancel" }
      });
      setIcon(cancel, "square");
      cancel.addEventListener("click", () => {
        const result = this.chatController.cancelMcpToolCall(toolCall.id);
        new Notice(result.message);
        this.render();
      });
    }
  }

  renderMcpToolPermission(body, toolCall) {
    if (toolCall.automaticPermissionReadonly !== true) {
      const permission = body.createEl("label", { cls: "codriver-mcp-call-permission" });
      const checkbox = permission.createEl("input", {
        attr: {
          type: "checkbox",
          title: "Allow this tool without confirmation",
          "data-codriver-tool-control": "permission"
        }
      });
      checkbox.checked = toolCall.allowAutomaticExecution === true;
      checkbox.addEventListener("change", async () => {
        const result = await this.chatController.setMcpToolCallAutomaticPermission(toolCall.id, checkbox.checked);
        new Notice(result.message);
        this.render();
      });
      permission.createSpan({ text: "Allow automatically" });
    }
  }

  renderMcpToolOutputWarning(card, toolCall) {
    if (toolCall.outputWarning?.status !== "pending") return;
    const warning = card.createDiv({ cls: "codriver-mcp-output-warning", attr: { role: "alert" } });
    warning.createDiv({ cls: "codriver-mcp-output-warning-title", text: "Output chars warning" });
    warning.createDiv({
      text: `This tool returned ${formatNumber(toolCall.outputWarning.currentCharacters)} characters, above Output chars ${formatNumber(toolCall.outputWarning.maximumCharacters)}. Review the call details, then choose Continue to send the full result or Stop to send an error to the model.`
    });
    const actions = card.createDiv({ cls: "codriver-mcp-call-actions",
      attr: { role: "group", "aria-label": "MCP output size warning actions" }
    });
    const buttons = [
      ["continue", "Continue", "Send this complete MCP tool result to the model."],
      ["stop", "Stop", "Send a tool error to the model without this result."]
    ].map(([decision, label, title]) => {
      const button = actions.createEl("button", {
        cls: `codriver-approval-button codriver-context-warning-${decision}`,
        text: label, attr: { title, "aria-label": title, "data-codriver-tool-control": decision }
      });
      button.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        for (const item of buttons) item.disabled = true;
        const result = await this.chatController.resolveMcpLimitWarning(toolCall.outputWarning.id, decision);
        if (result?.ok === false && result.message) new Notice(result.message);
        this.render();
      });
      return button;
    });
  }

  renderMcpToolInvocation(body, toolCall, bodyId) {
    this.expandedMcpArgumentIds ??= new Set();
    const args = Object.entries(toolCall.arguments ?? {}).map(([name, value]) => {
      const full = JSON.stringify(value) ?? "undefined";
      return { name, full, preview: formatMcpArgumentPreview(value, full) };
    });
    const compact = args.some(({ full, preview }) => full !== preview);
    const formatInvocation = (expanded) => {
      const values = args.map(({ name, full, preview }) => `${name}=${expanded ? full : preview}`);
      return `${toolCall.toolName}(${values.join(", ")})`;
    };
    const expanded = this.expandedMcpArgumentIds.has(toolCall.id);
    const snippet = body.createEl("pre", {
      cls: "codriver-mcp-call-code",
      attr: toolCall.output || compact
        ? { tabindex: "0", "aria-label": toolCall.output ? "Tool invocation and output" : "Tool invocation" } : {}
    }).createEl("code");
    const invocationId = `${bodyId}-invocation`;
    const invocation = snippet.createSpan({
      cls: "codriver-mcp-call-invocation", text: formatInvocation(expanded), attr: { id: invocationId }
    });
    if (toolCall.output) snippet.createSpan({ text: `\n${toolCall.output}` });
    if (!compact) return;

    const button = body.createEl("button", {
      cls: "codriver-mcp-arguments-toggle",
      text: expanded ? "Hide full arguments" : "Show full arguments",
      attr: { type: "button", "aria-expanded": String(expanded), "aria-controls": invocationId,
        "data-codriver-tool-control": "arguments" }
    });
    button.addEventListener("click", () => {
      const current = this.expandedMcpArgumentIds;
      const showFull = !current.has(toolCall.id);
      if (showFull) current.add(toolCall.id);
      else current.delete(toolCall.id);
      invocation.textContent = formatInvocation(showFull);
      button.textContent = showFull ? "Hide full arguments" : "Show full arguments";
      button.setAttribute("aria-expanded", String(showFull));
    });
  }

  clearMcpToolCallCollapseState(toolCallId) {
    this.expandedMcpToolCallIds.delete(toolCallId);
    this.collapsedMcpToolCallIds.delete(toolCallId);
    this.expandedMcpArgumentIds?.delete(toolCallId);
  }

  renderAudioTranscriptionReview(container, toolCall) {
    const review = toolCall.audioTranscriptionReview;
    if (!review) {
      return;
    }
    const panel = container.createDiv({ cls: "codriver-mcp-mutation-summary" });
    panel.createDiv({ cls: "codriver-mcp-mutation-label", text: "External audio transcription" });
    panel.createDiv({
      cls: "codriver-mcp-mutation-path",
      text: review.path || "(missing audio path)"
    });
    panel.createDiv({
      cls: "codriver-mcp-mutation-note",
      text: `Size: ${review.size} bytes. Model: ${review.model || "Unknown model"}.`
    });
    panel.createDiv({
      cls: "codriver-mcp-mutation-note",
      text: `Destination: ${review.providerName || "Unknown provider"} (${review.endpoint || "unknown endpoint"}).`
    });
    panel.createDiv({
      cls: "codriver-mcp-mutation-note",
      text: review.authenticationPath
        ? `Authentication: Obsidian Secret Storage entry ${review.authenticationPath}.`
        : "Authentication: no provider secret is configured."
    });
    panel.createDiv({
      cls: "codriver-mcp-mutation-note",
      text: "This sends the requested audio file outside the vault. The transcript is request-scoped and read-only."
    });
  }

  renderMcpMutationSummary(container, toolCall) {
    if (toolCall?.toolName !== CODRIVER_VAULT_MOVE_FILE_TOOL_NAME) {
      return;
    }

    const review = toolCall.moveFileReview ?? {};
    const sourcePath = String(review.sourcePath ?? toolCall.arguments?.sourcePath ?? "").trim() || "(missing source path)";
    const destinationPath = String(review.destinationPath ?? toolCall.arguments?.destinationPath ?? "").trim() || "(missing destination path)";
    const summary = container.createDiv({ cls: "codriver-mcp-mutation-summary" });
    summary.createDiv({ cls: "codriver-mcp-mutation-label", text: "Move or rename" });
    const pathRow = summary.createDiv({ cls: "codriver-mcp-mutation-path-row" });
    pathRow.createSpan({ cls: "codriver-mcp-mutation-path", text: sourcePath });
    pathRow.createSpan({ cls: "codriver-mcp-mutation-arrow", text: "\u2192" });
    pathRow.createSpan({ cls: "codriver-mcp-mutation-path", text: destinationPath });
    summary.createDiv({
      cls: "codriver-mcp-mutation-note",
      text: "Existing destinations are never overwritten. Internal link updates follow your Obsidian settings."
    });
    if (Array.isArray(review.missingParentFolders) && review.missingParentFolders.length > 0) {
      summary.createDiv({
        cls: "codriver-mcp-mutation-note",
        text: `Create folders: ${review.missingParentFolders.join(", ")}`
      });
      summary.createDiv({
        cls: "codriver-mcp-mutation-note",
        text: "Only empty folders created for this move are removed if execution fails."
      });
    }
    summary.createDiv({
      cls: "codriver-mcp-mutation-note",
      text: "After execution starts, CoDriver waits for Obsidian to report the final move state."
    });
  }

  renderMcpToolCallWritePreview(container, toolCall) {
    if (
      toolCall?.serverId !== CODRIVER_VAULT_SERVER_ID ||
      toolCall?.toolName !== CODRIVER_VAULT_APPEND_NOTE_TOOL_NAME
    ) {
      return;
    }

    const preview = container.createDiv({ cls: "codriver-mcp-write-preview" });
    preview.createDiv({ cls: "codriver-mcp-write-preview-title", text: "Append to end of note" });
    preview.createDiv({
      cls: "codriver-mcp-write-preview-path",
      text: typeof toolCall.arguments?.path === "string" ? toolCall.arguments.path : "(missing path)"
    });
    preview.createEl("pre", {
      cls: "codriver-mcp-call-code codriver-mcp-write-preview-content",
      text: typeof toolCall.arguments?.content === "string" ? toolCall.arguments.content : "(missing content)"
    });
  }

  renderCreateNoteReview(container, toolCall) {
    const review = toolCall.createNoteReview;
    const panel = container.createDiv({ cls: "codriver-create-note-review" });
    const target = panel.createDiv({ cls: "codriver-create-note-review-row" });
    target.createSpan({ cls: "codriver-create-note-review-label", text: "New note" });
    target.createEl("code", { cls: "codriver-create-note-review-path", text: review.path || "(missing path)" });

    if (Array.isArray(review.missingParentFolders) && review.missingParentFolders.length > 0) {
      const folders = panel.createDiv({ cls: "codriver-create-note-review-row" });
      folders.createSpan({ cls: "codriver-create-note-review-label", text: "Create folders" });
      folders.createSpan({
        cls: "codriver-create-note-review-value",
        text: review.missingParentFolders.join(", ")
      });
    }

    const content = panel.createEl("details", { cls: "codriver-create-note-review-content" });
    content.open = review.contentUnavailable !== true && (
      toolCall.status === "pending" || toolCall.status === "queued" || toolCall.status === "running"
    );
    content.createEl("summary", {
      cls: "codriver-create-note-review-summary",
      text: `Content (${review.characterCount ?? 0} characters)`
    });
    content.createEl("pre", {
      cls: "codriver-mcp-call-code",
      text: review.contentUnavailable === true
        ? "Content is unavailable after session restore. Prepare the create-note request again."
        : (review.content || "(empty note)")
    });
  }

  renderDeleteNoteReview(container, toolCall) {
    const review = toolCall.deleteNoteReview ?? {};
    const path = review.path || toolCall.arguments?.path || "(missing path)";
    const panel = container.createDiv({ cls: "codriver-delete-note-review" });
    panel.createDiv({ cls: "codriver-delete-note-review-title", text: "Moves to vault trash" });
    panel.createEl("code", { cls: "codriver-delete-note-review-path", text: path });

    const metadata = [];
    if (Number.isFinite(review.size)) {
      metadata.push(formatBytes(review.size));
    }
    if (Number.isFinite(review.mtime)) {
      metadata.push(`Modified ${new Date(review.mtime).toLocaleString()}`);
    }
    if (metadata.length > 0) {
      panel.createDiv({ cls: "codriver-delete-note-review-metadata", text: metadata.join(" - ") });
    }

    const recovery = toolCall.deleteRecovery;
    const warningText = recovery?.status === "restored"
      ? "This note was restored to its original path. Existing links were not rewritten."
      : toolCall.status === "complete" && recovery?.status === "available"
        ? "The note is in local vault trash. Existing links were not rewritten. Use Restore note to return the unchanged trash item to its original path."
        : toolCall.status === "complete" && recovery?.status === "unavailable"
          ? "The note is in local vault trash, but CoDriver could not identify an exact recovery item. Restore it manually from the vault trash."
          : "This removes the note from the vault. Existing links are not rewritten and may become unresolved. If CoDriver identifies the exact local trash item, this card will offer a Restore note action.";
    panel.createDiv({
      cls: "codriver-delete-note-review-warning",
      text: warningText
    });

    if (recovery) {
      const recoveryState = panel.createDiv({ cls: "codriver-delete-note-recovery" });
      recoveryState.createSpan({
        cls: "codriver-delete-note-recovery-status",
        text: getDeleteRecoveryStatusLabel(recovery.status)
      });
      if (recovery.trashPath) {
        recoveryState.createEl("code", {
          cls: "codriver-delete-note-recovery-path",
          text: recovery.trashPath
        });
      }
      if (recovery.error) {
        recoveryState.createDiv({
          cls: "codriver-delete-note-recovery-error",
          text: recovery.error
        });
      }
    }
  }

  renderMcpToolCallCardActions(card, toolCall) {
    const actions = card.createDiv({ cls: "codriver-mcp-call-detail-actions" });
    actions.createSpan({ cls: "codriver-chat-message-time", text: toolCall.time ?? "" });

    if (toolCall.status !== "output-review" &&
      !(toolCall.status === "running" && toolCall.toolName === CODRIVER_VAULT_MOVE_FILE_TOOL_NAME)) {
      const deleteButton = actions.createEl("button", {
        cls: "codriver-message-action-button",
        attr: {
          title: "Delete tool call"
        }
      });
      setIcon(deleteButton, "trash-2");
      deleteButton.addEventListener("click", (event) => {
        event.stopPropagation();
        this.clearMcpToolCallCollapseState(toolCall.id);
        const result = this.chatController.deleteMcpToolCall(toolCall.id);
        if (result?.ok === false && result.message) new Notice(result.message);
        this.render();
      });
    }
  }

  isRichComposerInput(input) {
    return input?.getAttribute?.("contenteditable") === "true" || input?.attributes?.contenteditable === "true";
  }

  getComposerValue(input) {
    if (!input) return "";
    return this.isRichComposerInput(input)
      ? String(input.innerText ?? input.textContent ?? "")
      : String(input.value ?? "");
  }

  setComposerValue(input, value) {
    if (this.isRichComposerInput(input)) input.textContent = String(value ?? "");
    else input.value = String(value ?? "");
  }

  getComposerSelection(input) {
    const value = this.getComposerValue(input);
    if (!this.isRichComposerInput(input)) {
      const start = Number.isInteger(input?.selectionStart) ? input.selectionStart : value.length;
      const end = Number.isInteger(input?.selectionEnd) ? input.selectionEnd : start;
      return { start, end };
    }
    const ownerDocument = input?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    const selection = ownerDocument?.defaultView?.getSelection?.();
    if (!selection?.rangeCount || !input.contains?.(selection.anchorNode) || !input.contains?.(selection.focusNode)) {
      return { start: value.length, end: value.length };
    }
    const offsetFor = (node, offset) => {
      const range = ownerDocument.createRange();
      range.selectNodeContents(input);
      range.setEnd(node, offset);
      return range.toString().length;
    };
    const anchor = offsetFor(selection.anchorNode, selection.anchorOffset);
    const focus = offsetFor(selection.focusNode, selection.focusOffset);
    return { start: Math.min(anchor, focus), end: Math.max(anchor, focus) };
  }

  setComposerSelection(input, start, end = start) {
    if (!this.isRichComposerInput(input)) {
      input.setSelectionRange?.(start, end);
      return;
    }
    const ownerDocument = input?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    const selection = ownerDocument?.defaultView?.getSelection?.();
    if (!selection) return;
    const textNodes = [];
    const walker = ownerDocument.createTreeWalker(input, 4);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) textNodes.push(node);
    const locate = (target) => {
      let consumed = 0;
      for (let index = 0; index < textNodes.length; index += 1) {
        const node = textNodes[index];
        const length = node.textContent?.length ?? 0;
        if (target < consumed + length) return { node, offset: Math.max(0, target - consumed) };
        if (target === consumed + length) {
          const nextNode = textNodes[index + 1];
          return nextNode ? { node: nextNode, offset: 0 } : { node, offset: length };
        }
        consumed += length;
      }
      const node = textNodes.at(-1) ?? input;
      return { node, offset: node === input ? input.childNodes.length : (node.textContent?.length ?? 0) };
    };
    const from = locate(start);
    const to = locate(end);
    const range = ownerDocument.createRange();
    range.setStart(from.node, from.offset);
    range.setEnd(to.node, to.offset);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  rememberVoiceCaret(input, fromInputEvent = false) {
    const ownerDocument = input?.ownerDocument;
    if (!fromInputEvent && ownerDocument?.activeElement !== input) return;
    const value = this.getComposerValue(input);
    const selection = this.getComposerSelection(input);
    this.voiceCaret = { value, start: selection.start, end: selection.end,
      sessionId: this.chatController.getCurrentSessionId?.(), revision: this.chatController.voiceSessionRevision };
  }

  insertVoiceTranscript(result) {
    if (!result || this.voiceViewClosed || !this.chatController.isVoiceInputResultCurrent(result)) return false;
    const input = this.messageInputEl;
    if (!input) return false;
    const value = this.getComposerValue(input);
    this.rememberVoiceCaret(input);
    const caretIsCurrent = this.voiceCaret?.value === value &&
      this.voiceCaret.sessionId === this.chatController.getCurrentSessionId?.() &&
      this.voiceCaret.revision === this.chatController.voiceSessionRevision;
    let offset = caretIsCurrent ? this.voiceCaret.start : null;
    if (!Number.isInteger(offset) || offset < 0 || offset > value.length) offset = null;
    const command = (this.chatController.getCommandChoices?.() ?? []).find((item) => item.id === this.draftCommandId);
    const token = command ? findCommandTokenRange(value, command.name) : null;
    if (offset !== null && token && offset > token.start && offset < token.end) offset = token.end;
    const prefix = offset === null ? value : value.slice(0, offset);
    const suffix = offset === null ? "" : value.slice(offset);
    const separator = (offset === null || offset === token?.end) && prefix && !/\s$/.test(prefix) ? " " : "";
    const trailingSeparator = offset === token?.start && suffix && !/^\s/.test(suffix) ? " " : "";
    const next = `${prefix}${separator}${result.text}${trailingSeparator}${suffix}`;
    this.setComposerValue(input, next);
    this.draftMessage = next;
    this.draftSelectionStart = prefix.length + separator.length + result.text.length;
    this.draftSelectionEnd = this.draftSelectionStart;
    input.focus();
    this.setComposerSelection(input, this.draftSelectionStart, this.draftSelectionEnd);
    this.rememberVoiceCaret(input, true);
    this.focusCommandInputAfterRender = true;
    this.commandMenuOpen = false;
    // Voice text is plain draft text: do not activate commands or skill suggestions here.
    this.render();
    return true;
  }

  async toggleVoiceInput() {
    if (this.chatController.voiceInput.state.phase === "recording") {
      this.rememberVoiceCaret(this.messageInputEl);
      const result = await this.chatController.stopVoiceInput();
      this.insertVoiceTranscript(result);
    } else {
      await this.chatController.startVoiceInput();
    }
  }

  handleAtomicCommandKeydown(event, input) {
    if (!this.draftCommandId || (event.key !== "Backspace" && event.key !== "Delete")) return false;
    const command = (this.chatController.getCommandChoices?.() ?? []).find((item) => item.id === this.draftCommandId);
    const value = this.getComposerValue(input);
    const token = command ? findCommandTokenRange(value, command.name) : null;
    if (!token) return false;
    const selection = this.getComposerSelection(input);
    const overlaps = selection.start < token.end && selection.end > token.start;
    const backspaceAdjacent = event.key === "Backspace" && selection.start === selection.end && (
      selection.start === token.end ||
      (selection.start === token.end + 1 && /\s/.test(value[token.end] ?? ""))
    );
    const deleteAdjacent = event.key === "Delete" && selection.start === selection.end && (
      selection.start === token.start ||
      (selection.start === token.start - 1 && /\s/.test(value[token.start - 1] ?? ""))
    );
    if (!overlaps && !backspaceAdjacent && !deleteAdjacent) return false;

    event.preventDefault();
    let removeStart = overlaps ? Math.min(selection.start, token.start) : token.start;
    let removeEnd = overlaps ? Math.max(selection.end, token.end) : token.end;
    if (backspaceAdjacent && selection.start === token.end + 1) removeEnd += 1;
    if (deleteAdjacent && selection.start === token.start - 1) removeStart -= 1;
    const before = value.slice(0, removeStart);
    let after = value.slice(removeEnd);
    if (/\s$/.test(before) && /^\s/.test(after)) after = after.slice(1);
    const nextValue = `${before}${after}`;
    this.setComposerValue(input, nextValue);
    this.draftMessage = nextValue;
    this.draftCommandId = "";
    this.draftSelectionStart = removeStart;
    this.draftSelectionEnd = removeStart;
    this.commandMenuOpen = false;
    this.focusCommandInputAfterRender = true;
    this.render();
    return true;
  }

  renderComposer(root) {
    const composer = root.createDiv({ cls: "codriver-chat-composer" });
    const chatGptPlan = this.chatController.getChatGptPlanState?.();
    const planStatus = chatGptPlan
      ? composer.createDiv({ cls: "codriver-chat-plan-status", attr: { role: "status" } }) : null;
    if (planStatus) {
      planStatus.textContent = chatGptPlan.problem;
      planStatus.hidden = !chatGptPlan.problem;
    }

    this.renderActiveSkills(composer);

    const suggestions = composer.createDiv({ cls: "codriver-skill-suggestions is-hidden" });
    const inputShell = composer.createDiv({ cls: "codriver-chat-input-shell" });
    this.renderDraftAttachments(inputShell);
    const selectedCommand = (this.chatController.getCommandChoices?.() ?? [])
      .find((command) => command.id === this.draftCommandId);
    const selectedRange = selectedCommand
      ? findCommandTokenRange(this.draftMessage, selectedCommand.name)
      : null;
    if (this.draftCommandId && !selectedRange) this.draftCommandId = "";
    const input = selectedRange
      ? inputShell.createDiv({
          cls: "codriver-chat-input codriver-chat-input-rich",
          attr: {
            contenteditable: "true",
            role: "textbox",
            "aria-multiline": "true",
            "aria-label": "Message"
          }
        })
      : inputShell.createEl("textarea", {
          cls: "codriver-chat-input",
          attr: { "aria-label": "Message" }
        });
    if (selectedRange) {
      input.createSpan({ text: this.draftMessage.slice(0, selectedRange.start) });
      input.createSpan({
        cls: "codriver-inline-command",
        text: this.draftMessage.slice(selectedRange.start, selectedRange.end),
        attr: {
          contenteditable: "false",
          title: `Command: ${selectedCommand.name}`,
          "aria-label": `Command ${selectedCommand.name}`
        }
      });
      input.createSpan({ text: this.draftMessage.slice(selectedRange.end) });
    } else {
      input.value = this.draftMessage;
    }
    this.messageInputEl = input;
    let sendButton = null;

    const submitDraft = async () => {
      if (this.chatController.isSending() || this.chatController.isVoiceInputBusy?.()) return;
      const currentValue = this.getComposerValue(input);
      if (!this.chatController.canSendDraft(currentValue) && !this.draftCommandId) {
        return;
      }

      const draft = currentValue;
      const commandId = this.draftCommandId;
      const providerDraft = commandId ? this.getCommandUserText(draft, commandId) : draft;
      try {
        const sendPromise = this.chatController.sendMessage(providerDraft, { commandId });
        this.setComposerValue(input, "");
        this.draftMessage = "";
        this.draftCommandId = "";
        this.commandMenuOpen = false;
        suggestions.addClass("is-hidden");
        this.render();
        await sendPromise;
        this.render();
      } catch (error) {
        this.draftMessage = draft;
        this.draftCommandId = commandId;
        this.render();
        const message = error instanceof Error ? error.message : "CoDriver request failed.";
        new Notice(message);
      }
    };

    inputShell.addEventListener("dragover", (event) => this.handleFileDragOver(event, inputShell));
    inputShell.addEventListener("dragleave", (event) => this.handleFileDragLeave(event, inputShell));
    inputShell.addEventListener("drop", (event) => this.handleFileDrop(event, inputShell));

    input.addEventListener("input", () => {
      const currentValue = this.getComposerValue(input);
      this.draftMessage = currentValue;
      this.rememberVoiceCaret(input, true);
      this.syncDraftCommandFromInput(currentValue);
      this.renderSkillSuggestions(suggestions, input);
      this.updateCommandMenuFromInput(input);
      this.renderCommandSuggestions(suggestions, input);
      if (sendButton && !this.chatController.isSending()) {
        sendButton.disabled = this.chatController.isVoiceInputBusy?.() || (!this.chatController.canSendDraft(currentValue) && !this.draftCommandId);
      }
    });
    for (const eventName of ["select", "click", "keyup", "focus"]) {
      input.addEventListener(eventName, () => this.rememberVoiceCaret(input, true));
    }
    input.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && this.chatController.isVoiceInputBusy?.()) {
        event.preventDefault();
        this.chatController.cancelVoiceInput();
        return;
      }
      if (event.isComposing || event.keyCode === 229) return;
      if (this.handleSkillSuggestionKeydown(event, suggestions, input)) return;
      if (this.handleAtomicCommandKeydown(event, input)) return;
      if (this.handleCommandSuggestionKeydown(event, suggestions, input)) return;
      if (event.key !== "Enter" || event.shiftKey || event.isComposing) {
        return;
      }

      event.preventDefault();
      void submitDraft();
    });
    this.renderSkillSuggestions(suggestions, input);
    this.renderCommandSuggestions(suggestions, input);
    const restoreEditorFocus = this.focusCommandInputAfterRender;
    this.focusCommandInputAfterRender = false;
    if (restoreEditorFocus) input.focus();
    if (restoreEditorFocus || (!selectedRange && Number.isInteger(this.draftSelectionStart))) {
      const currentValue = this.getComposerValue(input);
      const start = Number.isInteger(this.draftSelectionStart) ? this.draftSelectionStart : currentValue.length;
      const end = Number.isInteger(this.draftSelectionEnd) ? this.draftSelectionEnd : start;
      this.setComposerSelection(input, start, end);
    }
    if (restoreEditorFocus) this.rememberVoiceCaret(input, true);

    const actionRow = inputShell.createDiv({ cls: "codriver-composer-actions" });
    const modelControls = actionRow.createDiv({ cls: "codriver-model-controls" });
    const contextPicker = modelControls.createDiv({ cls: "codriver-context-picker" });
    const fileInput = contextPicker.createEl("input", {
      cls: "codriver-file-input",
      attr: {
        type: "file",
        multiple: "true"
      }
    });
    this.fileInputEl = fileInput;
    fileInput.addEventListener("change", () => {
      const files = Array.from(fileInput.files ?? []);
      fileInput.value = "";
      void this.attachFiles(files);
    });

    this.renderContextPicker(contextPicker, fileInput);
    const modelChoices = this.chatController.getModelChoices();
    const canReloadChatGptModels = this.chatController.canReloadChatGptModelChoices?.();
    const effort = this.chatController.getChatReasoningEffort?.();
    const selectedProviderId = effort?.providerId || this.chatController.getSelectedProviderId();
    const selectedModelId = this.chatController.getSelectedModelId();
    const modelPickerButton = modelControls.createEl("button", {
      cls: "codriver-composer-model-button",
      attr: { type: "button" }
    });
    this.modelPickerButtonEl = modelPickerButton;
    let modelDisplayName = chatGptPlan?.modelLabel || selectedModelId;
    const modelName = modelPickerButton.createSpan({
      cls: "codriver-composer-model-name",
      text: modelDisplayName || "No model"
    });
    const modelEffortLabel = effort?.options.length ? modelPickerButton.createSpan({ cls: "codriver-composer-model-effort" }) : null;
    const modelChevron = modelPickerButton.createSpan({ cls: "codriver-composer-model-chevron", attr: { "aria-hidden": "true" } });
    setIcon(modelChevron, "chevron-down");
    const updateModelLabel = (value) => {
      const level = modelEffortLabel ? formatReasoningEffort(value) : "";
      if (modelEffortLabel) modelEffortLabel.textContent = `\u00b7 ${level}`;
      modelPickerButton.setAttribute("aria-label", ["Select model", modelDisplayName, level].filter(Boolean).join(", "));
    };
    const getGroups = (choices) => choices.map((provider) => ({
      label: provider.providerName,
      models: provider.models.map((model) => {
        const label = provider.modelLabels?.[model] || model;
        return { model: label === model ? model : `${label} ${model}`, label,
          value: encodeModelOptionValue(provider.providerId, model, provider.accountId) };
      })
    }));
    let catalogActionButton = null;
    const getCatalogAction = () => this.chatController.getChatGptModelCatalogAction?.();
    const updateCatalogAction = (container) => {
      const action = getCatalogAction();
      const existing = catalogActionButton && container.contains(catalogActionButton) ? catalogActionButton : null;
      if (existing && existing.ownerDocument.activeElement === existing && action !== "retry") {
        this.modelPickerPopover?.search?.focus({ preventScroll: true });
      }
      if (!action) {
        existing?.remove();
        catalogActionButton = null;
        return;
      }
      if (!existing) {
        catalogActionButton = container.createEl("button", { attr: { type: "button" } });
        catalogActionButton.addEventListener("click", async () => {
          try { await this.chatController.reloadChatGptModelChoices(); }
          catch (error) { new Notice(error.message); }
        });
      }
      catalogActionButton.disabled = action === "loading";
      catalogActionButton.textContent = action === "loading" ? "Loading ChatGPT models..." : "Load ChatGPT models";
    };
    const pickerOptions = {
      label: "Select model", compact: true, searchFirst: true, preferAbove: true, reopenOnChoose: true,
      selectedValue: encodeModelOptionValue(selectedProviderId, selectedModelId, chatGptPlan?.accountId),
      groups: getGroups(modelChoices),
      renderFooter: modelEffortLabel || getCatalogAction() ? (container) => {
        if (modelEffortLabel) this.renderModelEffortSlider(container, effort, updateModelLabel);
        updateCatalogAction(container);
      } : null,
      onChoose: async (value, pickerState) => {
        this.captureDraftMessage();
        const selection = decodeModelOptionValue(value);
        try {
          const result = await this.chatController.selectModel(selection.modelId, selection.providerId, selection.accountId);
          if (result?.message) new Notice(result.message);
        } catch (error) { new Notice(error.message); }
        if (this.pendingRenderPromise) await this.pendingRenderPromise;
        if (this.voiceViewClosed || this.modelPickerPopover) return;
        if (this.modelPickerButtonEl === modelPickerButton) this.render();
        this.openChatModelPicker?.(pickerState);
      }
    };
    this.openChatModelPicker = bindModelPicker(this, modelPickerButton, pickerOptions);
    const updatePickerAvailability = (choices, canReload) => {
      modelPickerButton.disabled = choices.length === 0 && !canReload;
      if (modelPickerButton.disabled) modelPickerButton.setAttribute("aria-description", "No visible models");
      else modelPickerButton.removeAttribute("aria-description");
    };
    updatePickerAvailability(modelChoices, canReloadChatGptModels);
    updateModelLabel(effort?.value ?? "");
    this.refreshChatModelCatalog = () => {
      const choices = this.chatController.getModelChoices();
      const plan = this.chatController.getChatGptPlanState?.();
      const currentEffort = this.chatController.getChatReasoningEffort?.();
      pickerOptions.groups = getGroups(choices);
      updatePickerAvailability(choices, this.chatController.canReloadChatGptModelChoices?.());
      if (planStatus && plan) {
        planStatus.textContent = plan.problem;
        planStatus.hidden = !plan.problem;
        modelDisplayName = plan.modelLabel || selectedModelId;
        modelName.textContent = modelDisplayName || "No model";
        updateModelLabel(currentEffort?.value ?? "");
      }
      const popover = this.modelPickerPopover;
      if (popover?.button === modelPickerButton && popover.element) {
        updateCatalogAction(popover.element);
        popover.updateGroups(pickerOptions.groups);
        popover.position();
      }
    };
    this.renderMcpServerPicker(modelControls);
    this.renderRequestInfoButton(modelControls);

    const trailingActions = actionRow.createDiv({ cls: "codriver-composer-trailing-actions" });
    this.renderSessionActionButton(trailingActions, "message-square-plus", "New session", async () => {
      const result = await this.chatController.startNewSession();
      new Notice(result.message);
      this.render();
    });
    const historyButton = this.renderSessionActionButton(trailingActions, "history", "Session history", async () => {
      await this.openSessionHistory(historyButton);
    });
    this.sessionHistoryButtonEl = historyButton;
    historyButton.setAttribute("aria-haspopup", "dialog");
    historyButton.setAttribute("aria-expanded", "false");

    const voiceConfiguration = this.chatController.getVoiceInputConfiguration?.();
    const voiceState = this.chatController.voiceInput?.state ?? { phase: "idle", error: "" };
    this.renderVoiceInputControls(trailingActions, input, voiceConfiguration, voiceState);

    sendButton = trailingActions.createEl("button", {
      cls: "codriver-send-button",
      attr: {
        type: "button",
        "aria-label": this.chatController.isSending() ? "Stop response" : "Send message",
        title: this.chatController.isSending() ? "Stop response" : "Send message"
      }
    });
    setIcon(sendButton, this.chatController.isSending() ? "square" : "send");
    sendButton.toggleClass("is-stopping", this.chatController.isSending());
    sendButton.disabled = this.chatController.isVoiceInputBusy?.() || (!this.chatController.isSending() && !this.chatController.canSendDraft(this.getComposerValue(input)) && !this.draftCommandId);
    sendButton.addEventListener("click", () => {
      if (this.chatController.isSending()) {
        this.chatController.cancelActiveRequest();
        this.render();
        return;
      }

      void submitDraft();
    });
    const voiceStatusText = voiceState.error || ({ starting: "Waiting for microphone...", recording: "Recording. Click Stop to transcribe. Escape to cancel.",
      transcribing: "Transcribing... Escape to cancel.", "no-speech": "No speech detected." }[voiceState.phase] ?? "");
    if (voiceStatusText) {
      composer.createDiv({ cls: `codriver-voice-status${voiceState.error ? " codriver-voice-error" : ""}`, text: voiceStatusText,
        attr: { role: "status", "aria-live": "polite", title: voiceStatusText } });
    }
  }

  renderModelEffortSlider(container, effort, onChange) {
    const levels = effort.options;
    const section = container.createDiv({ cls: "codriver-model-effort" });
    section.createSpan({ cls: "codriver-model-effort-label", text: "Effort" });
    const slider = section.createEl("input", {
      cls: "codriver-model-effort-slider",
      attr: { type: "range", min: "0", max: String(levels.length - 1), step: "1", "aria-label": "Reasoning effort" }
    });
    slider.disabled = levels.length === 1;
    const value = section.createSpan({ cls: "codriver-model-effort-value" });
    let current = effort.value;
    const updateValue = (level) => {
      const text = formatReasoningEffort(level);
      slider.value = String(levels.indexOf(level));
      slider.setAttribute("aria-valuetext", level === "xhigh" ? "Extra high" : text);
      value.textContent = text;
    };
    updateValue(effort.value);
    slider.addEventListener("input", () => {
      const level = levels[Number(slider.value)];
      if (level === current) return;
      if (this.chatController.setChatReasoningEffort(level, effort.key)) {
        current = level;
        onChange(level);
      } else {
        new Notice("Could not save the reasoning effort. Open the model picker and try again.");
      }
      updateValue(current);
    });
  }

  renderVoiceInputControls(trailingActions, input, voiceConfiguration, voiceState) {
    if (voiceConfiguration?.enabled && voiceConfiguration.platform !== "mobile" && !this.chatController.isCommandActionSession?.()) {
      const unavailable = !voiceConfiguration.available;
      const reason = voiceConfiguration.unavailableReason || "Voice input is unavailable. Review Settings > Providers.";
      const tooltip = unavailable ? `Voice input unavailable: ${reason}` : "";
      const recording = voiceState.phase === "recording";
      const microphone = trailingActions.createEl("button", {
        cls: "codriver-voice-button",
        attr: { type: "button", title: unavailable ? tooltip : recording ? "Stop recording and transcribe" : `Record voice input: ${voiceConfiguration.destination}`,
          "aria-pressed": String(recording) }
      });
      setIcon(microphone, recording ? "square" : "mic");
      microphone.toggleClass("is-recording", recording);
      microphone.disabled = unavailable || this.chatController.isSending() || ["starting", "transcribing"].includes(voiceState.phase);
      microphone.addEventListener("mousedown", (event) => {
        this.rememberVoiceCaret(input);
        if (event.button === 0 && input.ownerDocument?.activeElement === input) event.preventDefault();
      });
      microphone.addEventListener("click", () => { if (!unavailable) void this.toggleVoiceInput(); });
    }
  }

  renderDraftAttachments(container) {
    const draftAttachments = this.chatController.getDraftAttachments();
    if (draftAttachments.length === 0) {
      return;
    }

    const list = container.createDiv({ cls: "codriver-draft-attachments" });
    for (const attachment of draftAttachments) {
      const card = list.createDiv({
        cls: `codriver-attachment-card codriver-draft-attachment-card codriver-attachment-card-${attachment.status}`
      });
      const icon = card.createDiv({ cls: "codriver-attachment-icon" });
      setIcon(icon, getAttachmentIcon(attachment));

      const body = card.createDiv({ cls: "codriver-attachment-body" });
      body.createDiv({ cls: "codriver-attachment-name", text: attachment.name });
      body.createDiv({ cls: "codriver-attachment-meta", text: formatAttachmentMeta(attachment) });

      const removeButton = card.createEl("button", {
        cls: "codriver-attachment-remove",
        attr: {
          title: "Remove file"
        }
      });
      setIcon(removeButton, "x");
      removeButton.addEventListener("click", (event) => {
        event.stopPropagation();
        this.chatController.deleteDraftAttachment(attachment.id);
        this.render();
      });
    }
  }

  renderContextPicker(container, fileInput) {
    const button = container.createEl("button", {
      cls: "codriver-context-picker-button",
      attr: {
        type: "button",
        "aria-label": "Add context",
        title: "Add context",
        "aria-expanded": this.contextPickerOpen ? "true" : "false"
      }
    });
    button.toggleClass("is-active", this.contextPickerOpen);
    setIcon(button, "plus");
    button.disabled = this.chatController.isSending();
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.contextPickerOpen = !this.contextPickerOpen;
      this.mcpServerPickerOpen = false;
      this.requestInfoOpen = false;
      this.render();
    });

    if (!this.contextPickerOpen) {
      return;
    }

    const menu = container.createDiv({
      cls: "codriver-context-picker-menu",
      attr: { role: "menu" }
    });
    const activeNoteState = this.chatController.getActiveNoteContextState();
    const activeNoteButton = menu.createEl("button", {
      cls: "codriver-context-picker-item",
      attr: {
        type: "button",
        role: "menuitem"
      }
    });
    setIcon(activeNoteButton, "file-text");
    activeNoteButton.createSpan({ text: "Active note" });
    activeNoteButton.disabled = this.chatController.isSending() || !activeNoteState.available;
    activeNoteButton.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (activeNoteButton.disabled) {
        return;
      }
      this.chatController.addActiveNoteContext();
      this.contextPickerOpen = false;
      this.render();
    });

    const commandsButton = menu.createEl("button", { cls: "codriver-context-picker-item", attr: { type: "button", role: "menuitem" } });
    setIcon(commandsButton, "at-sign");
    commandsButton.createSpan({ text: "Commands" });
    commandsButton.disabled = this.chatController.isSending() || (this.chatController.getCommandChoices?.() ?? []).length === 0 || Boolean(this.draftCommandId);
    commandsButton.addEventListener("click", (event) => {
      event.preventDefault(); event.stopPropagation();
      if (commandsButton.disabled) return;
      this.contextPickerOpen = false;
      this.commandMenuOpen = true;
      this.commandSuggestionIndex = 0;
      this.focusCommandInputAfterRender = true;
      this.render();
    });

    const filesButton = menu.createEl("button", {
      cls: "codriver-context-picker-item",
      attr: {
        type: "button",
        role: "menuitem"
      }
    });
    setIcon(filesButton, "paperclip");
    filesButton.createSpan({ text: "Files" });
    filesButton.disabled = this.chatController.isSending();
    filesButton.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (filesButton.disabled) {
        return;
      }
      this.contextPickerOpen = false;
      menu.remove();
      fileInput.click();
    });
  }

  async attachFiles(fileList) {
    if (!fileList || fileList.length === 0) {
      return;
    }

    try {
      const attachPromise = this.chatController.attachDraftFiles(fileList);
      this.render();
      const result = await attachPromise;
      if (result.message) {
        new Notice(result.message);
      }
      this.render();
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to attach files.";
      new Notice(message);
      this.render();
    }
  }

  handleFileDragOver(event, target) {
    if (!hasDraggedFiles(event)) {
      return;
    }

    event.preventDefault();
    target.addClass("is-dragging-file");
  }

  handleFileDragLeave(event, target) {
    if (event.relatedTarget && target.contains(event.relatedTarget)) {
      return;
    }

    target.removeClass("is-dragging-file");
  }

  handleFileDrop(event, target) {
    if (!hasDraggedFiles(event)) {
      return;
    }

    event.preventDefault();
    target.removeClass("is-dragging-file");
    void this.attachFiles(Array.from(event.dataTransfer?.files ?? []));
  }

  renderSessionActionButton(container, icon, title, onClick) {
    const button = container.createEl("button", {
      cls: "codriver-session-action-button",
      attr: {
        type: "button",
        "aria-label": title,
        title
      }
    });
    setIcon(button, icon);
    button.disabled = this.chatController.isSending();
    button.addEventListener("click", (event) => {
      event.preventDefault();
      void onClick();
    });
    return button;
  }

  renderMcpServerPicker(container) {
    const button = container.createEl("button", {
      cls: "codriver-mcp-server-picker-button",
      attr: {
        title: "Connect MCP servers"
      }
    });
    button.toggleClass("is-active", this.mcpServerPickerOpen);
    setIcon(button, "plug");
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.mcpServerPickerOpen = !this.mcpServerPickerOpen;
      this.contextPickerOpen = false;
      this.requestInfoOpen = false;
      this.render();
    });

    if (!this.mcpServerPickerOpen) {
      return;
    }

    const menu = container.createDiv({ cls: "codriver-mcp-server-picker-menu" });
    const servers = this.chatController.getMcpServerChoices();
    if (servers.length === 0) {
      menu.createDiv({ cls: "codriver-mcp-server-picker-empty", text: "No MCP servers configured." });
      return;
    }

    for (const server of servers) {
      const row = menu.createEl("label", { cls: "codriver-mcp-server-picker-row" });
      if (server.available === false) {
        row.addClass("is-disabled");
      }
      const checkbox = row.createEl("input", {
        attr: {
          type: "checkbox"
        }
      });
      checkbox.checked = server.manuallyAttached === true;
      checkbox.disabled = server.available === false;
      checkbox.addEventListener("change", async (event) => {
        event.stopPropagation();
        this.mcpServerPickerOpen = true;
        const result = await this.chatController.setMcpServerManualAttachment(server.id, checkbox.checked);
        if (!result.ok) {
          new Notice(result.message);
        }
        this.render();
      });

      const body = row.createSpan({ cls: "codriver-mcp-server-picker-body" });
      body.createSpan({ cls: "codriver-mcp-server-picker-name", text: server.name });
      body.createSpan({
        cls: "codriver-mcp-server-picker-meta",
        text: server.available === false && server.disabledReason
          ? `${server.transport || "mcp"} - unavailable`
          : `${server.transport || "mcp"} - ${server.toolCount} tool(s)${server.skillRequired ? " - required by skill" : ""}`
      });
      if (server.available === false && server.disabledReason) {
        body.createSpan({
          cls: "codriver-mcp-server-picker-reason",
          text: server.disabledReason
        });
      }
    }
  }

  renderRequestInfoButton(container) {
    const info = this.chatController.getRequestInfo?.() ?? {};
    const budget = this.chatController.getRequestContextBudget?.() ?? {};
    const callCharacters = info.latestCallContext?.totalCharacters;
    const maximumCharacters = budget.maximumCharacters;
    const showUsage = Number.isFinite(callCharacters) &&
      Number.isFinite(maximumCharacters) && maximumCharacters > 0;
    const usagePercent = showUsage
      ? Math.min(100, Math.max(0, callCharacters / maximumCharacters * 100))
      : 0;
    const usageLabel = showUsage
      ? `Request info. ~${callCharacters > maximumCharacters ? "100%+" : `${Math.round(usagePercent)}%`} context used`
      : "Request info";
    const button = container.createEl("button", {
      cls: "codriver-request-info-button",
      attr: {
        title: usageLabel
      }
    });
    button.toggleClass("is-active", this.requestInfoOpen);
    setIcon(button, "info");
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.requestInfoOpen = !this.requestInfoOpen;
      this.contextPickerOpen = false;
      this.mcpServerPickerOpen = false;
      this.render();
    });

    if (!this.requestInfoOpen) {
      return;
    }

    const panel = container.createDiv({ cls: "codriver-request-info-panel" });

    const contextSection = panel.createDiv({ cls: "codriver-request-info-section" });
    const contextDetails = contextSection.createEl("details", {
      cls: "codriver-request-info-context-details"
    });
    contextDetails.open = false;
    contextDetails.addEventListener("click", (event) => event.stopPropagation());
    const contextSummary = contextDetails.createEl("summary", {
      cls: "codriver-request-info-section-title codriver-request-info-context-summary"
    });
    const contextHeading = contextSummary.createSpan({ cls: "codriver-request-info-context-heading" });
    contextHeading.createSpan({
      cls: "codriver-request-info-context-disclosure",
      attr: { "aria-hidden": "true" }
    });
    contextHeading.createSpan({ text: "Sent context" });
    contextSummary.createSpan({
      cls: "codriver-request-info-context-tokens",
      text: `~${formatNumber(info.context?.estimatedTokens)} tokens`
    });

    const contextRows = contextDetails.createDiv({ cls: "codriver-request-info-rows" });
    for (const section of info.context?.sections ?? []) {
      this.renderRequestInfoRow(
        contextRows,
        section.label,
        `${formatNumber(section.characters)} chars / ~${formatNumber(section.estimatedTokens)} tokens`
      );
    }

    const tokenSection = panel.createDiv({ cls: "codriver-request-info-section" });
    tokenSection.createDiv({ cls: "codriver-request-info-section-title", text: "Chat provider usage" });
    const tokenRows = tokenSection.createDiv({ cls: "codriver-request-info-rows" });
    const incompleteTokens = info.tokens?.incomplete === true;
    this.renderRequestInfoRow(tokenRows, "Provider calls", formatNumber(info.providerCallCount));
    this.renderRequestInfoRow(tokenRows, "Input", formatTokenValue(info.tokens?.input, info.tokens?.estimatedInput, incompleteTokens));
    this.renderRequestInfoRow(tokenRows, "Output", formatTokenValue(info.tokens?.output, null, incompleteTokens));
    if (Number.isFinite(info.tokens?.reasoning)) {
      this.renderRequestInfoRow(tokenRows, "Reasoning", formatTokenValue(info.tokens.reasoning, null, incompleteTokens));
    }
    if (Number.isFinite(info.tokens?.cached)) {
      this.renderRequestInfoRow(tokenRows, "Cached", formatTokenValue(info.tokens.cached, null, incompleteTokens));
    }
    if (Number.isFinite(info.tokens?.cacheCreation)) {
      this.renderRequestInfoRow(tokenRows, "Cache write", formatTokenValue(info.tokens.cacheCreation, null, incompleteTokens));
    }
    if (Number.isFinite(info.tokens?.cacheRead)) {
      this.renderRequestInfoRow(tokenRows, "Cache read", formatTokenValue(info.tokens.cacheRead, null, incompleteTokens));
    }
    if (Number.isFinite(info.tokens?.cacheCreation5m)) {
      this.renderRequestInfoRow(tokenRows, "Cache write (5m)", formatTokenValue(info.tokens.cacheCreation5m, null, incompleteTokens));
    }
    if (Number.isFinite(info.tokens?.cacheCreation1h)) {
      this.renderRequestInfoRow(tokenRows, "Cache write (1h)", formatTokenValue(info.tokens.cacheCreation1h, null, incompleteTokens));
    }
    if (Number.isFinite(info.tokens?.toolUsePrompt)) {
      this.renderRequestInfoRow(tokenRows, "Tool prompt", formatTokenValue(info.tokens.toolUsePrompt, null, incompleteTokens));
    }

    const transcription = info.transcription ?? {};
    if (Number.isFinite(transcription.callCount) && transcription.callCount > 0) {
      const transcriptionSection = panel.createDiv({ cls: "codriver-request-info-section" });
      transcriptionSection.createDiv({ cls: "codriver-request-info-section-title", text: "Audio attachment processing" });
      const transcriptionRows = transcriptionSection.createDiv({ cls: "codriver-request-info-rows" });
      this.renderRequestInfoRow(transcriptionRows, "Calls", formatNumber(transcription.callCount));
      if (transcription.provider?.name) {
        this.renderRequestInfoRow(transcriptionRows, "Provider", transcription.provider.name);
      }
      const hasTranscriptionTokens = [
        transcription.tokens?.input,
        transcription.tokens?.audioInput,
        transcription.tokens?.textInput,
        transcription.tokens?.output,
        transcription.tokens?.total
      ].some(Number.isFinite);
      if (hasTranscriptionTokens) {
        this.renderRequestInfoRow(transcriptionRows, "Input", formatReportedUsage(transcription.tokens?.input, transcription.incomplete));
        if (Number.isFinite(transcription.tokens?.audioInput)) {
          this.renderRequestInfoRow(transcriptionRows, "Audio input", formatReportedUsage(transcription.tokens.audioInput, transcription.incomplete));
        }
        if (Number.isFinite(transcription.tokens?.textInput)) {
          this.renderRequestInfoRow(transcriptionRows, "Text input", formatReportedUsage(transcription.tokens.textInput, transcription.incomplete));
        }
        this.renderRequestInfoRow(transcriptionRows, "Output", formatReportedUsage(transcription.tokens?.output, transcription.incomplete));
        this.renderRequestInfoRow(transcriptionRows, "Total", formatReportedUsage(transcription.tokens?.total, transcription.incomplete));
      } else if (Number.isFinite(transcription.billedSeconds)) {
        this.renderRequestInfoRow(
          transcriptionRows,
          "Billed duration",
          `${formatNumber(transcription.billedSeconds)} sec${transcription.incomplete ? " (incomplete)" : ""}`
        );
      } else {
        this.renderRequestInfoRow(transcriptionRows, "Usage", "Not reported");
      }
    }

    const contextWarning = info.contextWarning ?? {};
    if (contextWarning.outcome) {
      const warningSection = panel.createDiv({ cls: "codriver-request-info-section" });
      warningSection.createDiv({ cls: "codriver-request-info-section-title", text: "Context size warning" });
      const warningRows = warningSection.createDiv({ cls: "codriver-request-info-rows" });
      this.renderRequestInfoRow(warningRows, "Outcome", formatContextWarningOutcome(contextWarning.outcome));
      this.renderRequestInfoRow(
        warningRows,
        "Current call",
        `${formatNumber(contextWarning.currentCharacters)} chars / ~${formatNumber(contextWarning.estimatedTokens)} tokens`
      );
      this.renderRequestInfoRow(
        warningRows,
        "Maximum",
        `${formatNumber(contextWarning.maximumCharacters)} chars / ~${formatNumber(contextWarning.maximumTokens)} tokens`
      );
    }

    this.renderRequestContextBudgetControl(panel);
    if (info.provider?.id === CHATGPT_PLAN_PROVIDER_ID || (!info.requestId && this.chatController.getChatGptPlanState?.())) {
      panel.createDiv({ cls: "codriver-request-info-section" }).createEl("a", { text: "Manage usage",
        attr: { href: CHATGPT_USAGE_URL, target: "_blank", rel: "noopener noreferrer" } });
    }
  }

  renderRequestInfoRow(container, label, value) {
    const row = container.createDiv({ cls: "codriver-request-info-row" });
    row.createSpan({ cls: "codriver-request-info-row-label", text: label });
    row.createSpan({ cls: "codriver-request-info-row-value", text: value });
  }

  renderRequestContextBudgetControl(panel) {
    if (typeof this.chatController.getRequestContextBudget !== "function") {
      return;
    }

    const budget = this.chatController.getRequestContextBudget();
    const section = panel.createDiv({ cls: "codriver-request-info-section codriver-request-info-budget-section" });
    section.createDiv({ cls: "codriver-request-info-section-title", text: "Maximum context size" });
    const value = section.createDiv({
      cls: "codriver-request-info-budget-value",
      text: formatContextBudgetValue(budget.maximumCharacters)
    });
    const slider = section.createEl("input", {
      cls: "codriver-request-info-budget-slider",
      attr: {
        type: "range",
        min: "0",
        max: String(budget.maxCharacters),
        step: String(budget.stepCharacters),
        value: String(budget.maximumCharacters),
        "aria-label": "Maximum context size"
      }
    });
    slider.value = String(budget.maximumCharacters);
    slider.addEventListener("input", () => {
      value.textContent = formatContextBudgetValue(Number(slider.value));
    });
    slider.addEventListener("change", async () => {
      const nextBudget = await this.chatController.setMaxRequestContextChars(Number(slider.value));
      slider.value = String(nextBudget.maximumCharacters);
      value.textContent = formatContextBudgetValue(nextBudget.maximumCharacters);
    });
  }

  closeSessionHistory() {
    this.sessionHistoryRequest = (this.sessionHistoryRequest ?? 0) + 1;
    this.sessionHistoryPending = false;
    this.sessionHistoryPopover?.close();
    this.sessionHistoryPopover = null;
  }

  async openSessionHistory(button) {
    if (this.sessionHistoryPopover || this.sessionHistoryPending) {
      this.closeSessionHistory();
      button.focus();
      return;
    }
    const request = this.sessionHistoryRequest = (this.sessionHistoryRequest ?? 0) + 1;
    this.sessionHistoryPending = true;
    try {
      const sessions = await this.chatController.listSavedSessions();
      if (request !== this.sessionHistoryRequest || !button.isConnected) return;
      if (sessions.length === 0) {
        new Notice("No saved CoDriver sessions found.");
        return;
      }

      const onChooseSession = async (session) => {
        try {
          this.expandedCommentaryTurns?.clear();
          const result = await this.chatController.loadSavedSession(session.path);
          if (result?.ok === false) {
            new Notice(result.message || "Unable to load session.");
            return;
          }
          this.render();
          this.sessionHistoryButtonEl?.focus();
        } catch {
          new Notice("Unable to load session.");
        }
      };
      if (Platform?.isMobile) {
        new SessionLoadModal(this.app, sessions, onChooseSession).open();
        return;
      }
      const popover = new SessionHistoryPopover(button, sessions, onChooseSession,
        () => { if (this.sessionHistoryPopover === popover) this.sessionHistoryPopover = null; });
      this.sessionHistoryPopover = popover;
      popover.open();
    } catch (error) {
      if (request !== this.sessionHistoryRequest) return;
      const message = error instanceof Error ? error.message : "Unable to load sessions.";
      new Notice(message);
    } finally {
      if (request === this.sessionHistoryRequest) this.sessionHistoryPending = false;
    }
  }

  renderSkillSuggestions(container, input) {
    container.empty();
    container.removeAttribute?.("role");
    container.removeAttribute?.("aria-label");
    this.clearSkillSuggestionAccessibility(input);
    const value = this.getComposerValue(input);
    const matches = this.chatController.handleDraftInput(value);
    if (this.skillSuggestionQuery !== value) {
      this.skillSuggestionQuery = value;
      this.skillSuggestionIndex = 0;
      this.skillSuggestionDismissed = false;
    }

    if (!value.startsWith("/") || matches.length === 0 || this.skillSuggestionDismissed) {
      container.addClass("is-hidden");
      return;
    }

    const listId = container.getAttribute("id") || `codriver-skills-${++skillSuggestionListSequence}`;
    container.setAttribute("id", listId);
    container.setAttribute("role", "listbox");
    container.setAttribute("aria-label", "Skills");
    input.setAttribute("aria-controls", listId);
    input.setAttribute("aria-haspopup", "listbox");
    this.skillSuggestionIndex = Math.min(this.skillSuggestionIndex ?? 0, matches.length - 1);
    input.setAttribute("aria-activedescendant", `${listId}-${this.skillSuggestionIndex}`);
    container.removeClass("is-hidden");
    matches.forEach((skill, index) => {
      const activationLabel = this.chatController.getSkillActivationLabel(skill.id);
      const selected = index === this.skillSuggestionIndex;
      const option = container.createDiv({
        cls: `codriver-skill-suggestion ${activationLabel ? "is-active" : ""} ${selected ? "is-selected" : ""}`,
        attr: { id: `${listId}-${index}`, role: "option", "aria-selected": String(selected) }
      });
      const header = option.createDiv({ cls: "codriver-skill-suggestion-header" });
      header.createDiv({ cls: "codriver-skill-suggestion-name", text: skill.name });
      if (activationLabel) {
        header.createDiv({ cls: "codriver-skill-suggestion-status", text: activationLabel });
      }
      option.createDiv({ cls: "codriver-skill-suggestion-description", text: skill.description });
      option.addEventListener("mousedown", (event) => event.preventDefault());
      option.addEventListener("click", () => { void this.selectSuggestedSkill(skill, input, container); });
      if (selected) option.scrollIntoView?.({ block: "nearest" });
    });
  }

  clearSkillSuggestionAccessibility(input) {
    input.removeAttribute?.("aria-activedescendant");
    input.removeAttribute?.("aria-controls");
    input.removeAttribute?.("aria-haspopup");
  }

  async selectSuggestedSkill(skill, input, container) {
    if (this.skillSelectionPending) return;
    this.skillSuggestionDismissed = true;
    container.addClass("is-hidden");
    this.clearSkillSuggestionAccessibility(input);
    if (skill.requiresInput && skill.command) {
      this.setComposerValue(input, `/${skill.command} `);
      this.draftMessage = this.getComposerValue(input);
      this.skillSuggestionQuery = this.draftMessage;
      input.focus();
      return;
    }

    this.skillSelectionPending = true;
    try {
      const result = await this.chatController.selectSkill(skill.id);
      if (result?.ok === false && result.message) new Notice(result.message);
      this.setComposerValue(input, "");
      this.draftMessage = "";
      this.focusCommandInputAfterRender = true;
      this.draftSelectionStart = 0;
      this.draftSelectionEnd = 0;
      this.render();
    } catch {
      new Notice("Unable to select skill.");
    } finally {
      this.skillSelectionPending = false;
    }
  }

  handleSkillSuggestionKeydown(event, container, input) {
    if (event.isComposing || event.keyCode === 229 || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return false;
    if (this.skillSelectionPending && event.key === "Enter") {
      event.preventDefault();
      return true;
    }
    const value = this.getComposerValue(input);
    if (!value.startsWith("/") || this.skillSuggestionDismissed || container.hasClass?.("is-hidden")) return false;
    const matches = this.chatController.handleDraftInput(value);
    if (!matches.length) return false;
    if (event.key === "Escape") {
      event.preventDefault();
      this.skillSuggestionDismissed = true;
      container.addClass("is-hidden");
      this.clearSkillSuggestionAccessibility(input);
      return true;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      this.skillSuggestionIndex = ((this.skillSuggestionIndex ?? 0) + delta + matches.length) % matches.length;
      this.renderSkillSuggestions(container, input);
      return true;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const index = Math.min(this.skillSuggestionIndex ?? 0, matches.length - 1);
      void this.selectSuggestedSkill(matches[index], input, container);
      return true;
    }
    return false;
  }

  updateCommandMenuFromInput(input) {
    if (this.draftCommandId) { this.commandMenuOpen = false; return; }
    const trigger = this.getCommandTrigger(input);
    this.commandMenuOpen = Boolean(trigger);
    if (!trigger) this.commandSuggestionIndex = 0;
  }

  getCommandQuery(input) {
    return this.getCommandTrigger(input)?.query ?? "";
  }

  getCommandTrigger(input) {
    const value = String(input.value ?? "");
    const cursor = Number.isInteger(input.selectionStart) ? input.selectionStart : value.length;
    const match = value.slice(0, cursor).match(/(?:^|\s)@([a-z0-9-]*)$/i);
    if (!match) return null;
    return { query: match[1], start: cursor - match[1].length - 1, end: cursor };
  }

  renderCommandSuggestions(container, input) {
    if (!this.commandMenuOpen || this.draftCommandId) return;
    container.empty();
    const commands = this.chatController.getCommandChoices?.(this.getCommandQuery(input)) ?? [];
    if (!commands.length) { container.addClass("is-hidden"); return; }
    this.commandSuggestionIndex = Math.min(this.commandSuggestionIndex, commands.length - 1);
    container.removeClass("is-hidden");
    container.setAttribute?.("role", "listbox");
    commands.forEach((command, index) => {
      const option = container.createDiv({ cls: `codriver-skill-suggestion codriver-command-suggestion ${index === this.commandSuggestionIndex ? "is-selected" : ""}`, attr: { role: "option", "aria-selected": index === this.commandSuggestionIndex ? "true" : "false" } });
      option.createDiv({ cls: "codriver-skill-suggestion-name", text: `@${command.name}` });
      option.createDiv({ cls: "codriver-skill-suggestion-description", text: command.description });
      option.addEventListener("click", () => this.selectDraftCommand(command, input, container));
    });
  }

  selectDraftCommand(command, input, container) {
    const value = String(input.value ?? "");
    const trigger = this.getCommandTrigger(input);
    const selectionStart = Number.isInteger(input.selectionStart) ? input.selectionStart : value.length;
    const selectionEnd = Number.isInteger(input.selectionEnd) ? input.selectionEnd : selectionStart;
    const start = trigger?.start ?? selectionStart;
    const end = trigger?.end ?? selectionEnd;
    const before = value.slice(0, start);
    const after = value.slice(end);
    const leading = before && !/\s$/.test(before) ? " " : "";
    const trailing = !after || !/^\s/.test(after) ? " " : "";
    const inserted = `${leading}@${command.name}${trailing}`;
    input.value = `${before}${inserted}${after}`;
    const nextCursor = before.length + inserted.length;
    input.setSelectionRange?.(nextCursor, nextCursor);
    this.draftMessage = input.value;
    this.draftCommandId = command.id;
    this.draftSelectionStart = nextCursor;
    this.draftSelectionEnd = this.draftSelectionStart;
    this.commandMenuOpen = false;
    container.addClass("is-hidden");
    this.focusCommandInputAfterRender = true;
    this.render();
  }

  syncDraftCommandFromInput(value) {
    if (!this.draftCommandId) return;
    const command = (this.chatController.getCommandChoices?.() ?? []).find((item) => item.id === this.draftCommandId);
    if (!command || !findCommandTokenRange(value, command.name)) this.draftCommandId = "";
  }

  getCommandUserText(value, commandId) {
    const command = (this.chatController.getCommandChoices?.() ?? []).find((item) => item.id === commandId);
    const range = command ? findCommandTokenRange(value, command.name) : null;
    if (!range) return String(value ?? "").trim();
    const text = String(value ?? "");
    const before = text.slice(0, range.start);
    let after = text.slice(range.end);
    if (/\s$/.test(before) && /^\s/.test(after)) after = after.slice(1);
    return `${before}${after}`.trim();
  }

  handleCommandSuggestionKeydown(event, container, input) {
    if (!this.commandMenuOpen || this.draftCommandId) return false;
    const commands = this.chatController.getCommandChoices?.(this.getCommandQuery(input)) ?? [];
    if (!commands.length) return false;
    if (event.key === "Escape") { event.preventDefault(); this.commandMenuOpen = false; container.addClass("is-hidden"); return true; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const delta = event.key === "ArrowDown" ? 1 : -1;
      this.commandSuggestionIndex = (this.commandSuggestionIndex + delta + commands.length) % commands.length;
      this.renderCommandSuggestions(container, input);
      return true;
    }
    if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); this.selectDraftCommand(commands[this.commandSuggestionIndex], input, container); return true; }
    return false;
  }

  renderContextLeadingSwap(chip, {
    contentClass = "",
    contentText = "",
    iconName = "",
    leadingClass = "",
    onRemove,
    removeClass = "",
    removeLabel
  }) {
    chip.addClass("codriver-removable-context");
    const leading = chip.createSpan({
      cls: `${leadingClass} codriver-context-leading`.trim()
    });
    const removeButton = leading.createEl("button", {
      cls: `${removeClass} codriver-context-leading-remove`.trim(),
      attr: {
        type: "button",
        title: removeLabel,
        "aria-label": removeLabel
      }
    });
    setIcon(removeButton, "x");
    removeButton.addEventListener("click", async (event) => {
      event.preventDefault();
      event.stopPropagation();
      await onRemove();
      this.render();
    });

    const contentOptions = {
      cls: `${contentClass} codriver-context-leading-content`.trim()
    };
    if (contentText) {
      contentOptions.text = contentText;
    }
    if (iconName) {
      contentOptions.attr = { "aria-hidden": "true" };
    }
    const content = leading.createSpan(contentOptions);
    if (iconName) {
      setIcon(content, iconName);
    }

    return leading;
  }

  renderActiveSkills(root) {
    const activeNote = this.chatController.getActiveNoteContextState();
    const skills = this.chatController.getVisibleSkillContexts();
    const mcpServers = this.chatController.getVisibleMcpServerContexts();
    if (!activeNote.enabled && skills.length === 0 && mcpServers.length === 0) {
      return;
    }

    const row = root.createDiv({ cls: "codriver-active-skills" });
    if (activeNote.enabled) {
      const chip = row.createDiv({
        cls: "codriver-active-skill codriver-active-skill-context codriver-active-note-context",
        attr: {
          title: activeNote.path,
          "aria-label": `${activeNote.name} (current)`
        }
      });
      this.renderContextLeadingSwap(chip, {
        contentClass: "codriver-active-note-icon",
        iconName: "file-text",
        leadingClass: "codriver-active-note-leading",
        onRemove: () => this.chatController.removeActiveNoteContext(),
        removeClass: "codriver-active-note-remove",
        removeLabel: `Remove ${activeNote.name} from context`
      });
      chip.createSpan({ cls: "codriver-active-skill-name", text: activeNote.name });
      chip.createSpan({ cls: "codriver-active-note-current", text: "(current)" });
    }

    for (const skill of skills) {
      const chip = row.createDiv({ cls: `codriver-active-skill codriver-active-skill-${skill.source.toLowerCase()}` });
      if (skill.removable) {
        this.renderContextLeadingSwap(chip, {
          contentClass: "codriver-active-skill-source",
          contentText: skill.source,
          onRemove: () => this.chatController.deactivateSkill(skill.id),
          removeClass: "codriver-active-skill-remove",
          removeLabel: skill.invocation === "model" ? `Remove ${skill.name} from this session` : `Deactivate ${skill.name}`
        });
      } else {
        chip.createSpan({ cls: "codriver-active-skill-source", text: skill.source });
      }
      chip.createSpan({ cls: "codriver-active-skill-name", text: skill.name });

      if (skill.dependencyError) {
        const warning = chip.createSpan({
          cls: "codriver-active-skill-warning",
          attr: {
            title: skill.dependencyMessage || "Skill dependency unavailable",
            "aria-label": skill.dependencyMessage || "Skill dependency unavailable"
          }
        });
        setIcon(warning, "triangle-alert");
      }
    }

    for (const server of mcpServers) {
      const chip = row.createDiv({ cls: "codriver-active-skill codriver-active-skill-mcp" });
      if (server.removable) {
        this.renderContextLeadingSwap(chip, {
          contentClass: "codriver-active-skill-source",
          contentText: server.source,
          onRemove: async () => {
            const result = await this.chatController.setMcpServerManualAttachment(server.id, false);
            if (!result.ok || result.stillRequired) {
              new Notice(result.message);
            }
          },
          removeClass: "codriver-active-skill-remove",
          removeLabel: `Disconnect ${server.name}`
        });
      } else {
        chip.createSpan({ cls: "codriver-active-skill-source", text: server.source });
      }
      chip.createSpan({ cls: "codriver-active-skill-name", text: server.name });

      if (server.skillRequired) {
        const skillNames = Array.isArray(server.requiredBySkillNames)
          ? server.requiredBySkillNames.filter(Boolean)
          : [];
        chip.createSpan({
          cls: "codriver-active-skill-requirement",
          text: "Skill",
          attr: {
            title: skillNames.length > 0
              ? `Required by ${skillNames.join(", ")}`
              : "Required by an active skill"
          }
        });
      }
    }
  }
}

function createChatTimelineRenderer(host, chatController, diagnostics = null, onRender = null, lifecycle = host) {
  const renderer = Object.create(ChatView.prototype);
  initializeChatSurface(renderer, chatController, diagnostics);
  renderer.app = host.app;
  renderer.containerEl = host.containerEl;
  renderer.contentEl = host.contentEl;
  renderer.render = typeof onRender === "function" ? onRender : () => {};
  for (const method of ["addChild", "register", "registerDomEvent", "registerEvent", "registerInterval"]) {
    if (typeof lifecycle?.[method] === "function") renderer[method] = lifecycle[method].bind(lifecycle);
  }
  return renderer;
}

function disposeChatTimelineRenderer(renderer) {
  renderer?.activityProgress?.clear?.();
  renderer?.expandedCommentaryTurns?.clear?.();
  renderer?.clearReasoningScrollFrames?.();
  renderer?.clearThinkingShimmerProbeTimers?.();
  renderer?.proposalNoteContentCache?.clear?.();
  renderer?.expandedProposals?.clear?.();
  renderer?.proposalResolutions?.clear?.();
  renderer?.proposalRollbacks?.clear?.();
  renderer?.reasoningDisclosureState?.clear?.();
  renderer?.reasoningFinalCollapseApplied?.clear?.();
  renderer?.reasoningScrollState?.clear?.();
  renderer?.reasoningScrollTargets?.clear?.();
  renderer?.messageRenderState?.clear?.();
  renderer?.pendingProviderProgressMessageIds?.clear?.();
}

// The current TextFileView runtime has no public save barrier. Recognize its
// idle-state contract explicitly and hold native saves/loads during file I/O.
// Unknown runtimes and busy editors fail before any CoDriver write.
function createCanvasWriteGuard(app, file, before) {
  if (typeof app.workspace?.iterateAllLeaves !== "function") throw new Error("Canvas editor synchronization is unavailable.");
  const views = [];
  app.workspace.iterateAllLeaves((leaf) => {
    const view = leaf.view;
    if (view?.file?.path === file.path) views.push(view);
  });
  if (views.length > 8) throw new Error("Too many open Canvas views to synchronize safely.");
  if (views.length && apiVersion !== "1.14.4") throw new Error("Open Canvas synchronization has not been validated for this Obsidian version. The file was not changed.");
  if (views.length && (typeof Scope !== "function" || typeof app.keymap?.pushScope !== "function" || typeof app.keymap?.popScope !== "function")) {
    throw new Error("Canvas keyboard protection is unavailable in this runtime.");
  }
  const documents = new Set();
  for (const view of views) {
    let live;
    let rendered;
    try { live = view.getViewData?.(); rendered = JSON.stringify(view.canvas?.getData?.()); }
    catch { throw new Error("Canvas editor state could not be inspected safely."); }
    if (view.file !== file || view.getViewType?.() !== "canvas" || view.dirty !== false || view.saving !== false ||
      view.canvas?.dirty?.size !== 0 || view.canvas?.moved?.size !== 0 ||
      view.containerEl?.inert === true || !Object.isExtensible(view) ||
      typeof view.data !== "string" || typeof view.lastSavedData !== "string" ||
      !["getViewData", "setViewData", "loadFileInternal"].every((key) => typeof view[key] === "function") ||
      !canvasDocumentsEqual(before, view.data) || !canvasDocumentsEqual(before, view.lastSavedData) || !canvasDocumentsEqual(before, live) ||
      !canvasDocumentsEqual(before, rendered)) {
      throw new Error("Canvas editor has unsaved changes, is saving, or cannot be synchronized. Finish editing, wait for saving and prepare the patch again.");
    }
    if (typeof view.containerEl?.querySelector !== "function" || view.containerEl.querySelector('.canvas-node.is-editing, [contenteditable="true"].is-editing')) {
      throw new Error("Finish editing the Canvas card or connection label, wait for saving and prepare the patch again.");
    }
    const document = view.containerEl?.ownerDocument;
    if (!document?.body || !("inert" in document.body) || typeof document.addEventListener !== "function") {
      throw new Error("Canvas interaction protection is unavailable in this runtime.");
    }
    for (const key of ["getViewData", "setViewData", "loadFileInternal"]) {
      const descriptor = Object.getOwnPropertyDescriptor(view, key);
      if (descriptor && !descriptor.configurable) throw new Error("Canvas editor methods cannot be synchronized in this runtime.");
    }
    for (const key of ["data", "lastSavedData"]) {
      if (Object.getOwnPropertyDescriptor(view, key)?.writable !== true) throw new Error("Canvas save state cannot be synchronized in this runtime.");
    }
    documents.add(document);
  }
  const restores = [];
  const captured = [];
  const block = (event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  try {
    if (views.length) {
      const scope = new Scope();
      scope.register(null, null, () => false);
      app.keymap.pushScope(scope);
      restores.push(() => app.keymap.popScope(scope));
    }
    for (const document of documents) {
      const inert = document.body.inert;
      const focused = document.activeElement;
      document.body.inert = true;
      document.addEventListener("keydown", block, true);
      restores.push(() => {
        document.body.inert = inert; document.removeEventListener("keydown", block, true);
        if (!inert && focused?.isConnected && typeof focused.focus === "function" && document.activeElement === document.body) focused.focus();
      });
    }
    for (const view of views) {
      const get = view.getViewData;
      const set = view.setViewData;
      captured.push({ view, get, set, stagedContent: null, savedData: view.lastSavedData });
      for (const [key, fn] of [
        ["getViewData", () => view.lastSavedData],
        ["setViewData", () => {}],
        ["loadFileInternal", () => Promise.resolve()]
      ]) {
        const descriptor = Object.getOwnPropertyDescriptor(view, key);
        Object.defineProperty(view, key, { configurable: true, writable: true, value: fn });
        restores.push(() => { if (descriptor) Object.defineProperty(view, key, descriptor); else delete view[key]; });
      }
      // Recheck after installing the barrier, without invoking a save or reload.
      if (view.dirty !== false || view.saving !== false || view.canvas.dirty.size !== 0 || view.canvas.moved.size !== 0 ||
        !canvasDocumentsEqual(before, get.call(view)) || !canvasDocumentsEqual(before, JSON.stringify(view.canvas.getData()))) throw new Error("Canvas editor changed during preparation.");
    }
  } catch (error) {
    for (const restore of restores.reverse()) restore();
    throw error;
  }
  return {
    stage(content) {
      for (const entry of captured) {
        entry.stagedContent = content;
        try { entry.set.call(entry.view, content, false); }
        catch { throw new Error("Canvas editor could not accept the proposed document. The write was blocked."); }
        let serialized;
        let rendered;
        try { serialized = entry.get.call(entry.view); rendered = JSON.stringify(entry.view.canvas.getData()); }
        catch { throw new Error("Canvas editor could not serialize the proposed document. The write was blocked."); }
        if (!canvasDocumentsEqual(content, serialized) || !canvasDocumentsEqual(content, rendered)) throw new Error("Canvas editor did not preserve the proposed document. The write was blocked.");
        entry.stagedSerialized = serialized;
      }
    },
    finish(content) {
      const failed = [];
      try {
        for (const { view, get, set, stagedContent, stagedSerialized, savedData } of captured) {
          if (view.file === file) {
            // Restore the reviewed source only when the atomic write failed.
            if (stagedContent !== null && content !== stagedContent) {
              try { set.call(view, content, false); }
              catch { failed.push(view); }
            }
            view.data = content;
            let serialized = content === stagedContent ? stagedSerialized : savedData;
            if (!failed.includes(view)) {
              try {
                const current = get.call(view);
                if (!canvasDocumentsEqual(content, current) || !canvasDocumentsEqual(content, JSON.stringify(view.canvas.getData()))) throw new Error("Canvas editor changed during the atomic write.");
                serialized = current;
              } catch { failed.push(view); }
            }
            view.lastSavedData = serialized;
          }
        }
      } finally {
        for (const restore of restores.reverse()) restore();
        for (const view of failed) {
          // Do not allow a broken editor buffer to autosave over the unchanged
          // file. Recovery requires closing this view, not a hidden reload.
          view.containerEl.inert = true;
          view.getViewData = () => view.lastSavedData;
          view.loadFileInternal = () => Promise.resolve();
        }
      }
      if (failed.length) throw new Error("Canvas file was preserved, but its editor could not be restored. Close this Canvas tab and open it again before retrying.");
    }
  };
}

module.exports = {
  createCanvasWriteGuard,
  ChatView,
  createChatTimelineRenderer,
  decodeModelOptionValue,
  disposeChatTimelineRenderer,
  encodeModelOptionValue
};

function formatReasoningEffort(value) {
  if (!value) return "";
  if (value === "xhigh") return "X-high";
  return value[0].toUpperCase() + value.slice(1);
}

function encodeModelOptionValue(providerId, modelId, accountId) {
  if (!providerId || !modelId) {
    return "";
  }

  return JSON.stringify(accountId ? [providerId, modelId, accountId] : [providerId, modelId]);
}

function decodeModelOptionValue(value) {
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length >= 2) {
      return {
        providerId: typeof parsed[0] === "string" ? parsed[0] : "",
        modelId: typeof parsed[1] === "string" ? parsed[1] : "",
        accountId: typeof parsed[2] === "string" ? parsed[2] : undefined
      };
    }
  } catch {
    // Keep malformed UI values harmless.
  }

  return {
    providerId: "",
    modelId: ""
  };
}

function getProposalTitle(proposal) {
  if (proposal.applicationState === "applying") return "Applying note update";
  if (proposal.applicationState === "unavailable" && proposal.status === "accepted") return "Application state unavailable";
  if (proposal.status === "pending") {
    if (proposal.notePath?.toLowerCase().endsWith(".canvas")) return "Proposed Canvas update";
    if (proposal.kind === "frontmatter") {
      return "Proposed frontmatter update";
    }

    return "Proposed note update";
  }

  if (proposal.status === "accepted") {
    if (proposal.applicationAuthorizationSource === "automatic-tool-permission") {
      return "Applied automatically";
    }

    return proposal.applicationState === "applied" ? "Applied" : "Accepted";
  }

  if (proposal.status === "rolled-back") {
    return "Rolled back";
  }

  if (proposal.status === "rejected") {
    return "Rejected";
  }

  return "Proposed note update";
}

function isTextProposal(proposal) {
  return proposal?.kind !== "frontmatter";
}

function getProposalBeforeLabel(proposal) {
  return proposal.kind === "frontmatter" ? "Current frontmatter" : "Current";
}

function getProposalAfterLabel(proposal) {
  return proposal.kind === "frontmatter" ? "Proposed frontmatter" : "Proposed";
}

function formatProposalValue(value) {
  if (typeof value === "string") {
    return value;
  }

  return JSON.stringify(value, null, 2);
}

function hasProposalTextChanges(proposal) {
  return getProposalTextChanges(proposal).length > 0;
}

function getProposalTextChanges(proposal) {
  if (!Array.isArray(proposal.changes)) {
    return [];
  }

  return proposal.changes
    .map((change) => {
      if (!change || typeof change.before !== "string" || typeof change.after !== "string") {
        return null;
      }

      return {
        before: change.before,
        after: change.after,
        contextBefore: typeof change.contextBefore === "string" ? change.contextBefore : "",
        contextAfter: typeof change.contextAfter === "string" ? change.contextAfter : ""
      };
    })
    .filter(Boolean);
}

function getProposalChangeReviewText(change) {
  return {
    before: `${change.contextBefore}${change.before}${change.contextAfter}`,
    after: `${change.contextBefore}${change.after}${change.contextAfter}`
  };
}

function getProposalPreviewTextChanges(proposal) {
  const changes = getProposalTextChanges(proposal);
  if (changes.length > 0) {
    return changes;
  }

  return [{
    before: formatProposalValue(proposal.before),
    after: formatProposalValue(proposal.after),
    contextBefore: "",
    contextAfter: ""
  }];
}

function formatDiffLineNumber(value) {
  return Number.isFinite(value) ? String(value) : "";
}

function normalizeProposalNotePath(value) {
  return String(value ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function findProposalElement(timeline, proposalId) {
  if (!timeline || typeof proposalId !== "string") {
    return null;
  }

  return Array.from(timeline.querySelectorAll(".codriver-approval"))
    .find((element) => element.getAttribute("data-codriver-proposal-id") === proposalId) ?? null;
}

function projectPatchProposalItems(items) {
  const patchCalls = new Map();
  for (const entry of items) {
    if (entry.type === "tool-call" && entry.item.serverId === CODRIVER_VAULT_SERVER_ID &&
      entry.item.toolName === CODRIVER_VAULT_PATCH_NOTE_TOOL_NAME) patchCalls.set(entry.item.id, entry.item);
  }
  const paired = new Map();
  for (const entry of items) {
    if (entry.type !== "proposal") continue;
    const tool = patchCalls.get(entry.item.originToolCallId);
    if (tool && (!tool.patchProposalId || tool.patchProposalId === entry.item.id) && !paired.has(tool.id)) {
      paired.set(tool.id, entry);
    }
  }
  if (!paired.size) return items;
  return items.flatMap((entry) => {
    if (entry.type === "tool-call" && paired.has(entry.item.id)) {
      const proposal = paired.get(entry.item.id);
      return [{ ...proposal, toolCall: entry.item, item: { ...proposal.item, activityTurnId: entry.item.activityTurnId } }];
    }
    if (entry.type === "proposal" && paired.get(entry.item.originToolCallId) === entry) return [];
    return [entry];
  });
}

function getMcpToolCallIcon(call) {
  const writesNote = [
    CODRIVER_VAULT_CREATE_NOTE_TOOL_NAME,
    CODRIVER_VAULT_APPEND_NOTE_TOOL_NAME,
    CODRIVER_VAULT_PATCH_NOTE_TOOL_NAME
  ].includes(call.toolName);
  return call.serverId === CODRIVER_VAULT_SERVER_ID && writesNote ? "pencil" : "terminal";
}

function formatMarkdownCodeBlock(code, language) {
  let fenceLength = 3;
  for (const match of code.matchAll(/\x60+/g)) {
    fenceLength = Math.max(fenceLength, match[0].length + 1);
  }
  const fence = "`".repeat(fenceLength);
  const info = /^[^\x00-\x20\x60\x7f]+$/.test(language) ? language : "";
  const closingLineBreak = code && !code.endsWith("\n") ? "\n" : "";
  return `${fence}${info}\n${code}${closingLineBreak}${fence}`;
}

function shouldRenderMarkdownMessage(message) {
  return (
    message.role === "assistant" &&
    message.status !== "loading" &&
    typeof message.content === "string" &&
    message.content.length > 0
  );
}

function normalizeVisibleReasoningBlocks(blocks) {
  return Array.isArray(blocks)
    ? blocks.filter((block) => typeof block === "string" && block.length > 0)
    : [];
}

function removeRenderedElement(element) {
  if (element && typeof element.remove === "function") {
    element.remove();
  }
}

function isPrimaryClick(event) {
  return Boolean(event) && (typeof event.button !== "number" || event.button === 0);
}

function getInternalLinkTarget(link) {
  if (!link || typeof link.getAttribute !== "function") {
    return "";
  }

  const hasDataHref = typeof link.hasAttribute === "function" && link.hasAttribute("data-href");
  if (hasDataHref) {
    const dataHref = link.getAttribute("data-href");
    return isSafeInternalLinkTarget(dataHref) ? dataHref : "";
  }

  const href = link.getAttribute("href");
  return isSafeInternalLinkTarget(href) ? href : "";
}

function isSafeInternalLinkTarget(value) {
  if (typeof value !== "string" || value.trim().length === 0 || /[\u0000-\u001F\u007F]/.test(value)) {
    return false;
  }

  const trimmed = value.trim();
  return (
    !trimmed.startsWith("#") &&
    !trimmed.startsWith("//") &&
    !/^[A-Za-z][A-Za-z\d+.-]*:/.test(trimmed)
  );
}

function isNewLeafLinkEvent(event) {
  if (Keymap && typeof Keymap.isModEvent === "function") {
    try {
      return Boolean(Keymap.isModEvent(event));
    } catch {
      // Fall back to the standard platform modifier flags.
    }
  }

  return event?.ctrlKey === true || event?.metaKey === true;
}

function hasDraggedFiles(event) {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}

function getAttachmentIcon(attachment) {
  if (attachment.kind === "audio") {
    return "audio-lines";
  }

  if (attachment.kind === "image") {
    return "image";
  }

  if (attachment.extension === "pdf") {
    return "file-text";
  }

  if (attachment.extension === "docx") {
    return "file-type";
  }

  return "file";
}

function formatAttachmentMeta(attachment) {
  const size = formatBytes(attachment.size);
  if (attachment.status === "pending") {
    return `${size} - Reading...`;
  }

  if (attachment.status === "error") {
    return `${size} - ${attachment.error || "Unable to read file"}`;
  }

  if (attachment.status === "metadata") {
    return `${size} - Visible from session history. Reattach to use as context.`;
  }

  if (attachment.kind === "audio") {
    const destination = attachment.details?.destination || "Not configured";
    const authentication = attachment.details?.authenticationDisclosure || "";
    if (attachment.details?.processingStatus === "processing") {
      return `${size} - Processing audio with ${destination}...`;
    }
    if (attachment.details?.processingStatus === "complete") {
      const parts = [size, `${attachment.characterCount ?? 0} transcript characters`, destination];
      if (attachment.truncated) {
        parts.push("truncated");
      }
      return parts.join(" - ");
    }
    if (attachment.details?.configurationError) {
      return `${size} - ${attachment.details.configurationError}`;
    }
    return `${size} - Audio will be processed by ${destination} when you send this message.${authentication ? ` ${authentication}.` : ""}`;
  }

  if (attachment.kind === "image") {
    return `${size} - image`;
  }

  const parts = [size, `${attachment.characterCount ?? 0} characters`];
  if (attachment.details?.pageCount) {
    parts.push(`${attachment.details.pageCount} pages`);
  }
  if (attachment.truncated) {
    parts.push("truncated");
  }

  return parts.join(" - ");
}

function isActivityPreview(message) {
  return ["loading", "streaming"].includes(message.status) && Boolean(message.activityCommentaryPreview?.text);
}

function shouldRenderActivityAnswer(message) {
  if (message.status !== "loading") return true;
  return Boolean(message.content || message.reasoningBlocks?.length || message.maxToolsWarning ||
    message.mcpLimitWarning || message.contextBudgetWarning || message.requestStatusText ||
    (!isActivityPreview(message) && !message.webSearchActivity));
}

function formatTokenValue(value, fallbackEstimate = null, incomplete = false) {
  if (Number.isFinite(value)) {
    return incomplete ? `\u2265${formatNumber(value)}` : formatNumber(value);
  }

  if (Number.isFinite(fallbackEstimate) && fallbackEstimate > 0) {
    return `~${formatNumber(fallbackEstimate)}`;
  }

  return "n/a";
}

function formatReportedUsage(value, incomplete = false) {
  if (!Number.isFinite(value)) {
    return incomplete ? "Not reported (incomplete)" : "Not reported";
  }
  return incomplete ? `${formatNumber(value)} (incomplete)` : formatNumber(value);
}

function formatContextBudgetValue(characters) {
  const value = Number(characters);
  if (!Number.isFinite(value) || value <= 0) {
    return "Unlimited";
  }

  return `${formatNumber(value)} chars / ~${formatNumber(Math.ceil(value / 4))} tokens`;
}

function formatNumber(value) {
  if (!Number.isFinite(value)) {
    return "0";
  }

  return Math.round(value).toLocaleString();
}

function formatContextWarningOutcome(outcome) {
  const labels = {
    "waiting-for-decision": "Waiting for decision",
    "continued-once": "Continued once",
    "continued-for-session": "Continued for this request",
    "suppressed-for-request": "Continued for this request",
    stopped: "Stopped",
    invalidated: "No longer available"
  };
  return labels[outcome] || String(outcome ?? "");
}

function getMcpToolCallStatusLabel(status) {
  if (status === "pending") {
    return "Waiting for approval";
  }

  if (status === "queued") {
    return "Queued";
  }

  if (status === "running") {
    return "Running";
  }

  if (status === "output-review") {
    return "Waiting for output review";
  }

  if (status === "complete") {
    return "Completed";
  }

  if (status === "rejected") {
    return "Rejected";
  }

  if (status === "cancelled") {
    return "Cancelled";
  }

  if (status === "error") {
    return "Error";
  }

  return "Tool call";
}

function formatMcpArgumentPreview(value, full) {
  if (full.length <= MCP_ARGUMENT_PREVIEW_LIMIT) return full;
  if (Array.isArray(value)) return "[...]";
  if (typeof value !== "string") return "{...}";

  let remaining = MCP_ARGUMENT_PREVIEW_LIMIT - '"..."'.length;
  let preview = "";
  for (const character of value) {
    remaining -= JSON.stringify(character).length - 2;
    if (remaining < 0) break;
    preview += character;
  }
  return JSON.stringify(`${preview}...`);
}

function getDeleteRecoveryStatusLabel(status) {
  if (status === "available") {
    return "Recovery available in this session";
  }
  if (status === "restoring") {
    return "Restoring note";
  }
  if (status === "restored") {
    return "Restored to original path";
  }
  return "Automatic recovery unavailable";
}

function getMcpToolApproveButtonLabel(toolCall) {
  if (toolCall?.toolName === CODRIVER_VAULT_CREATE_NOTE_TOOL_NAME) {
    return "Create note";
  }
  if (toolCall?.toolName === CODRIVER_VAULT_MOVE_FILE_TOOL_NAME) {
    return "Move file";
  }
  if (toolCall?.toolName === CODRIVER_VAULT_DELETE_NOTE_TOOL_NAME) {
    return "Move to trash";
  }
  if (toolCall?.toolName === CODRIVER_VAULT_TRANSCRIBE_AUDIO_TOOL_NAME) {
    return "Send audio";
  }
  return "Approve";
}

function readFiniteNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readNonNegativeNumber(value) {
  return Math.max(0, readFiniteNumber(value));
}

function readAnimationClockMilliseconds() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function isDetailedDiagnosticLogger(diagnostics) {
  if (!diagnostics || typeof diagnostics.debug !== "function") {
    return false;
  }
  if (typeof diagnostics.isEnabled === "function" && !diagnostics.isEnabled()) {
    return false;
  }
  return typeof diagnostics.getLogLevel !== "function" || diagnostics.getLogLevel() !== "errors";
}

function normalizeDiagnosticIdentifier(value) {
  const identifier = typeof value === "string" ? value.trim() : "";
  return /^[A-Za-z0-9._-]{1,160}$/.test(identifier) ? identifier : "";
}
