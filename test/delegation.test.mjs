import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildContextContent,
  buildContextPreamble,
  formatBoundedDiffMarkdown,
  formatCostUsd,
  formatDiffBadge,
  formatTokenCount,
  truncateForLlm,
} from "@pi-contrib/pi-agent";
import { CUSTOM_MESSAGE_TYPE, createClaudeExtension } from "../src/index.ts";
import {
  buildFileDiff,
  buildReviewPrompt,
  ClaudeStreamError,
  ClaudeStreamSession,
  describeToolUse,
  formatPermissionDetails,
  isReadOnlyGitCommand,
  parseUnifiedDiffSummary,
  sanitizeExcerpt,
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

const KEY = {
  down: "\x1b[B",
  enter: "\r",
  esc: "\x1b",
  tab: "\t",
  ctrlS: "\x13",
};

/** Press keys on a custom component (strings) or run a callback with it. */
async function runScript(component, script) {
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (typeof script === "function") {
    await script(component);
    return;
  }
  for (const key of script) component.handleInput(key);
}

/** Fake ctx.ui.custom: scripts drive the "Claude settings" screen. */
function fakeCustom(theme, settingsScripts) {
  const kb = {
    matches: (data, id) =>
      (data === KEY.esc && id === "tui.select.cancel") ||
      (data === KEY.down && id === "tui.select.down") ||
      (data === KEY.enter && id === "tui.select.confirm"),
  };
  return (factory) =>
    new Promise((resolve) => {
      let component;
      component = factory({ requestRender() {} }, theme, kb, (value) => {
        component?.dispose?.();
        resolve(value);
      });
      const rendered = component.render(100).join("\n");
      if (
        rendered.includes("Claude settings") ||
        rendered.includes("Claude commands")
      ) {
        const script = settingsScripts.shift() ?? [KEY.esc];
        void runScript(component, script);
      }
    });
}

const allowAll = async (request) => {
  if (request.kind === "toolPermission") {
    return { kind: "toolPermission", decision: "accept" };
  }
  if (request.kind === "askUserQuestion") {
    return { kind: "askUserQuestion", cancelled: true };
  }
  return { kind: "exitPlanMode", action: "returnPlan" };
};

test("sanitizeExcerpt redacts Anthropic keys, generic sk- keys, and bearer tokens", () => {
  const text = sanitizeExcerpt(
    "curl -H 'x-api-key: sk-ant-api03-abcdefghijklmnop' -H 'Authorization: Bearer secret123' -d sk-abcdefghijklmnop",
    300,
  );
  assert.match(text, /sk-ant-<redacted>/);
  assert.match(text, /sk-<redacted>/);
  assert.match(text, /Bearer <redacted>/);
  assert.doesNotMatch(text, /abcdefghijklmnop|secret123/);

  const permission = formatPermissionDetails(
    {
      kind: "toolPermission",
      requestId: "r1",
      toolName: "Bash",
      input: { command: "curl -H 'Authorization: Bearer secret123' x" },
      description: "Fetch data",
      blockedPath: "/workspace/app/out.txt",
      hasSessionSuggestions: true,
    },
    "/workspace/app",
  );
  assert.equal(permission.title, "Run shell command");
  assert.match(permission.detail ?? "", /\$ curl/);
  assert.match(permission.detail ?? "", /Fetch data/);
  assert.match(permission.detail ?? "", /path: out\.txt/);
  assert.doesNotMatch(permission.detail ?? "", /secret123/);
});

test("describeToolUse labels Claude tools, subagents, and MCP tools", () => {
  const cwd = "/workspace/app";
  assert.equal(
    describeToolUse("Read", { file_path: "/workspace/app/src/a.ts" }, cwd),
    "Read src/a.ts",
  );
  assert.equal(
    describeToolUse("Bash", { command: "npm test" }, cwd),
    "$ npm test",
  );
  assert.equal(
    describeToolUse(
      "Agent",
      { subagent_type: "Explore", description: "Find configs" },
      cwd,
    ),
    "◈ Explore: Find configs",
  );
  assert.equal(
    describeToolUse("mcp__github__create_issue", {}, cwd),
    "github/create_issue",
  );
});

test("tool labels shorten paths relative to a symlinked cwd", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-claude-")));
  try {
    const real = join(base, "real");
    const link = join(base, "link");
    mkdirSync(real);
    symlinkSync(real, link);
    // Claude reports real paths (e.g. /private/tmp) while Pi's cwd may be a symlink.
    assert.equal(
      describeToolUse("Read", { file_path: join(real, "src/a.ts") }, link),
      "Read src/a.ts",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("isReadOnlyGitCommand allows only single read-only git inspection commands", () => {
  for (const ok of [
    "git diff",
    "git diff --staged",
    "git --no-pager log --oneline -5",
    "git show abc123",
    "git status --porcelain",
    "git merge-base HEAD main",
    "git ls-files --others --exclude-standard",
  ]) {
    assert.equal(isReadOnlyGitCommand(ok), true, ok);
  }
  for (const bad of [
    "git diff && rm -rf build",
    "git diff; touch x",
    "git diff --output=/tmp/x",
    "git log | sh",
    "git commit -m x",
    "git push",
    "git checkout main",
    "git -c core.pager=sh diff",
    "rm -rf .",
    "git diff $(whoami)",
  ]) {
    assert.equal(isReadOnlyGitCommand(bad), false, bad);
  }
});

test("buildReviewPrompt targets each review type and keeps reviews read-only", () => {
  assert.match(
    buildReviewPrompt({ type: "uncommittedChanges" }),
    /git diff --staged/,
  );
  assert.match(
    buildReviewPrompt({ type: "baseBranch", branch: "main" }),
    /git merge-base HEAD main/,
  );
  assert.match(
    buildReviewPrompt({ type: "commit", sha: "abc1234", title: "Fix" }),
    /git show abc1234/,
  );
  const custom = buildReviewPrompt({
    type: "custom",
    instructions: "Check auth",
  });
  assert.match(custom, /^Check auth/);
  assert.match(custom, /strictly read-only/);
  assert.match(custom, /P0/);
});

test("truncateForLlm and buildContextContent cap large responses safely", () => {
  const huge = "x".repeat(80_000);
  const truncated = truncateForLlm(huge);
  assert.ok(Buffer.byteLength(truncated, "utf8") < 60_000);
  assert.match(truncated, /Output truncated/);

  const ctx = buildContextContent({
    tagName: "claude_delegation",
    agentName: "Claude",
    task: "Review repo",
    result: {
      text: "Looks good",
      model: "Opus 5.5",
      effort: "max",
      agent: "Explore",
      mode: "readOnly",
      status: "completed",
    },
  });
  assert.match(
    ctx,
    /<claude_delegation model="Opus 5\.5" effort="max" agent="Explore" mode="readOnly" status="completed">/,
  );
  assert.match(ctx, /Task: Review repo/);
  assert.match(ctx, /Looks good/);
});

test("buildFileDiff prefers structuredPatch, handles new files, and falls back to Edit input", () => {
  const cwd = "/workspace/app";
  const fromPatch = buildFileDiff(
    "Edit",
    {
      file_path: "/workspace/app/src/a.ts",
      old_string: "old",
      new_string: "new",
    },
    {
      filePath: "/workspace/app/src/a.ts",
      structuredPatch: [
        {
          oldStart: 3,
          oldLines: 1,
          newStart: 3,
          newLines: 2,
          lines: ["-old", "+new1", "+new2"],
        },
      ],
    },
    cwd,
  );
  assert.match(fromPatch, /--- a\/src\/a\.ts/);
  assert.match(fromPatch, /@@ -3,1 \+3,2 @@/);

  const created = buildFileDiff(
    "Write",
    { file_path: "/workspace/app/new.txt", content: "a\nb\n" },
    {
      type: "create",
      filePath: "/workspace/app/new.txt",
      content: "a\nb\n",
      structuredPatch: [],
    },
    cwd,
  );
  assert.match(created, /--- \/dev\/null/);
  assert.match(created, /\+a\n\+b/);

  const fallback = buildFileDiff(
    "Edit",
    { file_path: "/workspace/app/b.ts", old_string: "x", new_string: "y" },
    undefined,
    cwd,
  );
  const summary = parseUnifiedDiffSummary(fallback);
  assert.deepEqual(summary?.files, ["b.ts"]);
  assert.equal(summary?.added, 1);
  assert.equal(summary?.removed, 1);
});

test("ClaudeStreamSession discovers models/agents, separates commentary from the final answer, tracks thinking, todos, subagents, diffs, usage, and cost", async () => {
  const session = new ClaudeStreamSession(process.cwd(), mockSessionOptions);
  try {
    const plans = [];
    const result = await session.runTurn(
      "[with-todos] [with-subagent] [with-diff] Hello",
      {
        onInteractive: allowAll,
        onActivity: (a) => {
          if (a.plan.length > 0) plans.push(a.plan);
        },
      },
    );

    assert.deepEqual(
      session.getAvailableModels().map((m) => m.value),
      ["default", "opus", "sonnet", "haiku"],
    );
    assert.deepEqual(
      session.getAvailableAgents().map((a) => a.name),
      ["Explore", "Plan", "security-reviewer"],
    );
    assert.equal(session.getModelDisplayName("default"), "Opus 5.5");

    assert.match(
      result.text,
      /^Turn 1 \(model=default effort=none mode=default/,
    );
    assert.doesNotMatch(result.text, /Checking package\.json first/);
    assert.doesNotMatch(result.text, /SUBAGENT SECRET TEXT/);
    assert.equal(result.model, "Opus 5.5");

    assert.ok(
      result.activities.some(
        (a) =>
          a.includes("Thought") && a.includes("Inspecting repository files"),
      ),
    );
    assert.ok(
      result.activities.some((a) =>
        a.includes("Checking package.json first..."),
      ),
    );
    assert.ok(
      result.activities.some((a) => a === "● Ran ($ cat package.json)"),
    );
    assert.ok(
      result.activities.some((a) =>
        a.includes("◈ Subagent Explore started: Find config files"),
      ),
    );
    assert.ok(
      result.activities.some((a) => a.includes("◈ Subagent Explore completed")),
    );
    assert.ok(
      !result.activities.some((a) => a.includes("SUBAGENT SECRET TEXT")),
    );

    assert.ok(plans.length > 0);
    assert.deepEqual(
      result.plan.map((p) => p.status),
      ["completed", "inProgress", "pending"],
    );

    assert.deepEqual(result.diff?.files, ["src/index.ts"]);
    assert.equal(result.diff?.added, 2);
    assert.equal(result.diff?.removed, 1);
    assert.equal(result.tokenUsage?.totalTokens, 14200);
    assert.equal(result.tokenUsage?.cachedInputTokens, 9000);
    assert.equal(result.costUsd, 0.0185);
  } finally {
    await session.close();
  }
});

test("ClaudeStreamSession applies model, effort, and permission mode only when they change, and read-only mode hard-denies mutating tools", async () => {
  const session = new ClaudeStreamSession(process.cwd(), mockSessionOptions);
  try {
    const first = await session.runTurn("first", {
      model: "sonnet",
      effort: "max",
      mode: "acceptEdits",
    });
    assert.match(
      first.text,
      /model=sonnet effort=max mode=acceptEdits deny=none/,
    );
    assert.equal(first.model, "Sonnet 5.5");

    // Haiku does not support max: effort is dropped rather than sent.
    const second = await session.runTurn("second", {
      model: "haiku",
      effort: "max",
      mode: "plan",
    });
    assert.match(second.text, /model=haiku effort=none mode=plan/);

    const seen = [];
    const readOnly = await session.runTurn("[need-readonly-write] audit", {
      mode: "readOnly",
      onInteractive: async (request) => {
        seen.push(request);
        return { kind: "toolPermission", decision: "accept" };
      },
    });
    assert.equal(seen.length, 0);
    assert.match(
      readOnly.text,
      /mode=default deny=Edit,Write,MultiEdit,NotebookEdit,Bash,WebFetch/,
    );
    assert.match(readOnly.text, /writeApproval=deny \(flag-deny\)/);
    assert.ok(
      readOnly.activities.some((a) => a.startsWith("● Declined (Write")),
    );

    // Leaving read-only clears the deny rules again.
    const after = await session.runTurn("after", { mode: "ask" });
    assert.match(after.text, /mode=default deny=none/);
  } finally {
    await session.close();
  }
});

test("ClaudeStreamSession pauses the turn deadline during approvals and forces session-only permission rules", async () => {
  const session = new ClaudeStreamSession(process.cwd(), {
    ...mockSessionOptions,
    turnTimeoutMs: 300,
  });
  try {
    const seen = [];
    const result = await session.runTurn("[need-cmd-approval] run tests", {
      onInteractive: async (request) => {
        seen.push(request);
        await new Promise((resolve) => setTimeout(resolve, 450));
        return { kind: "toolPermission", decision: "acceptForSession" };
      },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].kind, "toolPermission");
    assert.equal(seen[0].toolName, "Bash");
    assert.equal(seen[0].hasSessionSuggestions, true);
    assert.match(result.text, /cmdApproval=allow dest=session/);
    assert.ok(result.activities.some((a) => a === "● Ran ($ npm test)"));
  } finally {
    await session.close();
  }
});

test("ClaudeStreamSession bridges AskUserQuestion answers, ExitPlanMode choices, and fails closed on elicitation", async () => {
  const session = new ClaudeStreamSession(process.cwd(), mockSessionOptions);
  try {
    const questions = await session.runTurn("[ask-question] pick", {
      onInteractive: async (request) => {
        assert.equal(request.kind, "askUserQuestion");
        assert.equal(request.questions.length, 2);
        assert.equal(request.questions[1].multiSelect, true);
        return {
          kind: "askUserQuestion",
          answers: {
            "Which database?": "Postgres",
            "Which extras?": "Cache, Queue",
          },
        };
      },
    });
    assert.match(
      questions.text,
      /answers=\{"Which database\?":"Postgres","Which extras\?":"Cache, Queue"\}/,
    );

    const returned = await session.runTurn("[exit-plan] plan it", {
      mode: "plan",
      onInteractive: async (request) => {
        assert.equal(request.kind, "exitPlanMode");
        return { kind: "exitPlanMode", action: "returnPlan" };
      },
    });
    assert.equal(returned.planReturned, true);
    assert.equal(returned.diff, undefined);
    assert.ok(!returned.activities.some((a) => a.includes("ToolSearch")));
    assert.equal(returned.text, "# Plan\n\n1. Add README\n2. Add tests");

    const revised = await session.runTurn("[exit-plan] plan again", {
      mode: "plan",
      onInteractive: async () => ({
        kind: "exitPlanMode",
        action: "revise",
        feedback: "add docs",
      }),
    });
    assert.match(revised.text, /plan=deny:.*Feedback: add docs/);

    const approved = await session.runTurn("[exit-plan] go", {
      mode: "plan",
      onInteractive: async () => ({
        kind: "exitPlanMode",
        action: "approveAndExecute",
      }),
    });
    assert.match(approved.text, /plan=approved/);

    // Plan mode is re-applied on the next plan turn after Claude left it.
    const again = await session.runTurn("plan mode check", { mode: "plan" });
    assert.match(again.text, /mode=plan/);

    const elicitation = await session.runTurn("[need-elicitation] tools", {});
    assert.match(elicitation.text, /elicit=decline/);
  } finally {
    await session.close();
  }
});

test("ClaudeStreamSession interrupts gracefully, keeps the warm process, and supports mid-turn steering", async () => {
  const session = new ClaudeStreamSession(process.cwd(), mockSessionOptions);
  try {
    const ac = new AbortController();
    await assert.rejects(
      () =>
        session.runTurn("[slow] long work", {
          signal: ac.signal,
          onActivity: (a) => {
            if (a.phase === "tool" && !ac.signal.aborted) ac.abort();
          },
        }),
      (error) => error instanceof ClaudeStreamError && error.cancelled,
    );
    assert.equal(session.isActive(), true);

    let steered = false;
    const result = await session.runTurn("[wait-steer] keep going", {
      onActivity: (a) => {
        if (!steered && a.steerable) {
          steered = true;
          void session.steerTurn("focus on unit tests");
        }
      },
    });
    assert.match(result.text, /^Turn 2 /);
    assert.match(result.text, /steered=focus on unit tests/);
    assert.deepEqual(result.steeredNotes, ["focus on unit tests"]);
    assert.ok(
      result.activities.some((a) =>
        a.includes("↳ Steered: focus on unit tests"),
      ),
    );

    await assert.rejects(
      () => session.steerTurn("too late"),
      ClaudeStreamError,
    );
  } finally {
    await session.close();
  }
});

test("ClaudeStreamSession maps CLI auth failures to a sign-in hint", async () => {
  const session = new ClaudeStreamSession(process.cwd(), mockSessionOptions);
  try {
    await assert.rejects(
      () => session.runTurn("[auth-fail] hi", {}),
      /claude auth login/,
    );
  } finally {
    await session.close();
  }
});

test("runReview uses an isolated read-only process with disallowed tools and a git-only command filter", async () => {
  const session = new ClaudeStreamSession(process.cwd(), mockSessionOptions);
  try {
    const warm = await session.runTurn("warm up", {});
    assert.match(warm.text, /^Turn 1 /);

    const review = await session.runReview({
      target: { type: "custom", instructions: "[review-git] check" },
      model: "opus",
      effort: "high",
    });
    assert.match(
      review.text,
      /^Turn 1 \(model=opus effort=high mode=default deny=WebFetch /,
    );
    assert.match(
      review.text,
      /review disallowed=Edit,Write,MultiEdit,NotebookEdit,AskUserQuestion,ExitPlanMode/,
    );
    assert.match(review.text, /git=allow chained=deny edit=deny\(flag\)/);
    assert.equal(review.mode, "readOnly");

    // The warm session is untouched and continues its own conversation.
    const next = await session.runTurn("still warm", {});
    assert.match(next.text, /^Turn 2 /);
  } finally {
    await session.close();
  }
});

test("formatters handle diff, tokens, cost, and plan metadata in LLM context", () => {
  const diff = parseUnifiedDiffSummary(
    "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-old\n+new1\n+new2\n",
  );
  assert.equal(formatDiffBadge(diff), "+2 -1");
  assert.equal(
    formatTokenCount({
      totalTokens: 14200,
      inputTokens: 10000,
      cachedInputTokens: 0,
      outputTokens: 4200,
    }),
    "14.2k tok",
  );
  assert.equal(formatCostUsd(0.0185), "$0.0185");
  assert.equal(formatCostUsd(0), undefined);
  assert.match(formatBoundedDiffMarkdown("1\n2\n3\n4", 2), /2 more diff lines/);

  const ctx = buildContextContent({
    tagName: "claude_delegation",
    agentName: "Claude",
    task: "Plan auth",
    result: {
      text: "# Plan",
      model: "Opus 5.5",
      status: "completed",
      mode: "plan",
      diff,
      steeredNotes: ["Focus on src/a.ts"],
      planReturned: true,
    },
    metaLines: [
      "Claude produced the plan below in plan mode; it has not been implemented.",
    ],
  });
  assert.match(ctx, /mode="plan"/);
  assert.match(ctx, /has not been implemented/);
  assert.match(ctx, /Steering notes: Focus on src\/a\.ts/);
  assert.match(ctx, /Changed files \(\+2 -1\): src\/a\.ts/);
});

test("extension keeps /claude model, effort, agent, and mode sticky while claude tool overrides are single-turn", async () => {
  const handlers = new Map();
  const sentMessages = [];
  let command;
  let tool;
  createClaudeExtension(mockSessionOptions)({
    on(event, handler) {
      handlers.set(event, handler);
      return () => {};
    },
    registerMessageRenderer() {},
    registerTool(value) {
      tool = value;
    },
    registerCommand(_name, options) {
      command = options;
    },
    sendMessage(message, options) {
      sentMessages.push({ message, options });
    },
  });

  const selectCalls = [];
  const queued = [];
  const settingsScripts = [];
  const theme = { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t };
  const ctx = {
    cwd: process.cwd(),
    mode: "tui",
    hasUI: true,
    signal: undefined,
    ui: {
      theme,
      notify() {},
      async select(title, options, opts) {
        selectCalls.push({ title, options, opts });
        const matcher = queued.shift();
        if (matcher === undefined) return options[0];
        if (matcher === null) return undefined;
        return typeof matcher === "function" ? options.find(matcher) : matcher;
      },
      async input() {
        return undefined;
      },
      async editor() {
        return undefined;
      },
      custom: fakeCustom(theme, settingsScripts),
    },
  };

  try {
    // 1. Esc on a permission prompt declines that tool without aborting the turn.
    queued.push(null);
    await command.handler("[need-cmd-approval] check", ctx);
    assert.equal(selectCalls[0].opts?.blockedKind, "permission");
    assert.match(selectCalls[0].title, /npm test/);
    assert.deepEqual(selectCalls[0].options, [
      "Allow once",
      "Allow for session",
      "Decline",
      "Cancel turn",
    ]);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].message.customType, CUSTOM_MESSAGE_TYPE);
    assert.deepEqual(sentMessages[0].options, { triggerTurn: false });
    assert.match(
      sentMessages[0].message.details.responseText,
      /cmdApproval=deny/,
    );

    // 2. Set model, effort, mode, and agent in one visit.
    queued.push((o) => o === "Settings...", null);
    settingsScripts.push(async (panel) => {
      for (const key of [
        KEY.enter,
        ..."sonnet",
        KEY.enter,
        KEY.down,
        KEY.enter,
        "\x1b[A",
        KEY.enter, // effort → max
        KEY.down,
        " ", // mode → Accept edits
        KEY.down,
        KEY.enter,
        KEY.down,
        KEY.enter, // Agent → Explore
      ])
        panel.handleInput(key);
      for (
        let i = 0;
        i < 200 && !/Agent\s+Explore/.test(panel.render(100).join("\n"));
        i++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      panel.handleInput(KEY.esc);
    });
    const menuCallsBefore = selectCalls.length;
    await command.handler("", ctx);
    // Esc from settings returns to the action menu instead of closing.
    assert.equal(selectCalls.length - menuCallsBefore, 2);
    assert.match(
      selectCalls.at(-1).title,
      /Sonnet 5\.5 \(max\) · @Explore · Accept edits/,
    );

    await command.handler("sticky", ctx);
    assert.match(
      sentMessages[1].message.details.responseText,
      /model=sonnet effort=max mode=acceptEdits deny=none agent=Explore\): sticky/,
    );
    assert.equal(sentMessages[1].message.details.agent, "Explore");
    assert.equal(sentMessages[1].message.details.mode, "acceptEdits");

    // 3. Tool overrides are single-turn; an agent override runs in a separate process.
    const override = await tool.execute(
      "call-1",
      {
        task: "quick",
        model: "haiku",
        effort: "low",
        agent: "Plan",
        readOnly: true,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(override.isError, undefined);
    assert.match(
      override.content[0].text,
      /^Turn 1 \(model=haiku effort=low mode=default deny=Edit.* agent=Plan\)/,
    );

    // 4. Reset + tree rewind keep sticky preferences.
    queued.push((o) => o === "Reset session", null);
    await command.handler("", ctx);
    await handlers.get("session_tree")?.(
      { oldLeafId: "a", newLeafId: "b" },
      ctx,
    );
    await command.handler("after reset", ctx);
    assert.match(
      sentMessages[2].message.details.responseText,
      /^Turn 1 \(model=sonnet effort=max mode=acceptEdits deny=none agent=Explore\)/,
    );

    // 5. Commands... -> /plan runs in plan mode and returns the plan to Pi.
    ctx.ui.editor = async () => "Design caching";
    queued.push((o) => o === "Commands...");
    settingsScripts.push([KEY.down, KEY.enter]); // index 0 = /review, index 1 = /plan
    await command.handler("", ctx);
    assert.match(sentMessages[3].message.details.responseText, /mode=plan/);
    assert.equal(sentMessages[3].message.details.mode, "plan");

    // 6. Read-only mode via settings never prompts.
    queued.push((o) => o === "Settings...", null);
    settingsScripts.push([KEY.down, KEY.down, " ", " ", KEY.esc]);
    await command.handler("", ctx);
    const before = selectCalls.length;
    await command.handler("[need-cmd-approval] audit", ctx);
    assert.equal(selectCalls.length, before);
    assert.match(
      sentMessages[4].message.details.responseText,
      /deny=Edit.*cmdApproval=deny/,
    );
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
  }
});

test("buildPiContextPreamble renders a bounded, redacted transcript and skips earlier Claude delegations", () => {
  const messages = [
    { role: "compactionSummary", summary: "We set up the repo.", timestamp: 1 },
    { role: "user", content: "Why does login fail?", timestamp: 2 },
    {
      role: "assistant",
      timestamp: 3,
      content: [
        { type: "thinking", thinking: "private reasoning" },
        { type: "text", text: "Let me check auth.ts." },
        { type: "toolCall", name: "read", arguments: { path: "src/auth.ts" } },
        { type: "toolCall", name: "claude", arguments: { task: "old" } },
      ],
    },
    {
      role: "toolResult",
      toolName: "read",
      timestamp: 4,
      content: [
        { type: "text", text: "const key = 'sk-ant-api03-abcdefghijklmnop';" },
      ],
    },
    {
      role: "toolResult",
      toolName: "claude",
      timestamp: 5,
      content: [{ type: "text", text: "OLD CLAUDE RESULT" }],
    },
    {
      role: "custom",
      customType: "claude-delegation",
      timestamp: 6,
      content: "OLD SLASH RESULT",
    },
    {
      role: "bashExecution",
      command: "npm test",
      output: "1 failing",
      exitCode: 1,
      timestamp: 7,
    },
    {
      role: "user",
      content: [
        { type: "text", text: "Token expiry is wrong" },
        { type: "image" },
      ],
      timestamp: 8,
    },
  ];

  const full = buildContextPreamble(messages, {
    excludeToolName: "claude",
    excludeCustomType: CUSTOM_MESSAGE_TYPE,
  });
  assert.ok(full);
  assert.match(
    full.text,
    /^<pi_conversation>\nBackground from the user's Pi coding session/,
  );
  assert.match(
    full.text,
    /Summary of earlier conversation:\nWe set up the repo\./,
  );
  assert.match(full.text, /User:\nWhy does login fail\?/);
  assert.match(
    full.text,
    /Pi:\nLet me check auth\.ts\.\n→ read \{"path":"src\/auth\.ts"\}/,
  );
  assert.match(full.text, /← read result:\nconst key = 'sk-ant-<redacted>';/);
  assert.match(full.text, /User ran \$ npm test \(exit 1\):\n1 failing/);
  assert.match(full.text, /Token expiry is wrong\n\[image\]/);
  assert.doesNotMatch(
    full.text,
    /private reasoning|OLD CLAUDE RESULT|OLD SLASH RESULT|"task":"old"|abcdefghijklmnop/,
  );
  assert.equal(full.messageCount, 6);
  assert.equal(full.omittedCount, 0);
  assert.equal(full.latestTimestamp, 8);

  // Only messages newer than what the warm session already saw.
  const delta = buildContextPreamble(messages, {
    sinceTimestamp: 7,
    excludeToolName: "claude",
    excludeCustomType: CUSTOM_MESSAGE_TYPE,
  });
  assert.equal(delta?.messageCount, 1);
  assert.match(
    delta?.text ?? "",
    /continues the Pi context shared with you earlier/,
  );
  assert.equal(
    buildContextPreamble(messages, {
      sinceTimestamp: 8,
      excludeToolName: "claude",
      excludeCustomType: CUSTOM_MESSAGE_TYPE,
    }),
    undefined,
  );

  // Newest messages win when the budget is tight.
  const tight = buildContextPreamble(messages, {
    maxChars: 60,
    excludeToolName: "claude",
    excludeCustomType: CUSTOM_MESSAGE_TYPE,
  });
  assert.equal(tight?.messageCount, 1);
  assert.match(tight?.text ?? "", /\[5 earlier messages omitted\]/);
  assert.match(tight?.text ?? "", /Token expiry is wrong/);
});

test("the /claude context toggle shares the Pi conversation once per warm session and the tool can opt in per call", async () => {
  const handlers = new Map();
  const sent = [];
  let command;
  let tool;
  createClaudeExtension(mockSessionOptions)({
    on(event, handler) {
      handlers.set(event, handler);
      return () => {};
    },
    registerMessageRenderer() {},
    registerTool(value) {
      tool = value;
    },
    registerCommand(_name, options) {
      command = options;
    },
    sendMessage(message) {
      sent.push(message);
    },
  });

  const piMessages = [
    {
      role: "user",
      content: "The cache key ignores the tenant id.",
      timestamp: 10,
    },
    {
      role: "assistant",
      content: [{ type: "text", text: "Agreed, see cache.ts line 40." }],
      timestamp: 11,
    },
  ];
  const queued = [];
  const settingsScripts = [];
  const ctx = {
    cwd: process.cwd(),
    mode: "tui",
    hasUI: true,
    signal: undefined,
    sessionManager: {
      buildSessionProjection: () => ({ messages: [...piMessages] }),
    },
    ui: {
      notify() {},
      async select(_title, options) {
        const matcher = queued.shift();
        if (matcher === null) return undefined;
        return matcher ? options.find(matcher) : options[0];
      },
      async input() {
        return undefined;
      },
      async editor() {
        return undefined;
      },
      custom: fakeCustom(
        { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t },
        settingsScripts,
      ),
    },
  };

  try {
    // Off by default: only the task is sent.
    await command.handler("plain task", ctx);
    assert.doesNotMatch(sent[0].details.responseText, /pi_conversation/);
    assert.equal(sent[0].details.contextMessages, undefined);

    queued.push((o) => o === "Settings...", null);
    settingsScripts.push(["\x1b[A", " ", KEY.esc]);
    await command.handler("", ctx);

    await command.handler("fix the cache key", ctx);
    const first = sent[1].details;
    assert.match(first.responseText, /<pi_conversation>/);
    assert.match(first.responseText, /The cache key ignores the tenant id\./);
    assert.match(first.responseText, /Task:\nfix the cache key$/);
    assert.equal(first.contextMessages, 2);
    assert.equal(first.task, "fix the cache key");
    assert.match(sent[1].content, /Task: fix the cache key\n/);

    // The warm session already has those messages: only the new one is sent.
    piMessages.push({
      role: "user",
      content: "Also add a regression test.",
      timestamp: 12,
    });
    await command.handler("continue", ctx);
    const second = sent[2].details;
    assert.match(second.responseText, /continues the Pi context/);
    assert.match(second.responseText, /Also add a regression test\./);
    assert.doesNotMatch(second.responseText, /tenant id/);
    assert.equal(second.contextMessages, 1);

    // Nothing new: no preamble at all.
    await command.handler("again", ctx);
    assert.doesNotMatch(sent[3].details.responseText, /pi_conversation/);

    // After a reset the fresh process gets the full window again.
    queued.push((o) => o === "Reset session", null);
    await command.handler("", ctx);
    await command.handler("after reset", ctx);
    assert.match(
      sent[4].details.responseText,
      /tenant id[\s\S]*regression test/,
    );

    // Tool: context: false overrides the sticky toggle.
    const quiet = await tool.execute(
      "c1",
      { task: "no ctx", context: false },
      undefined,
      undefined,
      ctx,
    );
    assert.doesNotMatch(quiet.content[0].text, /pi_conversation/);
    assert.equal(quiet.details.contextMessages, undefined);
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
  }
});

test("pi-claude exposes initialize.commands, filters extraDenylist, supersedes /plan with built-in, and skips context on /compact", async () => {
  const handlers = new Map();
  const sent = [];
  let command;
  createClaudeExtension(mockSessionOptions)({
    on(event, handler) {
      handlers.set(event, handler);
      return () => {};
    },
    registerMessageRenderer() {},
    registerTool() {},
    registerCommand(_name, options) {
      command = options;
    },
    sendMessage(message) {
      sent.push(message);
    },
  });

  // Cold completions immediately expose built-ins (/review, /plan) without spawning Claude
  assert.deepEqual(
    command.getArgumentCompletions("/")?.map((c) => c.value),
    ["/review", "/plan "],
  );

  const piMessages = [
    { role: "user", content: "Prior Pi context message.", timestamp: 50 },
  ];
  const queued = [];
  const settingsScripts = [];
  const theme = { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t };
  const ctx = {
    cwd: process.cwd(),
    mode: "rpc",
    hasUI: true,
    signal: undefined,
    sessionManager: {
      buildSessionProjection: () => ({ messages: [...piMessages] }),
    },
    ui: {
      theme,
      notify() {},
      async select(_title, options) {
        const matcher = queued.shift();
        if (matcher === null) return undefined;
        return matcher ? options.find(matcher) : options[0];
      },
      async input() {
        return undefined;
      },
      async editor() {
        return undefined;
      },
      custom: fakeCustom(theme, settingsScripts),
    },
  };

  try {
    // Enable Share Pi conversation via TUI settings
    queued.push((o) => o === "Settings...", null);
    settingsScripts.push(["\x1b[A", " ", KEY.esc]);
    await command.handler("", { ...ctx, mode: "tui" });

    // Inline /claude /compact connects without sharing context or advancing the watermark.
    await command.handler("/compact focus on auth", ctx);
    assert.doesNotMatch(sent[0].details.responseText, /<pi_conversation>/);
    assert.match(sent[0].details.responseText, /: \/compact focus on auth$/);

    // Warm completions include discovered commands minus login (default denylist) and theme (Claude extraDenylist),
    // with built-in /plan winning over discovered /plan
    const warm = command.getArgumentCompletions("/");
    assert.deepEqual(
      warm?.map((c) => [c.value, c.description]),
      [
        ["/review", "Run a code review"],
        ["/plan ", "Explore and produce a plan without editing files"],
        ["/compact ", "Compact conversation history"],
        ["/review-security ", "Run security audit skill"],
        ["/init ", "Initialize CLAUDE.md"],
      ],
    );

    // Next slash command (/claude /review-security ...) keeps /review-security at index 0 and attaches unshared context after it!
    await command.handler("/review-security src/auth.ts", ctx);
    assert.match(
      sent[1].details.responseText,
      /: \/review-security src\/auth\.ts\n\n<pi_conversation>[\s\S]*Prior Pi context message\./,
    );

    // Inline /claude /plan uses native mode: "plan" one-shot without mutating sticky Ask mode
    await command.handler("/plan Add rate limiting", ctx);
    assert.equal(sent[2].details.mode, "plan");
    assert.match(sent[2].details.responseText, /mode=plan/);
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
  }
});

test("pi-claude mirrors ExitPlanMode plan into .agents/plans/ and surfaces Plan file", async () => {
  const tempRepo = mkdtempSync(join(tmpdir(), "pi-claude-plan-"));
  let tool;
  const handlers = new Map();
  const ext = createClaudeExtension(mockSessionOptions);
  ext({
    on(event, fn) {
      handlers.set(event, fn);
    },
    registerMessageRenderer() {},
    registerTool(def) {
      tool = def;
    },
    registerCommand() {},
    sendMessage() {},
  });

  const ctx = {
    cwd: tempRepo,
    hasUI: true,
    mode: "rpc",
    signal: undefined,
    sessionManager: { buildSessionProjection: () => ({ messages: [] }) },
    ui: {
      notify() {},
      async select() {
        return "Finish & return plan to Pi";
      },
      async input() {
        return undefined;
      },
      async editor() {
        return undefined;
      },
    },
  };

  try {
    const res = await tool.execute(
      "t-plan",
      { task: "[exit-plan] Plan auth refactor", mode: "plan" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(res.details.planReturned, true);
    assert.equal(res.details.planFiles?.length, 1);
    const rel = res.details.planFiles[0];
    assert.match(
      rel,
      /^\.agents\/plans\/\d{4}-\d{2}-\d{2}-\d{4}-claude-.*\.md$/,
    );
    assert.equal(
      readFileSync(join(tempRepo, rel), "utf8"),
      "# Plan\n\n1. Add README\n2. Add tests",
    );
    assert.match(res.content[0].text, new RegExp(`Plan file: ${rel}`));
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
    rmSync(tempRepo, { recursive: true, force: true });
  }
});
