const canvas = require("./builtin/canvas");
const bases = require("./builtin/bases");
const { parseSkillMarkdown } = require("./SkillFileParser");

const BUILTIN_SKILLS = Object.freeze([Object.freeze({
  id: "obsidian-canvas",
  name: "obsidian-canvas",
  legacyId: "canvas",
  label: "Canvas",
  description: "Create or edit Obsidian Canvas (.canvas) diagrams, cards, groups and connections, including note and media cards.",
  ...canvas
}), Object.freeze({
  id: "obsidian-bases",
  name: "obsidian-bases",
  label: "Bases",
  description: "Draft and explain Obsidian Bases YAML configurations.",
  ...bases
})]);

function getBuiltinSkill(id) {
  return BUILTIN_SKILLS.find((skill) => skill.id === id) ?? null;
}

function getRenamedBuiltinSkill(legacyId) {
  return BUILTIN_SKILLS.find((skill) => skill.legacyId && skill.legacyId === legacyId) ?? null;
}

function getSkillSourceName(source) {
  try {
    return parseSkillMarkdown(source.content).metadata.name;
  } catch {
    return undefined;
  }
}

function findBuiltinSkillSource(builtin, sources, directory) {
  const findPath = (id) => sources.find((source) => source.skillPath === `${directory}/${id}/SKILL.md`);
  const findName = (id) => sources.find((source) => getSkillSourceName(source) === id);
  const current = findPath(builtin.id) ?? findName(builtin.id);
  // An existing canonical copy or override takes precedence when both names exist.
  if (current || !builtin.legacyId) return current;
  return findPath(builtin.legacyId) ?? findName(builtin.legacyId);
}

function bindBuiltinSkillSources(sources, directory) {
  const bindings = new Map();
  for (const builtin of BUILTIN_SKILLS) {
    const source = findBuiltinSkillSource(builtin, sources, directory);
    if (!source) continue;
    const isBuiltinPath = [builtin.id, builtin.legacyId].filter(Boolean)
      .some((id) => source.skillPath === `${directory}/${id}/SKILL.md`);
    if (bindings.has(source) && !isBuiltinPath) continue;
    const renamed = builtin.legacyId && getSkillSourceName(source) === builtin.legacyId;
    bindings.set(source, { builtinId: isBuiltinPath ? builtin.id : undefined,
      ...(renamed ? { renamedBuiltinSkillId: builtin.id } : {}) });
  }
  return sources.map((source) => ({ ...source, builtinId: undefined, ...bindings.get(source) }));
}

module.exports = { BUILTIN_SKILLS, getBuiltinSkill, getRenamedBuiltinSkill, findBuiltinSkillSource, bindBuiltinSkillSources };
