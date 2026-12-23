// @ts-check
// Small stand-ins for @actions/core, so the action runs with no dependencies and no build step.
import { appendFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { EOL } from "node:os";

/** A problem with the action's own inputs or workflow setup. It always fails the job. */
export class InputError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "InputError";
  }
}

/** True when a changed path is a Solidity file. */
export function isSolidityPath(path) {
  return typeof path === "string" && /\.sol$/i.test(path.trim());
}

/** @param {number} ms */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Escaping for workflow command data, as the runner expects it. */
export function escapeData(value) {
  return String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** Escaping for workflow command properties such as title. */
export function escapeProperty(value) {
  return escapeData(value).replace(/:/g, "%3A").replace(/,/g, "%2C");
}

/**
 * The runner passes each input as INPUT_<NAME>, upper-cased, spaces turned into underscores
 * and hyphens kept, so `api-url` arrives as INPUT_API-URL.
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 */
export function readInput(env, name) {
  const value = env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`];
  return typeof value === "string" ? value.trim() : "";
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {boolean} fallback
 */
export function readBooleanInput(env, name, fallback) {
  const value = readInput(env, name).toLowerCase();
  if (value === "") return fallback;
  if (["true", "yes", "1"].includes(value)) return true;
  if (["false", "no", "0"].includes(value)) return false;
  throw new InputError(`Input ${name} must be true or false, not "${value}".`);
}

/**
 * Everything the action writes back to the runner: log lines, annotations, outputs and the
 * job summary. `write` receives the stdout text, so tests can read what a run printed.
 * @param {{ env: Record<string, string | undefined>, write: (text: string) => void }} options
 */
export function createIO({ env, write }) {
  const command = (name, message, properties = {}) => {
    const props = Object.entries(properties)
      .filter(([, value]) => value !== undefined && value !== "")
      .map(([key, value]) => `${key}=${escapeProperty(value)}`)
      .join(",");
    write(`::${name}${props ? ` ${props}` : ""}::${escapeData(message)}${EOL}`);
  };
  const appendFile = (path, text) => {
    if (!path) return false;
    appendFileSync(path, text, { encoding: "utf8" });
    return true;
  };
  return {
    info: (message) => write(`${message}${EOL}`),
    notice: (message, title) => command("notice", message, { title }),
    warning: (message, title) => command("warning", message, { title }),
    error: (message, title) => command("error", message, { title }),
    /** Hide a secret in every later log line. */
    mask: (secret) => {
      if (secret) command("add-mask", secret);
    },
    /** @param {string} name @param {string} value */
    setOutput: (name, value) => {
      const delimiter = `ghadelimiter_${randomUUID()}`;
      const text = String(value ?? "");
      if (!appendFile(env.GITHUB_OUTPUT, `${name}<<${delimiter}${EOL}${text}${EOL}${delimiter}${EOL}`)) {
        write(`${name}=${text}${EOL}`);
      }
    },
    /** @param {string} markdown */
    appendSummary: (markdown) => {
      if (!appendFile(env.GITHUB_STEP_SUMMARY, `${markdown}${EOL}`)) write(`${markdown}${EOL}`);
    },
  };
}
