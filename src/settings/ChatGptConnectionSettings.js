const { Modal, Setting, setIcon } = require("obsidian");
const { ChatGptConnectionError } = require("../providers/chatgpt/ChatGptOAuth");
const { CHATGPT_USAGE_URL } = require("../providers/chatgpt/ChatGptResponsesProvider");
const { bindModelPicker } = require("../views/ModelPickerPopover");

const CHATGPT_CONNECTIONS_URL = "https://chatgpt.com/settings/apps";

class ChatGptConnectionSettings {
  constructor(owner, service) {
    this.owner = owner;
    this.service = service;
    this.status = "";
    this.notice = null;
    this.operation = null;
    this.disposed = false;
    this.changed = false;
  }

  dispose() {
    this.disposed = true;
    this.operation?.abort();
    this.internetAccessModal?.close();
  }

  render(container) {
    this.internetAccessToggle = null;
    const view = this.service?.getView() ?? { available: false };
    const account = view.accounts?.find((entry) => entry.id === view.accountId);
    const connected = account?.status === "plan";
    const identityOnly = account?.status === "identity";
    const cleanup = account?.status === "cleanup";
    const busy = Boolean(this.operation);
    const summary = new Setting(container).setName("ChatGPT account").setDesc(busy ? "Working..." :
      !view.available ? (view.problem || "Unavailable on this device.") : connected ? "Connected" :
        identityOnly ? "Plan usage off" : cleanup ? "Local credential cleanup required" : "Not connected");
    if (!view.available) {
      summary.addButton((button) => button.setButtonText("Sign in with ChatGPT").setDisabled(true));
      return;
    }
    if (view.accounts.length) {
      summary.addDropdown((dropdown) => {
        for (const entry of view.accounts) {
          const label = entry.email || "ChatGPT account";
          const hasDuplicateLabel = view.accounts.filter((item) => item.email === entry.email).length > 1;
          dropdown.addOption(entry.id, hasDuplicateLabel ? `${label} (${entry.id.slice(0, 8)})` : label);
        }
        dropdown.setValue(view.accountId).setDisabled(busy).onChange((id) => this.run(async (signal) => {
          await this.service.selectAccount(id, signal);
          const next = this.service.getView();
          if (next.accounts.find((entry) => entry.id === id)?.status === "plan") await this.service.loadModels(signal);
        }));
      });
    }
    if (busy) {
      summary.addButton((button) => button.setButtonText("Cancel").onClick(() => this.operation?.abort()));
    } else if (connected || cleanup) {
      summary.addButton((button) => button.setButtonText(cleanup ? "Retry disconnect" : "Disconnect").onClick(() => this.disconnect(view.accountId)));
      if (connected && this.needsReconnect) summary.addButton((button) => button.setButtonText("Reconnect").onClick(() => this.showNotice(view.accountId, false)));
    } else {
      summary.addButton((button) => button.setCta().setButtonText(identityOnly ? "Enable ChatGPT plan" : "Sign in with ChatGPT")
        .onClick(() => this.showNotice(view.accountId, identityOnly)));
      if (identityOnly) summary.addButton((button) => button.setButtonText("Disconnect").onClick(() => this.disconnect(view.accountId)));
    }
    if (account && !busy) {
      new Setting(container).addButton((button) => button.setButtonText("Add another account").onClick(() => this.showNotice("", false)));
    }
    if (this.notice && !busy) this.renderNotice(container);
    if (connected) {
      this.renderModels(container, view, busy);
      this.renderInternetAccess(container, view, busy);
    }
    if (this.status) {
      container.createDiv({ cls: "codriver-setting-status", text: this.status, attr: { role: "status" } });
    }
    if (this.showUsage) this.renderLink(container, "Manage usage", CHATGPT_USAGE_URL);
    if (this.showConnections) this.renderLink(container, "Manage connections in ChatGPT", CHATGPT_CONNECTIONS_URL);
  }

  renderNotice(container) {
    const setting = new Setting(container).setName("Use your ChatGPT account")
      .setDesc("This connection uses your ChatGPT plan's recurring usage limits.");
    const privacy = setting.descEl.createEl("details");
    privacy.createEl("summary", { text: "Privacy details" });
    privacy.createDiv({ text: "OpenAI verifies your account and asks for permission to use your plan in the browser. CoDriver keeps verified account details and credentials in protected local Obsidian storage. Requests using your plan send the included conversation, attached files or extracted text, explicitly linked note text, and any permitted tool results to OpenAI. Automatic skill selection uses a separate plan request with your message and eligible skill names and descriptions. When enabled, Voice input and audio transcription send recordings to their separately selected providers. You can disconnect at any time." });
    this.renderLink(privacy.createDiv(), "OpenAI Privacy Policy", "https://openai.com/policies/privacy-policy/");
    setting.addButton((button) => button.setCta().setButtonText("Continue in browser").onClick(() => {
      const notice = this.notice;
      return this.run(async (signal) => {
        const signedIn = await this.service.signIn({ ...notice, signal });
        if (signedIn.planEnabled) await this.service.loadModels(signal);
      });
    })).addButton((button) => button.setButtonText("Cancel").onClick(() => {
      this.notice = null;
      this.owner.render();
    }));
  }

  renderModels(container, view, busy) {
    const selected = view.models.find((model) => model.slug === view.model);
    const setting = new Setting(container).setName("ChatGPT model");
    if (view.catalogLoaded && !view.models.length) setting.setDesc("No eligible models were returned.");
    else if (view.catalogLoaded && view.model && !selected) setting.setDesc("The selected model is no longer available.");
    const trigger = setting.controlEl.createEl("button", {
      cls: "codriver-model-select-trigger",
      text: selected?.name ?? "Choose model",
      attr: { type: "button", "aria-label": "Select ChatGPT model" }
    });
    trigger.disabled = busy || !view.models.length;
    bindModelPicker(this.owner, trigger, {
      label: "Select ChatGPT model", compact: true, selectedValue: selected?.slug,
      groups: [{ label: "", models: view.models.map(({ slug, name }) => ({ label: name, model: `${name} ${slug}`, value: slug })) }],
      onChoose: (slug) => this.run((signal) => this.service.selectModel(view.accountId, slug, signal))
    });
    const reloadLabel = view.catalogLoaded ? "Reload models" : "Load models";
    const reload = setting.controlEl.createEl("button", {
      cls: "codriver-chatgpt-model-reload",
      attr: { type: "button", "aria-label": reloadLabel, title: reloadLabel }
    });
    setIcon(reload, "rotate-cw");
    reload.disabled = busy;
    reload.addEventListener("click", () => this.run((signal) => this.service.loadModels(signal)));
  }

  renderInternetAccess(container, view, busy) {
    new Setting(container).setName("Internet access").setDesc("Let ChatGPT search the live web when needed.")
      .addToggle((toggle) => {
        this.internetAccessToggle = toggle.toggleEl;
        toggle.toggleEl.setAttribute("aria-label", "Internet access");
        toggle.setValue(view.internetAccess === true).setDisabled(busy).onChange((enabled) => {
          const save = async () => {
            await this.run((signal) => this.service.setInternetAccess(
              view.accountId, view.internetAccessRevision, enabled, signal
            ));
            if (!this.disposed) this.internetAccessToggle?.focus();
          };
          if (!enabled) return save();
          toggle.setValue(false);
          if (this.internetAccessModal || this.disposed) return;
          this.internetAccessModal = new InternetAccessConsentModal(this.owner.app, toggle.toggleEl, (accepted) => {
            this.internetAccessModal = null;
            if (accepted && !this.disposed) void save();
          });
          this.internetAccessModal.open();
        });
      });
  }

  showNotice(accountId, reconsent) {
    this.notice = { accountId, reconsent };
    this.owner.render();
  }

  disconnect(accountId) {
    return this.run(async (signal) => {
      const { revoked } = await this.service.disconnect(accountId, signal);
      this.status = revoked ? "Disconnected." : "Disconnected locally. OpenAI revocation could not be confirmed.";
      this.showConnections = !revoked;
    });
  }

  async run(action) {
    if (this.operation || this.disposed) return;
    const controller = new AbortController();
    this.operation = controller;
    this.changed = true;
    this.status = "";
    this.showUsage = false;
    this.showConnections = false;
    this.needsReconnect = false;
    this.notice = null;
    this.owner.render();
    try { await action(controller.signal); }
    catch (error) {
      this.status = error instanceof ChatGptConnectionError ? error.message : "ChatGPT connection action failed.";
      this.showUsage = error instanceof ChatGptConnectionError && error.code === "limit";
      this.needsReconnect = error instanceof ChatGptConnectionError && error.code === "account";
    } finally {
      this.operation = null;
      if (!this.disposed) this.owner.render();
    }
  }

  renderLink(container, text, href) {
    container.createEl("a", { text, attr: { href, target: "_blank", rel: "noopener noreferrer" } });
  }
}

class InternetAccessConsentModal extends Modal {
  constructor(app, trigger, finish) {
    super(app);
    this.trigger = trigger;
    this.finish = finish;
    this.accepted = false;
  }

  onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("codriver-internet-consent");
    const heading = this.contentEl.createEl("h2");
    setIcon(heading.createSpan({ attr: { "aria-hidden": "true" } }), "globe");
    heading.createSpan({ text: "Enable Internet access?" });
    this.contentEl.createEl("p", { text: "When ChatGPT searches the web, it may include information from your conversation, Obsidian vault, attachments, or tool results in the search query." });
    this.contentEl.createEl("p", { text: "You can turn Internet access off in this account's settings at any time." });
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((button) => button.setCta().setButtonText("Enable Internet access").onClick(() => {
        this.accepted = true;
        this.close();
      }));
  }

  onClose() {
    this.trigger?.focus();
    this.finish(this.accepted);
  }
}

module.exports = { ChatGptConnectionSettings, CHATGPT_CONNECTIONS_URL };
