const { Modal, Notice } = require("obsidian");
const { isReleaseNotesEligible, normalizeReleaseNotesVersion } = require("../settings/ReleaseNotesSettings");

const MAX_RESPONSE_BYTES = 128 * 1024;
const MAX_BODY_BYTES = 20000;

async function fetchReleaseNotes(version, signal, fetcher = fetch) {
  if (!normalizeReleaseNotesVersion(version)) throw new Error("Invalid version");
  const response = await fetcher(`https://api.github.com/repos/NikChallenger/codriver/releases/tags/${encodeURIComponent(version)}`, {
    headers: { Accept: "application/vnd.github+json" }, signal, redirect: "error", credentials: "omit"
  });
  if (response.status === 404) return { state: "unpublished" };
  if (!response.ok || !response.body || !response.body.getReader) throw new Error("Unavailable");
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) { void reader.cancel(); throw new Error("Response too large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (data.tag_name !== version || data.draft !== false || typeof data.body !== "string" || !data.body.trim()
      || new TextEncoder().encode(data.body).byteLength > MAX_BODY_BYTES) throw new Error("Invalid release");
  return { state: "success", body: data.body };
}

function renderBody(root, body, version) {
  let list = null;
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  if (lines[0] === `# CoDriver ${version}`) lines.shift();
  for (const line of lines) {
    const text = line.trim();
    if (!text) { list = null; continue; }
    const heading = /^(#{1,3})\s+(.+)$/.exec(text);
    if (text.startsWith("- ")) {
      list ??= root.createEl("ul");
      list.createEl("li", { text: text.slice(2) });
    } else {
      list = null;
      root.createEl(heading ? (heading[1].length < 3 ? "h3" : "h4") : "p", { text: heading ? heading[2] : text });
    }
  }
}

class ReleaseNotesModal extends Modal {
  constructor(app, version, onClosed, load = fetchReleaseNotes) {
    super(app); this.version = version; this.onClosed = onClosed; this.load = load; this.generation = 0; this.controller = null;
  }
  onOpen() {
    this.contentEl.addClass("codriver-release-notes-modal");
    this.contentEl.createEl("h2", { text: `What's new in CoDriver ${this.version}` });
    this.bodyEl = this.contentEl.createDiv({ attr: { "aria-live": "polite" } });
    const close = this.contentEl.createEl("button", { text: "Got it", cls: "mod-cta", attr: { type: "button" } });
    close.addEventListener("click", () => this.close()); close.focus();
    void this.reload();
  }
  async reload() {
    this.controller?.abort();
    const controller = new AbortController(); this.controller = controller;
    const generation = ++this.generation;
    this.bodyEl.empty(); this.bodyEl.createEl("p", { text: "Loading release notes..." });
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error("Timeout")); }, 15000);
    });
    try {
      const result = await Promise.race([this.load(this.version, controller.signal), timeout]);
      if (generation !== this.generation || controller.signal.aborted) return;
      this.bodyEl.empty();
      if (result.state === "success") renderBody(this.bodyEl, result.body, this.version);
      else this.showUnavailable("Release notes for this version are not published yet.");
    } catch {
      if (generation !== this.generation) return;
      this.bodyEl.empty(); this.showUnavailable("Release notes are unavailable. Check your connection and try again.");
    } finally { clearTimeout(timer); }
  }
  showUnavailable(message) {
    this.bodyEl.createEl("p", { text: message });
    const retry = this.bodyEl.createEl("button", { text: "Retry", attr: { type: "button" } });
    retry.addEventListener("click", () => { void this.reload(); });
  }
  onClose() { this.generation += 1; this.controller?.abort(); this.contentEl.empty(); this.onClosed(); }
}

class ReleaseNotes {
  constructor(app, { version, getAcknowledgedVersion, acknowledge, refresh, loadNotes = fetchReleaseNotes }) {
    this.app = app; this.version = version; this.getAcknowledgedVersion = getAcknowledgedVersion;
    this.acknowledge = acknowledge; this.refresh = refresh; this.loadNotes = loadNotes;
    this.pending = false; this.disposed = false; this.modal = null;
  }
  isEligible() { return !this.disposed && isReleaseNotesEligible(this.version, this.getAcknowledgedVersion()); }
  render(root, returnFocus = () => {}) {
    if (!this.isEligible()) return;
    const banner = root.createDiv({ cls: "codriver-release-notes-banner", attr: { role: "region", "aria-label": "CoDriver update" } });
    banner.createSpan({ text: `CoDriver ${this.version} is here` });
    const actions = banner.createDiv({ cls: "codriver-release-notes-actions" });
    const details = actions.createEl("button", { text: "What's new", attr: { type: "button" } });
    const dismiss = actions.createEl("button", { text: "Dismiss", cls: "codriver-release-notes-dismiss", attr: { type: "button", "aria-label": "Dismiss update banner" } });
    details.disabled = dismiss.disabled = this.pending;
    details.addEventListener("click", () => { void this.accept(true, returnFocus); });
    dismiss.addEventListener("click", () => { void this.accept(false, returnFocus); });
  }
  async accept(openNotes, returnFocus = () => {}) {
    if (!this.isEligible() || this.pending) return;
    if (openNotes && !this.modal) {
      this.modal = new ReleaseNotesModal(this.app, this.version, () => {
        this.modal = null; if (!this.disposed) returnFocus();
      }, this.loadNotes);
      this.modal.open();
    }
    this.pending = true; this.refresh();
    try { await this.acknowledge(this.version); }
    catch { if (!this.disposed) new Notice("Could not save release notes acknowledgement. Please try again."); }
    finally {
      this.pending = false;
      if (!this.disposed) { this.refresh(); if (!openNotes || !this.modal) returnFocus(); }
    }
  }
  dispose() { this.disposed = true; this.modal?.close(); }
}
module.exports = { ReleaseNotes, ReleaseNotesModal, fetchReleaseNotes, renderBody };
