const { setIcon } = require("obsidian");

const WEB_SEARCH_LABELS = {
  "searching-web": "Searching the web...",
  "searched-web": "Searched the web",
  "opening-page": "Opening a page...",
  "opened-page": "Opened a page",
  "searching-page": "Searching on a page...",
  "searched-page": "Searched a page",
  "web-research": "Web research"
};

function updateWebSearchActivity(container, message, row, before) {
  const text = getWebSearchActivityLabel(message);
  if (!text) {
    row?.element.remove();
    return null;
  }
  if (!row) {
    const element = container.createDiv({ cls: "codriver-web-search-activity", attr: { role: "status" } });
    setIcon(element.createSpan({ attr: { "aria-hidden": "true" } }), "globe");
    const label = element.createSpan({ cls: "codriver-web-search-activity-label" });
    row = { element, label };
    if (before) container.insertBefore(element, before);
  }
  const busy = ["searching-web", "opening-page", "searching-page"].includes(message.webSearchActivity) &&
    ["loading", "streaming"].includes(message.status);
  if (busy) {
    row.element.addClass("is-running");
    row.label.addClass("codriver-thinking-shimmer");
  } else {
    row.element.removeClass("is-running");
    row.label.removeClass("codriver-thinking-shimmer");
  }
  if (row.label.textContent !== text) row.label.textContent = text;
  return row;
}

function getWebSearchActivityLabel(message) {
  if (message.role !== "assistant") return "";
  if (message.status === "complete" && message.webSearch?.searched === true) {
    const { pagesOpened } = message.webSearch;
    return pagesOpened > 0 ? `Searched the web \u00B7 ${pagesOpened} ${pagesOpened === 1 ? "page" : "pages"} opened` : "Searched the web";
  }
  if (message.status === "complete" && message.webSearchIntermediate === true) return WEB_SEARCH_LABELS["searched-web"];
  if ((message.status === "loading" || message.status === "streaming") &&
      Object.hasOwn(WEB_SEARCH_LABELS, message.webSearchActivity)) return WEB_SEARCH_LABELS[message.webSearchActivity];
  return "";
}

function renderWebSearchCitations(container, text, citations) {
  if (!citations.length) return;
  const sources = new Map();
  for (const { url, title } of citations) {
    if (!sources.has(url)) sources.set(url, { url, title, index: sources.size + 1 });
  }
  const linked = new Set([...container.querySelectorAll("a[href]")].map((anchor) => anchor.href));
  const walker = container.ownerDocument.createTreeWalker(container, 4); // NodeFilter.SHOW_TEXT
  const nodes = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement.closest("a, code, pre, button, .math")) nodes.push(node);
  }
  const matches = new Map();
  for (const { start, end, url } of citations) {
    const suffixStart = Math.max(start, end - 80);
    const suffix = text.slice(suffixStart, end).trimEnd();
    if (suffix.length < 3 || text.indexOf(suffix) !== suffixStart || text.indexOf(suffix, suffixStart + 1) >= 0) continue;
    // Markdown can change a passage or split it across nodes. Only place a citation at an unambiguous match.
    let match = null;
    for (const node of nodes) {
      const index = node.data.indexOf(suffix);
      if (index < 0) continue;
      if (match || node.data.indexOf(suffix, index + 1) >= 0) {
        match = null;
        break;
      }
      match = { node, offset: index + suffix.length };
    }
    if (!match) continue;
    const placements = matches.get(match.node) ?? [];
    if (!placements.some((placement) => placement.offset === match.offset && placement.url === url)) {
      placements.push({ offset: match.offset, url });
      matches.set(match.node, placements);
    }
  }
  for (const [node, placements] of matches) {
    placements.sort((left, right) => right.offset - left.offset || sources.get(right.url).index - sources.get(left.url).index);
    for (const { offset, url } of placements) {
      const tail = node.splitText(offset);
      tail.parentNode.insertBefore(createCitation(container.ownerDocument, sources.get(url)), tail);
      linked.add(url);
    }
  }
  const unplaced = [...sources.values()].filter(({ url }) => !linked.has(url));
  if (unplaced.length) {
    const fallback = container.createDiv({ cls: "codriver-web-search-unplaced", attr: { "aria-label": "Answer citations" } });
    for (const source of unplaced) fallback.appendChild(createCitation(container.ownerDocument, source));
  }
  const disclosure = container.createEl("details", { cls: "codriver-web-search-sources" });
  disclosure.createEl("summary", { text: "Sources" });
  const list = disclosure.createEl("ol");
  for (const { index, title, url } of sources.values()) {
    const link = list.createEl("li").createEl("a", {
      attr: { href: url, target: "_blank", rel: "noopener noreferrer" }
    });
    link.createSpan({ cls: "codriver-web-search-source-index", text: String(index), attr: { "aria-hidden": "true" } });
    const label = link.createSpan();
    label.createSpan({ cls: "codriver-web-search-source-title", text: title });
    label.createSpan({ cls: "codriver-web-search-source-domain", text: new URL(url).hostname });
  }
}

function createCitation(document, source) {
  const anchor = document.createElement("a");
  anchor.className = "codriver-web-search-citation";
  anchor.href = source.url;
  anchor.target = "_blank";
  anchor.rel = "noopener noreferrer";
  anchor.title = source.title;
  anchor.textContent = String(source.index);
  anchor.setAttribute("aria-label", `Source ${source.index}: ${source.title}`);
  return anchor;
}

module.exports = { updateWebSearchActivity, renderWebSearchCitations };
