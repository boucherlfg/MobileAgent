// Skills are named instructions the agent can save and load again in any chat.
// They live in this browser, or in the chat repository's .agent/skills folder.

import { readRepoSkill } from "./tools.js";

const KEY = "mobileagent.skills";

export function loadSkills() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY));
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function store(skills) {
  localStorage.setItem(KEY, JSON.stringify(skills));
}

export function deleteSkill(name) {
  store(loadSkills().filter((s) => s.name !== name));
}

const string = (description) => ({ type: "string", description });
const schema = (properties) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});

/** confirm({title, message, detail}) resolves to true if the user approves. */
export function skillTools(confirm) {
  return [
    {
      name: "use_skill",
      description: "Load the instructions of a saved skill.",
      schema: schema({ name: string("Skill name.") }),
      async run({ name }) {
        const skills = loadSkills();
        const skill = skills.find((s) => s.name === name);
        if (skill) return skill.instructions;
        throw new Error(`No skill named "${name}". Saved skills: ${skills.map((s) => s.name).join(", ") || "none"}.`);
      },
    },
    {
      name: "save_skill",
      description: "Create a skill, or replace the one with the same name, for use in later chats. " +
        "Only do this when the user asks.",
      schema: schema({
        name: string("Short name: lowercase letters, digits and hyphens."),
        description: string("One line saying when to use the skill."),
        instructions: string("Complete instructions, understandable without this chat."),
      }),
      async run({ name, description, instructions }, signal) {
        if (!/^[a-z0-9-]{1,50}$/.test(name)) throw new Error("Use only lowercase letters, digits and hyphens in the name.");
        const exists = loadSkills().some((s) => s.name === name);
        const approved = await confirm({
          title: exists ? `Replace the skill "${name}"?` : `Save the skill "${name}"?`,
          message: description,
          detail: instructions,
        });
        signal.throwIfAborted();
        if (!approved) throw new Error("The user rejected this skill.");
        store([...loadSkills().filter((s) => s.name !== name), {
          name, description: description.replace(/\s+/g, " ").slice(0, 200), instructions,
        }]);
        return `Saved the skill "${name}".`;
      },
    },
  ];
}
