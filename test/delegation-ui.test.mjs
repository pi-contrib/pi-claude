import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  CUSTOM_MESSAGE_TYPE,
  createClaudeExtension,
  handleInteractiveRequest,
} from "../src/index.ts";
import {
  ClaudeStreamError,
  ClaudeStreamSession,
} from "../src/stream-json-client.ts";

const mockCliPath = fileURLToPath(
  new URL("./mock-claude-cli.mjs", import.meta.url),
);
const mockSessionOptions = {
  command: process.execPath,
  settingsPath: false,
  args: [mockCliPath],
  startupTimeoutMs: 5_000,
  turnTimeoutMs: 5_000,
  cancelGraceMs: 1_000,
};

function createTheme() {
  return {
    fg: (_color, text) => text,
    bg: (_color, text) => text,
    bold: (text) => text,
    italic: (text) => text,
    underline: (text) => text,
    strikethrough: (text) => text,
  };
}

function setup(mode = "tui", options = mockSessionOptions) {
  const events = [];
  const theme = createTheme();
  const keybindings = {
    matches: (data, id) =>
      (data === "\x1b" && id === "tui.select.cancel") ||
      (data === "\x0f" && id === "app.tools.expand") ||
      (data === "\x1b[B" && id === "tui.select.down") ||
      (data === "\r" && id === "tui.select.confirm"),
  };
  const fakeTui = {
    requestRender() {
      events.push(["render"]);
    },
  };
  let tool;
  let command;
  let messageRenderer;
  const lifecycle = new Map();
  const selectQueue = [];
  const settingsScripts = [];

  createClaudeExtension(options)({
    on(event, handler) {
      lifecycle.set(event, handler);
      return () => {};
    },
    registerMessageRenderer(type, renderer) {
      messageRenderer = { type, renderer };
    },
    registerTool(value) {
      tool = value;
    },
    registerCommand(_name, value) {
      command = value;
    },
    sendMessage(message, opts) {
      events.push(["message", message, opts]);
    },
  });

  const ctx = {
    mode,
    hasUI: mode === "tui" || mode === "rpc",
    cwd: process.cwd(),
    signal: undefined,
    ui: {
      theme,
      notify(msg, type) {
        events.push(["notify", msg, type]);
      },
      async select(title, choices, opts) {
        events.push(["select", title, choices, opts]);
        const matcher = selectQueue.shift();
        if (matcher === undefined) return choices[0];
        if (matcher === null) return undefined;
        return typeof matcher === "function" ? choices.find(matcher) : matcher;
      },
      async input(title, placeholder, opts) {
        events.push(["input", title, placeholder, opts]);
        return "focus on edge cases";
      },
      async editor(title) {
        events.push(["editor", title]);
        return "Editor drafted task";
      },
      custom(factory) {
        events.push(["custom:open"]);
        return new Promise((resolve, reject) => {
          let component;
          let resolved = false;
          const done = (value) => {
            if (resolved) return;
            resolved = true;
            component?.dispose?.();
            events.push(["custom:close"]);
            resolve(value);
          };
          component = factory(fakeTui, theme, keybindings, done);
          events.push(["custom:component", component]);
          const rendered = component.render(100).join("\n");
          if (
            rendered.includes("Claude settings") ||
            rendered.includes("Claude commands")
          ) {
            const script = settingsScripts.shift() ?? ["\x1b"];
            Promise.resolve()
              .then(async () => {
                if (typeof script === "function") await script(component);
                else for (const key of script) component.handleInput(key);
              })
              .catch(reject);
          }
        });
      },
    },
  };

  return {
    ctx,
    events,
    theme,
    tool,
    command,
    messageRenderer,
    lifecycle,
    selectQueue,
    settingsScripts,
  };
}

const shutdown = (s) =>
  s.lifecycle.get("session_shutdown")?.(
    { type: "session_shutdown", reason: "quit" },
    s.ctx,
  );

test("/claude in TUI runs inside the ctx.ui.custom live panel and sends one CustomMessage", async () => {
  const s = setup("tui");
  try {
    await s.command.handler("Inspect package.json", s.ctx);
    assert.ok(s.events.some(([type]) => type === "custom:open"));
    assert.ok(s.events.some(([type]) => type === "custom:close"));

    const componentEvent = s.events.find(
      ([type]) => type === "custom:component",
    );
    const panelLines = componentEvent[1].render(100).join("\n");
    assert.match(panelLines, /Claude/);
    assert.match(panelLines, /esc to cancel/);

    const sent = s.events.filter(([type]) => type === "message");
    assert.equal(sent.length, 1);
    assert.equal(sent[0][1].customType, CUSTOM_MESSAGE_TYPE);
    assert.deepEqual(sent[0][2], { triggerTurn: false });
    assert.match(sent[0][1].details.responseText, /Inspect package\.json/);
    assert.match(
      sent[0][1].content,
      /<claude_delegation model="Opus 5\.5" mode="ask" status="completed">/,
    );
  } finally {
    await shutdown(s);
  }
});

test("/claude Escape cancellation notifies without injecting a CustomMessage", async (t) => {
  t.mock.method(ClaudeStreamSession.prototype, "runTurn", async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    throw new ClaudeStreamError("Claude delegation was cancelled.", {
      cancelled: true,
    });
  });

  const s = setup("tui");
  await s.command.handler("Long task", s.ctx);
  assert.equal(s.events.filter(([type]) => type === "message").length, 0);
  assert.ok(
    s.events.some(
      ([type, msg, level]) =>
        type === "notify" && /cancelled/i.test(msg) && level === "info",
    ),
  );
  await shutdown(s);
});

test("message renderer shows the token badge collapsed and the USD cost only when expanded", () => {
  const { messageRenderer } = setup("tui");
  const styledTheme = {
    ...createTheme(),
    fg: (color, text) => (text ? `<${color}>${text}</${color}>` : text),
  };
  const message = {
    customType: CUSTOM_MESSAGE_TYPE,
    content: "context text",
    display: true,
    details: {
      delegated: true,
      task: "Audit auth",
      model: "Sonnet 5.5",
      effort: "high",
      agent: "Explore",
      mode: "plan",
      status: "completed",
      durationMs: 3100,
      costUsd: 0.0185,
      plan: [
        { step: "Inspect tokens", status: "completed" },
        { step: "Verify expiry", status: "inProgress" },
      ],
      diff: {
        diff: "diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1 @@\n-old\n+new\n",
        files: ["src/auth.ts"],
        added: 1,
        removed: 1,
      },
      tokenUsage: {
        totalTokens: 14200,
        inputTokens: 10000,
        cachedInputTokens: 0,
        outputTokens: 4200,
      },
      activities: [
        "○ Thought for 0.8s — Checking auth tokens",
        "● Ran ($ cat src/auth.ts)",
        "◈ Subagent Explore completed: Find config",
      ],
      responseText: "All checks passed.",
    },
  };

  const collapsed = messageRenderer
    .renderer(
      message,
      { expanded: false, outputPad: 1, keyHint: () => "ctrl+o to view steps" },
      styledTheme,
    )
    .render(140)
    .join("\n");
  assert.match(collapsed, /<success>✓ Claude<\/success>/);
  assert.match(collapsed, /<text>Sonnet 5\.5 \(high\)<\/text>/);
  assert.match(collapsed, /@Explore/);
  assert.match(collapsed, /\[plan\]/);
  assert.match(collapsed, /\+1 -1/);
  assert.match(collapsed, /14\.2k tok/);
  assert.match(collapsed, /3\.1s/);
  assert.match(collapsed, /3 steps, 1 file diff \(ctrl\+o to view steps\)/);
  assert.doesNotMatch(collapsed, /\$0\.0185/);
  assert.match(collapsed, /All checks passed\./);

  const expanded = messageRenderer
    .renderer(
      message,
      { expanded: true, outputPad: 1, keyHint: () => "ctrl+o to view steps" },
      styledTheme,
    )
    .render(140)
    .join("\n");
  assert.match(expanded, /✓ Inspect tokens/);
  assert.match(expanded, /▸ Verify expiry/);
  assert.match(expanded, /Checking auth tokens/);
  assert.match(expanded, /Subagent Explore completed/);
  assert.match(expanded, /Estimated API cost: \$0\.0185/);
  assert.match(expanded, /diff --git a\/src\/auth\.ts/);
});

test("claude tool renders call header, partial progress, and a collapsed 15-line Markdown preview", () => {
  const { tool, theme } = setup("tui");
  const state = {};

  const callText = tool
    .renderCall(
      {
        task: "Review project",
        model: "sonnet",
        effort: "max",
        agent: "Explore",
        mode: "plan",
      },
      theme,
      { executionStarted: true, expanded: false, state },
    )
    .render(100)
    .join("\n");
  assert.match(callText, /claude sonnet \(max\) @Explore \[plan\]/);
  assert.match(callText, /Review project/);

  const partialText = tool
    .renderResult(
      {
        content: [{ type: "text", text: "Waiting for answer: Which DB?" }],
        details: {
          partial: true,
          phase: "question",
          statusText: "Waiting for answer: Which DB?",
          model: "Sonnet 5.5",
          effort: "max",
          activities: ["● Ran ($ cat package.json)"],
          plan: [{ step: "Inspect", status: "completed" }],
          preview: "Line A\nLine B",
        },
      },
      { expanded: false, isPartial: true },
      theme,
      { state, isError: false, invalidate: () => {}, keyHint: () => "" },
    )
    .render(100)
    .join("\n");
  assert.match(partialText, /⚠ Waiting for answer: Which DB\?/);
  assert.match(partialText, /Sonnet 5\.5 \(max\)/);
  assert.match(partialText, /✓ Inspect/);
  assert.match(partialText, /Line B/);

  const longBody = Array.from(
    { length: 30 },
    (_, i) => `Item line ${i + 1}`,
  ).join("\n\n");
  const details = {
    delegated: true,
    task: "Review project",
    model: "Sonnet 5.5",
    effort: "max",
    status: "completed",
    durationMs: 3100,
    costUsd: 0.5,
    activities: ["● Ran ($ cat package.json)"],
    responseText: longBody,
  };
  const render = (expanded) =>
    tool
      .renderResult(
        { content: [{ type: "text", text: longBody }], details },
        { expanded, isPartial: false },
        theme,
        {
          state,
          isError: false,
          durationMs: 3100,
          invalidate: () => {},
          keyHint: () => "ctrl+o to expand",
        },
      )
      .render(100)
      .join("\n");
  const collapsed = render(false);
  assert.match(
    collapsed,
    /✓ Completed · Sonnet 5\.5 \(max\) · Took 3\.1s · 1 step/,
  );
  assert.match(collapsed, /more lines, ctrl\+o to expand/);
  assert.doesNotMatch(collapsed, /Item line 30/);
  assert.doesNotMatch(collapsed, /Estimated API cost/);
  const expanded = render(true);
  assert.match(expanded, /Item line 30/);
  assert.match(expanded, /Estimated API cost: \$0\.5000/);
});

test("handleInteractiveRequest maps permissions, questions (single, multi, Other), and plan choices", async () => {
  const calls = [];
  const answers = [];
  const ctx = {
    cwd: "/workspace",
    hasUI: true,
    mode: "tui",
    ui: {
      async select(title, options, opts) {
        calls.push({ title, options, opts });
        const next = answers.shift();
        return typeof next === "function" ? options.find(next) : next;
      },
      async input(title, _placeholder, opts) {
        calls.push({ title, input: true, opts });
        return answers.shift();
      },
    },
  };

  answers.push("Allow for session");
  assert.deepEqual(
    await handleInteractiveRequest(
      {
        kind: "toolPermission",
        requestId: "1",
        toolName: "Bash",
        input: { command: "npm test" },
        hasSessionSuggestions: true,
      },
      ctx,
      undefined,
    ),
    { kind: "toolPermission", decision: "acceptForSession" },
  );
  answers.push(undefined);
  assert.deepEqual(
    await handleInteractiveRequest(
      {
        kind: "toolPermission",
        requestId: "2",
        toolName: "Bash",
        input: { command: "ls" },
        hasSessionSuggestions: false,
      },
      ctx,
      undefined,
    ),
    { kind: "toolPermission", decision: "decline" },
  );

  calls.length = 0;
  answers.push(
    (o) => o.startsWith("Postgres"),
    (o) => o.includes("Cache"),
    (o) => o.includes("Search"),
    (o) => o === "Type something.",
    "Metrics",
    (o) => o === "Done selecting",
  );
  const reply = await handleInteractiveRequest(
    {
      kind: "askUserQuestion",
      requestId: "3",
      questions: [
        {
          question: "Which database?",
          header: "DB",
          options: [
            { label: "Postgres", description: "Relational" },
            { label: "SQLite" },
          ],
        },
        {
          question: "Which extras?",
          multiSelect: true,
          options: [
            { label: "Cache" },
            { label: "Queue" },
            { label: "Search" },
          ],
        },
      ],
    },
    ctx,
    undefined,
  );
  assert.deepEqual(reply, {
    kind: "askUserQuestion",
    answers: {
      "Which database?": "Postgres",
      "Which extras?": "Cache; Search; Metrics",
    },
  });
  assert.equal(calls[0].opts.blockedKind, "question");
  assert.match(calls[0].title, /Claude asks \(1\/2\) \[DB\]: Which database\?/);
  assert.ok(calls[0].options.includes("Postgres — Relational"));
  assert.ok(calls[1].options.includes("[ ] Cache"));
  assert.ok(calls[2].options.includes("[x] Cache"));

  answers.push(undefined);
  assert.deepEqual(
    await handleInteractiveRequest(
      {
        kind: "askUserQuestion",
        requestId: "4",
        questions: [{ question: "Q?", options: [{ label: "A" }] }],
      },
      ctx,
      undefined,
    ),
    { kind: "askUserQuestion", cancelled: true },
  );

  calls.length = 0;
  answers.push("Revise plan...", "add a rollback step");
  assert.deepEqual(
    await handleInteractiveRequest(
      { kind: "exitPlanMode", requestId: "5", plan: "# Plan\n1. Do it" },
      ctx,
      undefined,
    ),
    { kind: "exitPlanMode", action: "revise", feedback: "add a rollback step" },
  );
  assert.match(calls[0].title, /Claude plan ready:\n\n# Plan\n1\. Do it/);
  assert.deepEqual(calls[0].options, [
    "Finish & return plan to Pi",
    "Approve & execute in Claude",
    "Revise plan...",
    "Cancel turn",
  ]);
  answers.push(undefined);
  assert.deepEqual(
    await handleInteractiveRequest(
      { kind: "exitPlanMode", requestId: "6", plan: "p" },
      ctx,
      undefined,
    ),
    { kind: "exitPlanMode", action: "returnPlan" },
  );
  answers.push("Approve & execute in Claude");
  assert.deepEqual(
    await handleInteractiveRequest(
      { kind: "exitPlanMode", requestId: "7", plan: "p" },
      ctx,
      undefined,
    ),
    { kind: "exitPlanMode", action: "approveAndExecute" },
  );

  const noUi = { ...ctx, hasUI: false };
  assert.deepEqual(
    await handleInteractiveRequest(
      { kind: "exitPlanMode", requestId: "8", plan: "p" },
      noUi,
      undefined,
    ),
    { kind: "exitPlanMode", action: "returnPlan" },
  );
});

test("/claude bridges AskUserQuestion and ExitPlanMode through Pi dialogs end-to-end", async () => {
  const s = setup("tui");
  try {
    const running = s.command.handler("[ask-question] choose", s.ctx);
    // The first custom component is the live panel; the second is the questionnaire.
    const panels = () =>
      s.events.filter(([type]) => type === "custom:component");
    await waitFor(() => panels().length >= 2, "questionnaire panel to open");
    const questions = panels()[1][1];
    questions.handleInput("\x1b[B");
    questions.handleInput("\r"); // second option: SQLite
    questions.handleInput("\x1b[B");
    questions.handleInput(" "); // multi-select: tick Queue
    questions.handleInput("\r");
    await running;
    let sent = s.events.filter(([type]) => type === "message");
    assert.match(
      sent[0][1].details.responseText,
      /answers=\{"Which database\?":"SQLite","Which extras\?":"Queue"\}/,
    );

    s.selectQueue.push((o) => o === "Finish & return plan to Pi");
    await s.command.handler("[exit-plan] plan", s.ctx);
    sent = s.events.filter(([type]) => type === "message");
    assert.equal(sent[1][1].details.planReturned, true);
    assert.equal(
      sent[1][1].details.responseText,
      "# Plan\n\n1. Add README\n2. Add tests",
    );
    assert.match(sent[1][1].content, /has not been implemented/);
  } finally {
    await shutdown(s);
  }
});

test("Claude settings apply immediately, discover lazily, and persist only global preferences", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-claude-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, "claude.json");
  const options = { ...mockSessionOptions, settingsPath };
  const tui = setup("tui", options);
  const connect = t.mock.method(
    ClaudeStreamSession.prototype,
    "ensureConnected",
  );
  const up = "\x1b[A",
    down = "\x1b[B",
    enter = "\r",
    esc = "\x1b";
  const open = async (script) => {
    tui.selectQueue.push((o) => o === "Settings...", null);
    tui.settingsScripts.push(script);
    await tui.command.handler("", tui.ctx);
    return tui.events.filter(([type]) => type === "select").at(-1)[1];
  };
  try {
    assert.match(
      await open([up, " ", down, down, enter, up, enter, esc]),
      /\(max\) · Ask · \+Pi context · idle$/,
    );
    assert.equal(connect.mock.callCount(), 0);
    assert.match(
      await open(async (panel) => {
        const screen = () => panel.render(100).join("\n");
        const press = (...keys) => {
          for (const key of keys) panel.handleInput(key);
        };
        press(up, up, enter); // Agent, from a cold session
        assert.match(screen(), /Connecting to Claude/);
        for (let i = 0; i < 200 && !screen().includes("security-reviewer"); i++)
          await delay(10);
        assert.match(screen(), /security-reviewer/);
        press(..."explore", enter);
        for (let i = 0; i < 200 && !/Agent\s+Explore/.test(screen()); i++)
          await delay(10);
        assert.match(screen(), /Agent\s+Explore/);
        press(down, down, enter, ..."sonnet", enter, esc);
      }),
      /Sonnet 5\.5 \(max\) · @Explore · Ask · \+Pi context · idle$/,
    );
    assert.equal(connect.mock.callCount(), 1);
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), {
      claude: {
        model: "sonnet",
        effort: "max",
        permissionMode: "ask",
        shareContext: true,
      },
    });
    await tui.lifecycle.get("session_start")({ reason: "new" });
    tui.selectQueue.push(null);
    await tui.command.handler("", tui.ctx);
    assert.match(
      tui.events.filter(([type]) => type === "select").at(-1)[1],
      /Sonnet 5\.5 \(max\) · Ask · \+Pi context · idle$/,
    );

    tui.selectQueue.push(
      (o) => o === "Commands...",
      (o) => o === "Custom review instructions...",
    );
    tui.settingsScripts.push([enter]); // select first command: /review
    await tui.command.handler("", tui.ctx);
    const sent = tui.events.filter(([type]) => type === "message");
    const review = sent.at(-1)[1].details;
    assert.equal(review.mode, "readOnly");
    assert.match(review.task, /^Code review: Editor drafted task/);
    assert.match(review.responseText, /effort=max .*review disallowed=Edit/);
  } finally {
    await shutdown(tui);
  }

  const rpc = setup("rpc", options);
  try {
    const connectsBefore = connect.mock.callCount();
    rpc.selectQueue.push(
      (o) => o === "Settings...",
      (o) => o === "Model: sonnet",
      null, // leave the model unchanged
      null,
      null,
    );
    await rpc.command.handler("", rpc.ctx);
    assert.equal(connect.mock.callCount(), connectsBefore + 1);
    assert.ok(
      rpc.events.some(
        ([type, title, choices]) =>
          type === "select" &&
          title.endsWith("› Model") &&
          choices.some((o) => o.startsWith("✓ Sonnet 5.5")),
      ),
    );
    await rpc.command.handler("RPC task", rpc.ctx);
    assert.match(
      rpc.events.find(([type]) => type === "message")[1].details.responseText,
      /model=sonnet effort=max .*agent=none/,
    );
    assert.equal(
      rpc.events.some(([type]) => type === "custom:open"),
      false,
    );
    assert.equal(rpc.events.filter(([type]) => type === "message").length, 1);
  } finally {
    await shutdown(rpc);
  }
});

test("Claude falls back from a stale saved model in review and delegation and warns once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-claude-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, "claude.json");
  writeFileSync(settingsPath, JSON.stringify({ claude: { model: "gone" } }));
  const s = setup("rpc", { ...mockSessionOptions, settingsPath });
  t.after(() => shutdown(s));
  const review = await s.tool.execute(
    "review",
    { review: { target: "uncommittedChanges" } },
    undefined,
    undefined,
    s.ctx,
  );
  assert.match(review.content[0].text, /model=default/);
  const turn = await s.tool.execute(
    "turn",
    { task: "test fallback" },
    undefined,
    undefined,
    s.ctx,
  );
  assert.match(turn.content[0].text, /model=default/);
  assert.deepEqual(
    s.events.filter(
      ([type, , level]) => type === "notify" && level === "warning",
    ),
    [
      [
        "notify",
        'Saved Claude model "gone" is unavailable; using default.',
        "warning",
      ],
    ],
  );
});

test("claude tool runs a review target and the live panel supports Ctrl+O and Enter steering", async () => {
  const s = setup("tui");
  try {
    const reviewCall = s.tool
      .renderCall(
        { review: { target: "baseBranch", branch: "main" } },
        s.theme,
        {
          executionStarted: false,
          expanded: false,
          state: {},
        },
      )
      .render(100)
      .join("\n");
    assert.match(reviewCall, /claude \[review: baseBranch\] \[read-only\]/);

    const reviewRes = await s.tool.execute(
      "rev-1",
      { review: { target: "uncommittedChanges" } },
      undefined,
      undefined,
      s.ctx,
    );
    assert.equal(reviewRes.isError, undefined);
    assert.match(
      reviewRes.content[0].text,
      /review disallowed=.*Review all uncommitted changes/s,
    );

    const turnPromise = s.command.handler(
      "[wait-steer] [with-todos] audit",
      s.ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 400));
    const componentEvent = [...s.events]
      .reverse()
      .find(([type]) => type === "custom:component");
    assert.ok(componentEvent);
    const liveLines = componentEvent[1].render(100).join("\n");
    assert.match(
      liveLines,
      /enter to steer · ctrl\+o to expand steps · esc to cancel/,
    );
    assert.match(liveLines, /✓ Inspect package\.json/);
    componentEvent[1].handleInput("\x0f");
    assert.match(
      componentEvent[1].render(100).join("\n"),
      /ctrl\+o to collapse steps/,
    );
    componentEvent[1].handleInput("\x0f");
    componentEvent[1].handleInput("\r");

    await turnPromise;
    assert.ok(s.events.some(([type]) => type === "input"));
    const sent = s.events.filter(([type]) => type === "message");
    assert.equal(sent.length, 1);
    assert.match(
      sent[0][1].details.responseText,
      /steered=focus on edge cases/,
    );
  } finally {
    await shutdown(s);
  }
});

async function waitFor(condition, what, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";

const fakeQuestionTui = {
  terminal: { rows: 40, columns: 80 },
  requestRender() {},
};

function tuiQuestionCtx(onPanel) {
  return {
    cwd: "/workspace",
    hasUI: true,
    mode: "tui",
    ui: {
      custom(factory, options) {
        return new Promise((resolve) => {
          const panel = factory(fakeQuestionTui, createTheme(), {}, resolve);
          onPanel(panel, options);
        });
      },
    },
  };
}

/** Open the TUI questionnaire for `questions`; returns the panel and the reply promise. */
function askInPanel(questions, signal) {
  let panel;
  let options;
  const reply = handleInteractiveRequest(
    { kind: "askUserQuestion", requestId: "q", questions },
    tuiQuestionCtx((p, o) => {
      panel = p;
      options = o;
    }),
    signal,
  );
  const press = (...keys) => {
    for (const key of keys) panel.handleInput(key);
  };
  const typeText = (text) => press(...text);
  return { reply, panel: () => panel, options: () => options, press, typeText };
}

const DB_QUESTION = {
  question: "Which database?",
  header: "DB",
  options: [
    { label: "SQLite" },
    {
      label: "Postgres (Recommended)",
      description:
        "Relational database with strong consistency guarantees, JSON columns, and mature tooling for migrations and backups.",
    },
  ],
};
const EXTRAS_QUESTION = {
  question: "Which extras?",
  multiSelect: true,
  options: [{ label: "Cache" }, { label: "Queue" }, { label: "Search" }],
};

test("AskUserQuestion goes through the pi-tui question panel, keyed by question text", async () => {
  const q = askInPanel([DB_QUESTION, EXTRAS_QUESTION]);
  assert.equal(q.options().overlay, true);
  assert.equal(q.options().blocked.kind, "question");
  const text = q.panel().render(80).join("\n");
  assert.match(text, /Claude asks · DB · Question 1 of 2/);
  // "(Recommended)" is split off the label, preselected, and the description is shown.
  assert.match(text, /→ .*Postgres · recommended/);
  assert.doesNotMatch(text, /\(Recommended\)/);
  assert.match(text, /mature tooling for\s+migrations and backups\./);
  q.press(ENTER); // Postgres
  q.press(" ", DOWN, DOWN, " ", ENTER); // tick Cache and Search, confirm
  assert.deepEqual(await q.reply, {
    kind: "askUserQuestion",
    answers: {
      "Which database?": "Postgres",
      "Which extras?": "Cache; Search",
    },
  });
});

test("AskUserQuestion is cancelled on Esc, on abort, and without a UI", async () => {
  const esc = askInPanel([DB_QUESTION]);
  esc.press(ESC);
  assert.deepEqual(await esc.reply, {
    kind: "askUserQuestion",
    cancelled: true,
  });

  const controller = new AbortController();
  const aborted = askInPanel([DB_QUESTION], controller.signal);
  controller.abort();
  assert.deepEqual(await aborted.reply, {
    kind: "askUserQuestion",
    cancelled: true,
  });

  assert.deepEqual(
    await handleInteractiveRequest(
      { kind: "askUserQuestion", requestId: "none", questions: [DB_QUESTION] },
      { cwd: "/workspace", hasUI: false, mode: "print", ui: {} },
      undefined,
    ),
    { kind: "askUserQuestion", cancelled: true },
  );
});
