import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import claude from "../src/index.ts";

const root = new URL("../", import.meta.url);

test("the extension registers explicit delegation interfaces and lifecycle hooks", () => {
  const tools = [];
  const commands = [];
  const messageRenderers = [];
  const events = [];
  const pi = {
    on(event, handler) {
      events.push({ event, handler });
      return () => {};
    },
    registerMessageRenderer(type, renderer) {
      messageRenderers.push({ type, renderer });
    },
    registerTool(tool) {
      tools.push(tool);
    },
    registerCommand(name, options) {
      commands.push({ name, options });
    },
  };

  assert.equal(claude(pi), undefined);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["claude"],
  );
  assert.equal(tools[0].executionMode, "sequential");
  assert.ok(tools[0].promptSnippet);
  assert.ok(Array.isArray(tools[0].promptGuidelines));
  assert.equal(typeof tools[0].renderCall, "function");
  assert.equal(typeof tools[0].renderResult, "function");

  assert.deepEqual(
    messageRenderers.map(({ type }) => type),
    ["claude-delegation"],
  );
  assert.deepEqual(
    commands.map(({ name }) => name),
    ["claude"],
  );
  assert.deepEqual(
    events.map(({ event }) => event),
    ["session_start", "session_tree", "session_shutdown"],
  );
});

test("the package ships the stream-json client and GitHub Packages publish config", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("package.json", root), "utf8"),
  );
  assert.equal(manifest.name, "@pi-contrib/pi-claude");
  assert.equal(manifest.publishConfig?.registry, "https://npm.pkg.github.com");
  assert.deepEqual(manifest.pi.extensions, ["./src/index.ts"]);
  // The only runtime dependency is pi-tui, pinned to a GitHub tag so
  // `pi install git:…` needs no GitHub Packages login.
  assert.deepEqual(Object.keys(manifest.dependencies), ["@pi-contrib/pi-tui"]);
  assert.match(
    manifest.dependencies["@pi-contrib/pi-tui"],
    /^github:pi-contrib\/pi-tui#v\d+\.\d+\.\d+$/,
  );

  const npm = process.env.npm_execpath;
  assert.ok(npm, "Run package tests via npm test");
  const [pack] = JSON.parse(
    execFileSync(
      process.execPath,
      [npm, "pack", "--dry-run", "--ignore-scripts", "--json"],
      {
        cwd: root,
        encoding: "utf8",
      },
    ),
  );
  assert.deepEqual(pack.files.map(({ path }) => path).sort(), [
    "CHANGELOG.md",
    "LICENSE",
    "README.md",
    "package.json",
    "src/index.ts",
    "src/stream-json-client.ts",
  ]);
});
