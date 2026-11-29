const MAX_CITATIONS = 40;
const MAX_SOURCE_TITLE = 200;
const MAX_SOURCE_URL = 2048;
const WEB_SEARCH_ACTIVITIES = new Set([
  "searching-web", "searched-web", "opening-page", "opened-page", "searching-page", "searched-page", "web-research"
]);

function normalizeWebSearch(value, content) {
  if (value?.searched !== true || typeof content !== "string") return undefined;
  const citations = [];
  const seen = new Set();
  const candidates = Array.isArray(value.citations) ? value.citations.slice(0, MAX_CITATIONS) : [];
  for (const candidate of candidates) {
    const { start, end, url, title } = candidate ?? {};
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || end <= start || end > content.length ||
      splitsSurrogatePair(content, start) || splitsSurrogatePair(content, end)) continue;
    const target = normalizeCitationUrl(url);
    const key = JSON.stringify([target, start, end]);
    if (!target || seen.has(key)) continue;
    seen.add(key);
    const label = typeof title === "string" ? title.slice(0, MAX_SOURCE_TITLE).replace(/[\x00-\x1F\x7F]/g, " ").trim() : "";
    citations.push({ start, end, url: target, title: label || new URL(target).hostname });
  }
  citations.sort((left, right) => left.end - right.end || left.start - right.start);
  const pagesOpened = value.pagesOpened;
  return {
    searched: true,
    ...(Number.isSafeInteger(pagesOpened) && pagesOpened > 0 ? { pagesOpened } : {}),
    citations
  };
}

function normalizeCitationUrl(value) {
  if (typeof value !== "string" || value.length > MAX_SOURCE_URL || !/^https?:\/\//i.test(value) ||
    /[\x00-\x20\x7F]/.test(value)) return "";
  try {
    const target = new URL(value);
    return target.hostname && !target.username && !target.password && target.href.length <= MAX_SOURCE_URL
      ? target.href : "";
  } catch {
    return "";
  }
}

function splitsSurrogatePair(text, index) {
  return /[\uD800-\uDBFF]/.test(text.charAt(index - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(index));
}

module.exports = { MAX_CITATIONS, WEB_SEARCH_ACTIVITIES, normalizeWebSearch };
