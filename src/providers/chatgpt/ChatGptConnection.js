const {
  ChatGptConnectionError, assertActive, newAttempt, buildAuthorizeUrl, listenForAuthorization,
  requestOpenAi, verifyIdentity, isCredential, isClientId, isIdentityLabel, parsePlanGrant,
  ISSUER, RESOURCE, TOKEN_URL, DISCOVERY_URL, JWKS_URL, REVOCATION_URL, MODELS_URL
} = require("./ChatGptOAuth");

const STORAGE_KEY = "codriver-chatgpt-connection-v1";
const MAX_ACCOUNTS = 20;
const MAX_STORAGE_CHARS = 2 * 1024 * 1024;
const EXPIRED_REFRESH_CODES = new Set([
  "invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"
]);

class ChatGptConnection {
  constructor({ storage, getRuntimeProblem, withLock, openBrowser, onChange, request = requestOpenAi, listen = listenForAuthorization,
    now = () => Math.floor(Date.now() / 1000), id = () => require("crypto").randomUUID() }) {
    Object.assign(this, { storage, getRuntimeProblem, withLock, openBrowser, onChange, request, listen, now, id });
    this.catalog = null;
    this.pending = null;
    this.cleanupPending = new Set();
  }

  getAvailabilityProblem() {
    return this.getRuntimeProblem() || (typeof this.storage?.getSecret === "function" && typeof this.storage?.setSecret === "function"
      ? "" : "Obsidian Secret Storage is unavailable for this vault.");
  }

  getView() {
    const problem = this.getAvailabilityProblem();
    const view = { available: !problem, accounts: [], accountId: "", models: [], model: "", catalogLoaded: false, problem };
    if (problem) return view;
    try {
      const record = this.read();
      const active = record.accounts.find((account) => account.id === record.activeId);
      const catalogLoaded = this.isCurrentCatalog(active);
      return {
        ...view,
        accounts: record.accounts.map(({ id, email, session }) => ({
          id, email, status: this.cleanupPending.has(id) ? "cleanup" : session?.mode ?? "disconnected"
        })),
        accountId: active?.id ?? "",
        model: active?.model ?? "",
        internetAccess: active?.session?.mode === "plan" && active.internetAccess?.enabled === true,
        internetAccessRevision: active?.internetAccess?.revision ?? "",
        catalogLoaded,
        models: catalogLoaded ? this.catalog.models.map((model) => ({ ...model })) : []
      };
    } catch (error) {
      return { ...view, available: false, problem: safeError(error).message };
    }
  }

  read() {
    try {
      const text = this.storage.getSecret(STORAGE_KEY);
      if (text === null || text === "") return { version: 1, hostId: "", activeId: "", accounts: [] };
      if (typeof text !== "string" || text.length > MAX_STORAGE_CHARS) throw new Error();
      const record = JSON.parse(text);
      if (record?.version !== 1 || !/^urn:uuid:[0-9a-f-]{36}$/i.test(record.hostId) ||
        !Array.isArray(record.accounts) || record.accounts.length > MAX_ACCOUNTS || !record.accounts.every(validAccount) ||
        new Set(record.accounts.map((account) => account.id)).size !== record.accounts.length ||
        new Set(record.accounts.map((account) => account.clientId)).size !== record.accounts.length ||
        (record.activeId !== "" && !record.accounts.some((account) => account.id === record.activeId))) throw new Error();
      return record;
    } catch { throw new ChatGptConnectionError("storage"); }
  }

  write(record) {
    if (this.getAvailabilityProblem()) throw new ChatGptConnectionError("storage");
    try {
      const text = JSON.stringify(record);
      if (text.length > MAX_STORAGE_CHARS) throw new Error();
      this.storage.setSecret(STORAGE_KEY, text);
      if (this.storage.getSecret(STORAGE_KEY) !== text) throw new Error();
    } catch { throw new ChatGptConnectionError("storage"); }
  }

  async run(signal, action, changeKind) {
    if (this.getAvailabilityProblem()) {
      throw new ChatGptConnectionError("unavailable");
    }
    if (this.pending) throw new ChatGptConnectionError("busy");
    const controller = new AbortController();
    const abort = () => controller.abort();
    this.pending = controller;
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
      return await this.withLock(STORAGE_KEY, async () => {
        assertActive(controller.signal);
        return action(controller.signal);
      });
    } catch (error) {
      if (controller.signal.aborted) throw new ChatGptConnectionError("cancelled");
      throw safeError(error);
    } finally {
      this.pending = null;
      signal?.removeEventListener("abort", abort);
      try { this.onChange?.(changeKind); } catch { /* Rendering cannot change the connection result. */ }
    }
  }

  cancel() { this.pending?.abort(); }

  async interruptActiveRequest() {
    const request = this.inference ?? this.catalogLoad;
    if (request) {
      this.cancel();
      await request.catch(() => {});
    }
  }

  async signIn({ accountId = "", reconsent = false, signal } = {}) {
    await this.interruptActiveRequest();
    return this.run(signal, async (currentSignal) => {
      const record = this.read();
      const account = accountId ? findAccount(record, accountId) : null;
      if (account && this.cleanupPending.has(account.id)) throw new ChatGptConnectionError("storage");
      if (!account && record.accounts.length >= MAX_ACCOUNTS) throw new ChatGptConnectionError("account");
      if (!record.hostId) {
        record.hostId = `urn:uuid:${this.id()}`;
        this.write(record);
      }
      const attempt = newAttempt();
      const listener = await this.listen(attempt.state, currentSignal);
      try {
        assertActive(currentSignal);
        const url = buildAuthorizeUrl({ account, hostId: record.hostId, attempt, redirectUri: listener.redirectUri, reconsent });
        try { await this.openBrowser(url); } catch { throw new ChatGptConnectionError("browser"); }
        const result = await listener.result;
        assertActive(currentSignal);
        const clientId = result.clientId ?? account?.clientId;
        if (!isClientId(clientId) || (account && clientId !== account.clientId) ||
          record.accounts.some((entry) => entry !== account && entry.clientId === clientId)) throw new ChatGptConnectionError("callback");
        const exchange = await this.request(TOKEN_URL, { signal: currentSignal, body: {
          grant_type: "authorization_code", client_id: clientId, code: result.code,
          code_verifier: attempt.verifier, redirect_uri: listener.redirectUri, resource: RESOURCE
        } });
        if (exchange.status !== 200) throw new ChatGptConnectionError("exchange");
        const jwks = await this.request(JWKS_URL, { signal: currentSignal });
        if (jwks.status !== 200) throw new ChatGptConnectionError("identity");
        const identity = verifyIdentity(exchange.json?.id_token, jwks.json, clientId, attempt.nonce, this.now(), exchange.json?.access_token);
        if (account && account.subject !== identity.subject) throw new ChatGptConnectionError("identity");
        const session = parsePlanGrant(exchange.json, this.now());
        const internetAccess = account?.session?.mode === "plan" && session.mode === "plan" ? account.internetAccess : undefined;
        const connected = { id: account?.id ?? this.id(), clientId, ...identity, model: account?.model ?? "", internetAccess, session: {
          ...session,
          ...(session.mode === "plan" ? { generation: this.id() } : {})
        } };
        assertActive(currentSignal);
        if (account) record.accounts[record.accounts.indexOf(account)] = connected;
        else record.accounts.push(connected);
        record.activeId = connected.id;
        this.write(record);
        this.catalog = null;
        return { planEnabled: session.mode === "plan" };
      } finally { listener.close(); }
    });
  }

  async selectAccount(accountId, signal) {
    await this.interruptActiveRequest();
    return this.run(signal, () => {
      const record = this.read();
      findAccount(record, accountId);
      record.activeId = accountId;
      this.write(record);
      this.catalog = null;
    });
  }

  async loadModels(signal, expectedAccountId = "") {
    if (this.pending) throw new ChatGptConnectionError("busy");
    const load = this.run(signal, async (currentSignal) => {
      const record = this.read();
      if (expectedAccountId && record.activeId !== expectedAccountId) throw new ChatGptConnectionError("account");
      this.catalog = null;
      const account = findAccount(record, record.activeId);
      if (this.cleanupPending.has(account.id)) throw new ChatGptConnectionError("storage");
      if (account.session?.mode !== "plan") throw new ChatGptConnectionError("consent");
      if (account.session.expiresAt - this.now() <= 60) await this.refresh(record, account, currentSignal);
      await this.fetchCatalog(account, currentSignal);
    }, "catalog");
    this.catalogLoad = load;
    try { return await load; }
    finally { if (this.catalogLoad === load) this.catalogLoad = null; }
  }

  async fetchCatalog(account, signal) {
    assertActive(signal);
    const result = await this.request(MODELS_URL, { signal, accessToken: account.session.accessToken });
    assertActive(signal);
    if (errorCode(result.json) === "subscription_sharing_usage_limit_exceeded") throw new ChatGptConnectionError("limit");
    if (result.status === 403) throw new ChatGptConnectionError("ineligible");
    if (result.status === 401) throw new ChatGptConnectionError("account");
    if (result.status !== 200 || !Array.isArray(result.json?.models)) throw new ChatGptConnectionError("catalog");
    const models = new Map();
    for (const model of result.json.models) {
      if (model?.visibility !== "list") continue;
      const { slug, display_name: name } = model;
      if (!isCredential(slug, 200) || !isIdentityLabel(name, 200) || !name.trim()) continue;
      if (!models.has(slug)) models.set(slug, { slug, name });
    }
    this.catalog = { accountId: account.id, generation: account.session.generation, models: [...models.values()] };
  }

  async runInference(selection, request, send) {
    if (this.inference) throw new ChatGptConnectionError("busy");
    const inference = this.run(request.signal, async (signal) => {
      const record = this.read();
      if (record.activeId !== selection.accountId) throw new ChatGptConnectionError("account");
      const account = findAccount(record, selection.accountId);
      if (this.cleanupPending.has(account.id)) throw new ChatGptConnectionError("storage");
      if (account.session?.mode !== "plan") throw new ChatGptConnectionError("consent");
      const internetAccessRevision = account.internetAccess?.revision ?? "";
      if (request.internetAccessRevision !== undefined && request.internetAccessRevision !== internetAccessRevision) {
        throw new ChatGptConnectionError("internet-changed");
      }
      request.onDiagnosticSecret?.(account.session.accessToken);
      request.onDiagnosticSecret?.(account.session.refreshToken);
      if (account.session.expiresAt - this.now() <= 60) await this.refresh(record, account, signal);
      if (!this.isCurrentCatalog(account)) await this.fetchCatalog(account, signal);
      if (!this.catalog.models.some((model) => model.slug === selection.model)) throw new ChatGptConnectionError("model");
      assertActive(signal);
      request.onDiagnosticSecret?.(account.session.accessToken);
      request.onDiagnosticSecret?.(account.session.refreshToken);
      const generation = account.session.generation;
      const accountModel = account.model;
      const response = await send(account.session.accessToken, signal);
      assertActive(signal);
      return { ...response, isCurrent: () => {
        if (signal.aborted || this.getAvailabilityProblem()) return false;
        try {
          const latest = this.read();
          const latestAccount = findAccount(latest, selection.accountId);
          return latest.activeId === selection.accountId && !this.cleanupPending.has(selection.accountId) &&
            latestAccount.session?.generation === generation && latestAccount.model === accountModel &&
            (latestAccount.internetAccess?.revision ?? "") === internetAccessRevision &&
            this.catalog?.accountId === selection.accountId && this.catalog.models.some((model) => model.slug === selection.model);
        } catch { return false; }
      } };
    });
    this.inference = inference;
    try { return await inference; }
    finally { if (this.inference === inference) this.inference = null; }
  }

  isCurrentCatalog(account) {
    return Boolean(this.catalog && account?.session?.mode === "plan" && !this.cleanupPending.has(account.id) && account.session.expiresAt > this.now() &&
      this.catalog.accountId === account.id && this.catalog.generation === account.session.generation);
  }

  async selectModel(accountId, slug, signal) {
    return this.run(signal, () => {
      const record = this.read();
      const account = findAccount(record, accountId);
      if (record.activeId !== accountId || !this.isCurrentCatalog(account) || !this.catalog.models.some((model) => model.slug === slug)) {
        throw new ChatGptConnectionError("catalog");
      }
      account.model = slug;
      this.write(record);
    });
  }

  async setInternetAccess(accountId, expectedRevision, enabled, signal) {
    if (this.getAvailabilityProblem()) throw new ChatGptConnectionError("unavailable");
    assertActive(signal);
    const matches = (record, account) => record.activeId === accountId && !this.cleanupPending.has(accountId) &&
      account.session?.mode === "plan" && (account.internetAccess?.revision ?? "") === expectedRevision;
    const initial = this.read();
    if (typeof enabled !== "boolean" || !matches(initial, findAccount(initial, accountId))) {
      throw new ChatGptConnectionError("internet-changed");
    }
    await this.interruptActiveRequest();
    return this.run(signal, () => {
      const record = this.read();
      const account = findAccount(record, accountId);
      if (!matches(record, account)) throw new ChatGptConnectionError("internet-changed");
      if ((account.internetAccess?.enabled === true) === enabled) return;
      account.internetAccess = { enabled, revision: this.id() };
      this.write(record);
    }, "internet-access");
  }

  async refresh(record, account, signal) {
    const result = await this.request(TOKEN_URL, { signal, body: {
      grant_type: "refresh_token", client_id: account.clientId, refresh_token: account.session.refreshToken, resource: RESOURCE
    } });
    // After rotation, save the replacement even if the caller cancelled while the response arrived.
    if (EXPIRED_REFRESH_CODES.has(errorCode(result.json))) {
      delete account.session;
      delete account.internetAccess;
      this.write(record);
      throw new ChatGptConnectionError("account");
    }
    if (result.status !== 200) throw new ChatGptConnectionError("refresh");
    const replacement = parsePlanGrant(result.json, this.now());
    account.session = replacement.mode === "plan" ? { ...replacement, generation: this.id() } : replacement;
    if (replacement.mode !== "plan") delete account.internetAccess;
    this.write(record);
    if (replacement.mode !== "plan") throw new ChatGptConnectionError("consent");
  }

  async disconnect(accountId, signal) {
    await this.interruptActiveRequest();
    return this.run(signal, async (currentSignal) => {
      const record = this.read();
      const account = findAccount(record, accountId);
      if (record.activeId !== accountId) throw new ChatGptConnectionError("account");
      const session = account.session;
      delete account.session;
      delete account.internetAccess;
      this.catalog = null;
      this.cleanupPending.add(accountId);
      try { this.write(record); }
      catch (error) {
        if (session?.refreshToken) await this.revoke(account.clientId, session.refreshToken, currentSignal);
        throw error;
      }
      this.cleanupPending.delete(accountId);
      if (!session?.refreshToken) return { revoked: true };
      return { revoked: await this.revoke(account.clientId, session.refreshToken, currentSignal) };
    });
  }

  async removeProvider(accountIds, signal) {
    await this.interruptActiveRequest();
    return this.run(signal, async (currentSignal) => {
      const record = this.read();
      const accounts = record.accounts;
      if (!accountIds.length || accountIds.length !== accounts.length ||
        accounts.some((account, index) => account.id !== accountIds[index])) throw new ChatGptConnectionError("account");
      this.write({ ...record, activeId: "", accounts: [] });
      this.catalog = null;
      this.cleanupPending.clear();

      const revocations = await Promise.all(accounts.filter((account) => account.session?.refreshToken)
        .map((account) => this.revoke(account.clientId, account.session.refreshToken, currentSignal)));
      return { revoked: revocations.every(Boolean) };
    });
  }

  async revoke(clientId, refreshToken, signal) {
    for (let attempt = 0; attempt < 2 && !signal.aborted; attempt += 1) {
      try {
        const discovery = await this.request(DISCOVERY_URL, { signal });
        if (discovery.status >= 500) throw new ChatGptConnectionError("network");
        if (discovery.status !== 200 || discovery.json?.issuer !== ISSUER || discovery.json?.revocation_endpoint !== REVOCATION_URL) return false;
        const result = await this.request(REVOCATION_URL, { signal, body: { token: refreshToken, token_type_hint: "refresh_token", client_id: clientId } });
        if (result.status < 500) return result.status === 200;
      } catch { /* Local tokens are already cleared. */ }
      if (!attempt && !signal.aborted) await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return false;
  }
}

function safeError(error) {
  return error instanceof ChatGptConnectionError ? error : new ChatGptConnectionError("network");
}

function errorCode(json) { return typeof json?.error === "string" ? json.error : json?.error?.code; }

function findAccount(record, id) {
  const account = record.accounts.find((entry) => entry.id === id);
  if (!account) throw new ChatGptConnectionError("account");
  return account;
}

function validAccount(account) {
  if (!account || !isCredential(account.id, 255) || !isClientId(account.clientId) || !isCredential(account.subject, 255) ||
    !isIdentityLabel(account.email, 254) || (account.model !== "" && !isCredential(account.model, 200)) ||
    (account.internetAccess !== undefined && (typeof account.internetAccess?.enabled !== "boolean" ||
      !isCredential(account.internetAccess.revision, 255)))) return false;
  const session = account.session;
  return session === undefined || (session?.mode === "identity" && (session.refreshToken === undefined || isCredential(session.refreshToken))) || (session?.mode === "plan" &&
    isCredential(session.accessToken) && isCredential(session.refreshToken) &&
    Number.isInteger(session.expiresAt) && isCredential(session.generation, 255));
}

module.exports = { ChatGptConnection };
