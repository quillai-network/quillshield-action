import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeApiUrl } from "../src/api.js";
import { renderSummary, thresholdLabel } from "../src/summary.js";
import { createIO, escapeData, escapeProperty, isSolidityPath, readBooleanInput, readInput } from "../src/util.js";
import { parseOutputs } from "./helpers.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("normalizeApiUrl", () => {
  it("keeps the origin and any base path, without a trailing slash or /v1", () => {
    assert.equal(normalizeApiUrl("https://api-production-7027.up.railway.app"), "https://api-production-7027.up.railway.app");
    assert.equal(normalizeApiUrl("https://api.example.test/v1/"), "https://api.example.test");
    assert.equal(normalizeApiUrl("https://example.test/quillshield/"), "https://example.test/quillshield");
  });

  it("allows http only for a local API", () => {
    assert.equal(normalizeApiUrl("http://localhost:3000"), "http://localhost:3000");
    assert.throws(() => normalizeApiUrl("http://api.example.test"), /https/);
  });

  it("refuses an empty value, credentials, a query or a fragment", () => {
    assert.throws(() => normalizeApiUrl(""), /required/);
    assert.throws(() => normalizeApiUrl("https://user:pass@api.example.test"), /plain address/);
    assert.throws(() => normalizeApiUrl("https://api.example.test?x=1"), /plain address/);
    assert.throws(() => normalizeApiUrl("not a url"), /not a URL/);
  });
});

describe("util", () => {
  it("reads inputs the way the runner names them", () => {
    assert.equal(readInput({ "INPUT_API-URL": "  https://x.test  " }, "api-url"), "https://x.test");
    assert.equal(readInput({}, "api-url"), "");
    assert.equal(readBooleanInput({ "INPUT_FAIL-ON-ERROR": "TRUE" }, "fail-on-error", false), true);
    assert.equal(readBooleanInput({}, "fail-on-error", false), false);
    assert.throws(() => readBooleanInput({ "INPUT_FAIL-ON-ERROR": "maybe" }, "fail-on-error", false), /true or false/);
  });

  it("recognises Solidity paths", () => {
    assert.equal(isSolidityPath("src/Vault.sol"), true);
    assert.equal(isSolidityPath("src/Vault.SOL"), true);
    assert.equal(isSolidityPath("src/Vault.sol.bak"), false);
    assert.equal(isSolidityPath("solidity/README.md"), false);
  });

  it("escapes workflow command text", () => {
    assert.equal(escapeData("50%\nnext"), "50%25%0Anext");
    assert.equal(escapeProperty("a:b,c"), "a%3Ab%2Cc");
  });

  it("writes outputs as delimited blocks so values can hold newlines", () => {
    const dir = mkdtempSync(join(tmpdir(), "quillshield-io-"));
    const path = join(dir, "output");
    writeFileSync(path, "");
    const io = createIO({ env: { GITHUB_OUTPUT: path }, write: () => {} });
    io.setOutput("status", "completed");
    io.setOutput("note", "line one\nline two");
    assert.deepEqual(parseOutputs(readFileSync(path, "utf8")), { status: "completed", note: "line one\nline two" });
  });
});

describe("summary", () => {
  it("names the threshold", () => {
    assert.equal(thresholdLabel("high"), "High and above");
    assert.equal(thresholdLabel("critical"), "Critical only");
    assert.match(thresholdLabel(""), /high unless changed/);
  });

  it("escapes table cells", () => {
    const text = renderSummary({
      outcome: "failed",
      status: "completed",
      message: "a | b",
      scan: { id: "01SCAN", status: "completed", security_conclusion: "failed", coverage_status: "partial|x" },
      pullNumber: 3,
      headSha: "b".repeat(40),
      dashboardUrl: "https://shield.quillaudits.com/",
    });
    assert.match(text, /a \\\| b/);
    assert.match(text, /\| Coverage \| partial\\\|x \|/);
    assert.match(text, /\[01SCAN\]\(https:\/\/shield\.quillaudits\.com\/audits\/01SCAN\)/);
    assert.match(text, /`bbbbbbbbbbbb`/);
  });
});

describe("README workflows", () => {
  const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), "utf8");
  const inputs = read("action.yml").split("\ninputs:\n")[1].split("\noutputs:\n")[0].split(/\n(?=  [a-z-]+:\n)/);
  const nameOf = (block) => block.trim().split(":")[0];
  const known = inputs.map(nameOf);
  const required = inputs.filter((block) => block.includes("required: true")).map(nameOf);
  const examples = [...read("README.md").matchAll(/- uses: quillai-network\/quillshield-action@v1\n +with:\n((?: +[a-z-]+: .+\n)+)/g)].map(
    ([, block]) => block.trimEnd().split("\n").map(nameOf),
  );

  it("finds the inputs and both examples", () => {
    assert.deepEqual(required, ["api-url", "api-key", "project-id"]);
    assert.equal(known.length, 9);
    assert.equal(examples.length, 2);
  });

  it("set every required input and none the action doesn't have", () => {
    for (const keys of examples) {
      assert.deepEqual(required.filter((name) => !keys.includes(name)), []);
      assert.deepEqual(keys.filter((name) => !known.includes(name)), []);
    }
  });
});
