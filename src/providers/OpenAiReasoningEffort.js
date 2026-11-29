const GPT_EFFORT = Object.freeze(["low", "medium", "high", "xhigh", "max"]);
const GPT_OPTIONAL_EFFORT = Object.freeze(["none", ...GPT_EFFORT]);
const GPT_5_4_EFFORT = Object.freeze(["none", "low", "medium", "high", "xhigh"]);
const GPT_5_EFFORT = Object.freeze(["minimal", "low", "medium", "high"]);
const OFFICIAL_EFFORT = new Map([
  ["gpt-6.2-astra", GPT_EFFORT],
  ["gpt-6.2-sol", GPT_EFFORT],
  ["gpt-6.1-terra", GPT_OPTIONAL_EFFORT],
  ["gpt-6.1-sol", GPT_EFFORT],
  ["gpt-6-astra", GPT_EFFORT],
  ["gpt-6-sol", GPT_OPTIONAL_EFFORT],
  ["gpt-6-luna", GPT_OPTIONAL_EFFORT],
  ["gpt-5.5", GPT_5_4_EFFORT],
  ["gpt-5.5-2026-04-23", GPT_5_4_EFFORT],
  ["gpt-5.4", GPT_5_4_EFFORT],
  ["gpt-5.4-2026-03-05", GPT_5_4_EFFORT],
  ["gpt-5", GPT_5_EFFORT],
  ["gpt-5-mini", GPT_5_EFFORT],
  ["gpt-5-nano", GPT_5_EFFORT]
]);

function getOpenAiReasoningEffortOptions(model) {
  return OFFICIAL_EFFORT.get(model) ?? [];
}

module.exports = { getOpenAiReasoningEffortOptions };
