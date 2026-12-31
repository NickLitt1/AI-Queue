// Agent files: everything AI-Queue knows about one agent CLI, as data. agents/<name>.json here holds
// the built-in ones; a control repo adds its own in its agents/ folder (template/control-repo/agents).
// Adding an agent must never need code: if a new CLI doesn't fit, extend the file format instead.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BUILTIN_DIR = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "agents");
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
/** text: any CLI. The others are event streams lib/stream-format.mjs can turn into a detailed log. */
export const OUTPUTS = ["text", "claude-json", "grok-json"];
export const DEFAULT_AGENT = "claude";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string" && v !== "" && !v.includes("\0");
const isStrs = (v) => Array.isArray(v) && v.length > 0 && v.every(isStr);

/** Every problem with a parsed agent file, as sentences; [] = valid. */
export function agentProblems(def, { builtin = false } = {}) {
  const out = [];
  const bad = (cond, msg) => { if (cond) out.push(msg); };
  const keys = (o, where, allowed) => {
    for (const k of Object.keys(o)) bad(!allowed.includes(k), `unknown key ${where}${k} (known: ${allowed.join(", ")})`);
  };
  const regex = (v, where) => {
    if (v === undefined) return;
    if (!isStr(v)) return void out.push(`${where} must be a string (a regular expression)`);
    try {
      new RegExp(v, "i");
    } catch (e) {
      out.push(`${where}: ${e.message}`);
    }
  };
  const env = (v, where) => {
    if (v === undefined) return;
    bad(!isObj(v) || !Object.entries(v).every(([k, x]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof x === "string" && !x.includes("\0")),
      `${where} must be an object of string values`);
  };
  if (!isObj(def)) return ["must be a JSON object"];
  keys(def, "", ["label", "command", "prompt", "output", "env", "model", "resume", "noMcp", "noSkills", "plainToolShells", "login", "failures",
    ...(builtin ? ["impliedBy"] : [])]);
  bad(def.label !== undefined && !isStr(def.label), "label must be a string");
  bad(!isStrs(def.command), "command must be a list of strings: the program, then its arguments");
  bad(!["stdin", "file"].includes(def.prompt), 'prompt must be "stdin" or "file"');
  const hasFile = isStrs(def.command) && def.command.some((a) => a.includes("{prompt_file}"));
  bad(def.prompt === "file" && !hasFile, 'prompt is "file", so command needs {prompt_file} where the path goes');
  bad(def.prompt === "stdin" && hasFile, 'command has {prompt_file}, so prompt must be "file"');
  bad(!OUTPUTS.includes(def.output), `output must be one of ${OUTPUTS.join(", ")} (use text for any CLI)`);
  env(def.env, "env");
  if (def.model !== undefined) {
    if (!isObj(def.model)) out.push("model must be an object");
    else {
      keys(def.model, "model.", ["args", "default"]);
      bad(!isStrs(def.model.args) || !def.model.args.some((a) => a.includes("{model}")), "model.args must be a list with {model} in it");
      bad(def.model.default !== undefined && !MODEL_RE.test(def.model.default), "model.default isn't a usable model name");
    }
  }
  bad(def.resume !== undefined && (!isStrs(def.resume) || !def.resume.some((a) => a.includes("{session}"))), "resume must be a list with {session} in it");
  for (const k of ["noMcp", "noSkills"]) {
    if (def[k] === undefined) continue;
    if (!isObj(def[k])) { out.push(`${k} must be an object`); continue; }
    keys(def[k], `${k}.`, ["args", "env"]);
    bad(def[k].args !== undefined && !isStrs(def[k].args), `${k}.args must be a list of strings`);
    env(def[k].env, `${k}.env`);
  }
  bad(def.plainToolShells !== undefined && typeof def.plainToolShells !== "boolean", "plainToolShells must be true or false");
  if (def.login !== undefined) {
    if (!isObj(def.login)) out.push("login must be an object");
    else {
      keys(def.login, "login.", ["envAny", "command", "match", "fix"]);
      bad(def.login.envAny !== undefined && !isStrs(def.login.envAny), "login.envAny must be a list of variable names");
      bad(def.login.command !== undefined && !isStrs(def.login.command), "login.command must be a list of strings");
      bad(def.login.match !== undefined && def.login.command === undefined, "login.match needs login.command");
      regex(def.login.match, "login.match");
      bad(def.login.fix !== undefined && !isStr(def.login.fix), "login.fix must be a string");
    }
  }
  if (def.failures !== undefined) {
    if (!isObj(def.failures)) out.push("failures must be an object");
    else {
      keys(def.failures, "failures.", ["login", "limit", "alsoOnSuccess"]);
      regex(def.failures.login, "failures.login");
      regex(def.failures.limit, "failures.limit");
      bad(def.failures.alsoOnSuccess !== undefined && typeof def.failures.alsoOnSuccess !== "boolean", "failures.alsoOnSuccess must be true or false");
    }
  }
  if (builtin) regex(def.impliedBy, "impliedBy");
  return out;
}

function names(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
  } catch {
    return [];
  }
}

/** Agent names available: the built-in ones, then the control repo's (`userDir`, optional). `auto` is not an agent. */
export function listAgents(userDir) {
  return [...new Set([...names(BUILTIN_DIR), ...(userDir ? names(userDir) : [])])].filter((n) => n !== "auto");
}

/** The validated agent file for `name`, with `name` and `label` filled in. Throws a readable Error. */
export function loadAgent(name, userDir) {
  if (name === "auto") throw new Error("agent name 'auto' is reserved: it means the queue chooses an agent. Give the file another name");
  if (!NAME_RE.test(name ?? "")) throw new Error(`bad agent name '${String(name).slice(0, 40)}' (lowercase letters, digits and -)`);
  const builtin = names(BUILTIN_DIR).includes(name);
  const own = Boolean(userDir) && names(userDir).includes(name);
  if (builtin && own) throw new Error(`agents/${name}.json: ${name} is a built-in agent; give your file another name`);
  if (!builtin && !own) throw new Error(`unknown agent '${name}' (known: ${listAgents(userDir).join(", ")}). Add agents/${name}.json to your control repo`);
  let def;
  try {
    def = JSON.parse(fs.readFileSync(path.join(builtin ? BUILTIN_DIR : userDir, `${name}.json`), "utf8"));
  } catch (e) {
    throw new Error(`agents/${name}.json: ${e.message}`);
  }
  const problems = agentProblems(def, { builtin });
  if (problems.length) throw new Error(`agents/${name}.json: ${problems.join("; ")}`);
  return { ...def, name, label: def.label ?? name };
}

/**
 * The agent file and model for a job. Callers name an agent, a model, both or neither:
 *   agent named            that agent; no model = its default (none: the CLI's own)
 *   neither                Claude with its default model
 *   only a model           the built-in agent it belongs to ("opus" is Claude's, "grok-4" Grok's), so
 *                          callers from before `agent` existed still work. Anything else is an error:
 *                          guessing would run the job on the wrong CLI.
 * A model that is just the agent's name ("grok") means its default model.
 */
export function resolveAgent({ agent = "", model = "", userDir } = {}) {
  if (model && !MODEL_RE.test(model)) throw new Error("bad model name");
  let def;
  if (agent) def = loadAgent(agent, userDir);
  else if (!model) def = loadAgent(DEFAULT_AGENT);
  else {
    def = names(BUILTIN_DIR).map((n) => loadAgent(n)).find((d) => d.impliedBy && new RegExp(d.impliedBy, "i").test(model));
    if (!def) throw new Error(`can't tell which agent runs model '${model}': name it with the agent input (known: ${listAgents(userDir).join(", ")})`);
  }
  const wanted = model === def.name ? "" : model;
  if (wanted && !def.model) throw new Error(`agents/${def.name}.json has no "model" setting, so it can't take model '${wanted}'`);
  return { def, model: wanted || def.model?.default || "" };
}

/** argv and extra environment for one run. The prompt itself is never in argv (ps shows that). */
export function launchSpec(def, { model = "", promptFile, mcp = false, skills = false, resume = "" }) {
  const fill = (args, vars) => args.map((a) => a.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m));
  const argv = fill(def.command, { prompt_file: promptFile });
  const env = { ...def.env };
  if (model) argv.push(...fill(def.model.args, { model }));
  for (const [on, off] of [[mcp, def.noMcp], [skills, def.noSkills]]) {
    if (on || !off) continue;
    argv.push(...(off.args ?? []));
    Object.assign(env, off.env);
  }
  if (resume) {
    if (!def.resume) throw new Error(`agents/${def.name}.json has no "resume" setting, so it can't resume a session`);
    argv.push(...fill(def.resume, { session: resume }));
  }
  return { argv, env };
}
