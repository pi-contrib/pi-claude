// Deterministic mock of `claude -p --input-format stream-json --output-format stream-json`
// implementing the stdio control protocol used by pi-claude. Never talks to a network.
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const argValue = (flag) => {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
};
const disallowed = argValue("--disallowedTools") ?? "";
const agent = argValue("--agent") ?? "";
const sessionId = `mock-session-${process.pid}`;

const state = {
  model: "default",
  permissionMode: "default",
  effort: null,
  deny: [],
  turns: 0,
};

const models = [
  {
    value: "default",
    resolvedModel: "claude-opus-5-5",
    displayName: "Default (recommended)",
    description: "Opus 5.5 · Best for everyday, complex tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    value: "opus",
    resolvedModel: "claude-opus-5-5",
    displayName: "Opus",
    description: "Opus 5.5 · Best for everyday, complex tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    value: "sonnet",
    resolvedModel: "claude-sonnet-5-5",
    displayName: "Sonnet",
    description: "Sonnet 5.5 · Efficient for routine tasks",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    value: "haiku",
    resolvedModel: "claude-haiku-5-5",
    displayName: "Haiku",
    description: "Haiku 5.5 · Fastest for quick answers",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high"],
  },
];

const agents = [
  {
    name: "Explore",
    description: "Fast read-only search agent",
    model: "inherit",
  },
  { name: "Plan", description: "Software architect agent" },
  {
    name: "security-reviewer",
    description: "Reviews code for security issues",
    model: "sonnet",
  },
];

let nextRequestId = 1;
const pendingRequests = new Map();
let activeTurn = null;
const turnQueue = [];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(requestId, response) {
  send({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: requestId,
      ...(response === undefined ? {} : { response }),
    },
  });
}

function requestHost(request) {
  const id = `mock-req-${nextRequestId++}`;
  return new Promise((resolve) => {
    pendingRequests.set(id, resolve);
    send({ type: "control_request", request_id: id, request });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assistant(content, parent = null) {
  send({
    type: "assistant",
    parent_tool_use_id: parent,
    session_id: sessionId,
    message: { role: "assistant", model: "claude-opus-5-5", content },
  });
}

function toolResult(toolUseId, content, extra = {}, parent = null) {
  send({
    type: "user",
    parent_tool_use_id: parent,
    session_id: sessionId,
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: toolUseId,
          content,
          ...(extra.isError ? { is_error: true } : {}),
        },
      ],
    },
    ...(extra.toolUseResult ? { tool_use_result: extra.toolUseResult } : {}),
  });
}

function streamText(text) {
  send({
    type: "stream_event",
    parent_tool_use_id: null,
    event: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
  });
  for (const chunk of text.match(/.{1,16}/gs) ?? []) {
    send({
      type: "stream_event",
      parent_tool_use_id: null,
      event: {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: chunk },
      },
    });
  }
  send({
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "content_block_stop", index: 0 },
  });
  assistant([{ type: "text", text }]);
}

let toolCounter = 0;
const toolId = () => `toolu_mock_${++toolCounter}`;

async function canUseTool(toolName, input, extra = {}) {
  const denied =
    state.deny.includes(toolName) || disallowed.split(",").includes(toolName);
  if (denied)
    return {
      behavior: "deny",
      message: `Permission to use ${toolName} has been denied.`,
      flagDenied: true,
    };
  return requestHost({
    subtype: "can_use_tool",
    tool_name: toolName,
    display_name: toolName,
    input,
    tool_use_id: toolId(),
    ...extra,
  });
}

async function runTurn(turn) {
  const prompt = turn.prompt;
  const notes = [];
  state.turns += 1;
  const turnNo = state.turns;

  send({
    type: "system",
    subtype: "init",
    session_id: sessionId,
    model:
      models.find((m) => m.value === state.model)?.resolvedModel ?? state.model,
    permissionMode: state.permissionMode,
    cwd: process.cwd(),
  });

  // Thinking block with a readable headline.
  send({
    type: "stream_event",
    parent_tool_use_id: null,
    event: {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "" },
    },
  });
  send({
    type: "stream_event",
    parent_tool_use_id: null,
    event: {
      type: "content_block_delta",
      index: 0,
      delta: {
        type: "thinking_delta",
        thinking: "**Inspecting repository files**\nLooking around.",
      },
    },
  });
  assistant([
    {
      type: "thinking",
      thinking: "**Inspecting repository files**\nLooking around.",
      signature: "sig",
    },
  ]);

  if (prompt.includes("[auth-fail]")) {
    return {
      is_error: true,
      subtype: "success",
      result: "Not logged in · Please run /login",
    };
  }

  // Commentary before a tool call, then a read-only Bash call.
  streamText("Checking package.json first...");
  const catId = toolId();
  assistant([
    {
      type: "tool_use",
      id: catId,
      name: "Bash",
      input: { command: "cat package.json" },
    },
  ]);
  toolResult(catId, '{"name":"mock"}');

  if (prompt.includes("[with-todos]")) {
    const id = toolId();
    assistant([
      {
        type: "tool_use",
        id,
        name: "TodoWrite",
        input: {
          todos: [
            {
              content: "Inspect package.json",
              status: "completed",
              activeForm: "Inspecting",
            },
            {
              content: "Run tests",
              status: "in_progress",
              activeForm: "Running tests",
            },
            {
              content: "Summarize",
              status: "pending",
              activeForm: "Summarizing",
            },
          ],
        },
      },
    ]);
    toolResult(id, "Todos updated");
  }

  if (prompt.includes("[with-subagent]")) {
    const id = toolId();
    assistant([
      {
        type: "tool_use",
        id,
        name: "Agent",
        input: {
          subagent_type: "Explore",
          description: "Find config files",
          prompt: "find configs",
        },
      },
    ]);
    send({
      type: "system",
      subtype: "task_started",
      task_id: "t1",
      tool_use_id: id,
      description: "Find config files",
      subagent_type: "Explore",
    });
    assistant(
      [{ type: "text", text: "SUBAGENT SECRET TEXT should not leak" }],
      id,
    );
    const inner = toolId();
    assistant(
      [
        {
          type: "tool_use",
          id: inner,
          name: "Glob",
          input: { pattern: "**/*.json" },
        },
      ],
      id,
    );
    toolResult(inner, "package.json", {}, id);
    send({
      type: "system",
      subtype: "task_notification",
      task_id: "t1",
      tool_use_id: id,
      status: "completed",
      description: "Find config files",
      subagent_type: "Explore",
    });
    toolResult(id, [{ type: "text", text: "Found package.json" }]);
  }

  if (prompt.includes("[need-cmd-approval]")) {
    const decision = await canUseTool(
      "Bash",
      { command: "npm test", description: "Run tests" },
      {
        description: "Run tests",
        permission_suggestions: [
          {
            type: "addRules",
            rules: [{ toolName: "Bash", ruleContent: "npm test" }],
            behavior: "allow",
            destination: "localSettings",
          },
        ],
      },
    );
    const dests = (decision.updatedPermissions ?? [])
      .map((p) => p.destination)
      .join("+");
    notes.push(
      `cmdApproval=${decision.behavior}${dests ? ` dest=${dests}` : ""}${decision.interrupt ? " interrupt=true" : ""}`,
    );
    if (decision.interrupt)
      return {
        is_error: true,
        subtype: "error_during_execution",
        result: null,
        interrupted: true,
      };
    const id = toolId();
    assistant([
      { type: "tool_use", id, name: "Bash", input: { command: "npm test" } },
    ]);
    toolResult(
      id,
      decision.behavior === "allow"
        ? "ok"
        : `The user doesn't want to proceed with this tool use. ${decision.message ?? ""}`,
      { isError: decision.behavior !== "allow" },
    );
  }

  if (
    prompt.includes("[need-file-approval]") ||
    prompt.includes("[need-readonly-write]")
  ) {
    const input = {
      file_path: `${process.cwd()}/src/new.ts`,
      content: "export const a = 1;\nexport const b = 2;\n",
    };
    const decision = await canUseTool("Write", input, {
      blocked_path: input.file_path,
    });
    notes.push(
      `writeApproval=${decision.behavior}${decision.flagDenied ? " (flag-deny)" : ""}`,
    );
    const id = toolId();
    assistant([{ type: "tool_use", id, name: "Write", input }]);
    if (decision.behavior === "allow") {
      toolResult(id, "File created successfully", {
        toolUseResult: {
          type: "create",
          filePath: input.file_path,
          content: input.content,
          structuredPatch: [],
          originalFile: null,
        },
      });
    } else {
      toolResult(id, decision.message ?? "denied", { isError: true });
    }
  }

  if (prompt.includes("[with-diff]")) {
    const id = toolId();
    const input = {
      file_path: `${process.cwd()}/src/index.ts`,
      old_string: "old",
      new_string: "new1\nnew2",
    };
    assistant([{ type: "tool_use", id, name: "Edit", input }]);
    toolResult(id, "The file has been updated successfully.", {
      toolUseResult: {
        filePath: input.file_path,
        oldString: "old",
        newString: "new1\nnew2",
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
    });
  }

  if (prompt.includes("[ask-question]")) {
    const input = {
      questions: [
        {
          question: "Which database?",
          header: "DB",
          multiSelect: false,
          options: [
            { label: "Postgres", description: "Relational" },
            { label: "SQLite", description: "Embedded" },
          ],
        },
        {
          question: "Which extras?",
          header: "Extras",
          multiSelect: true,
          options: [
            { label: "Cache" },
            { label: "Queue" },
            { label: "Search" },
          ],
        },
      ],
    };
    const decision = await canUseTool("AskUserQuestion", input, {
      requires_user_interaction: true,
    });
    notes.push(
      decision.behavior === "allow"
        ? `answers=${JSON.stringify(decision.updatedInput?.answers ?? {})}`
        : `question=deny`,
    );
  }

  if (prompt.includes("[exit-plan]")) {
    const plan = "# Plan\n\n1. Add README\n2. Add tests";
    // Claude writes its own plan scratch file and uses the ToolSearch meta tool.
    const searchId = toolId();
    assistant([
      {
        type: "tool_use",
        id: searchId,
        name: "ToolSearch",
        input: { query: "select:ExitPlanMode" },
      },
    ]);
    toolResult(searchId, "found");
    const planPath = "/home/user/.claude/plans/mock-plan.md";
    const writeId = toolId();
    assistant([
      {
        type: "tool_use",
        id: writeId,
        name: "Write",
        input: { file_path: planPath, content: plan },
      },
    ]);
    toolResult(writeId, "File created successfully", {
      toolUseResult: {
        type: "create",
        filePath: planPath,
        content: plan,
        structuredPatch: [],
        originalFile: null,
      },
    });
    const decision = await canUseTool(
      "ExitPlanMode",
      { plan, planFilePath: "/tmp/plan.md" },
      { requires_user_interaction: true },
    );
    if (decision.interrupt)
      return {
        is_error: true,
        subtype: "error_during_execution",
        result: null,
        interrupted: true,
      };
    if (decision.behavior === "allow") {
      state.permissionMode = "default";
      send({
        type: "system",
        subtype: "status",
        status: null,
        permissionMode: "default",
      });
      notes.push("plan=approved");
    } else {
      notes.push(`plan=deny:${decision.message}`);
    }
  }

  if (prompt.includes("[need-elicitation]")) {
    const reply = await requestHost({
      subtype: "elicitation",
      mcp_server_name: "mock",
      message: "Need input",
    });
    notes.push(`elicit=${reply.action ?? reply.error ?? "?"}`);
  }

  if (prompt.includes("[review-git]")) {
    const safe = await canUseTool("Bash", { command: "git diff --staged" });
    const unsafe = await canUseTool("Bash", {
      command: "git diff && rm -rf build",
    });
    const edit = await canUseTool("Edit", {
      file_path: "a.ts",
      old_string: "a",
      new_string: "b",
    });
    notes.push(
      `git=${safe.behavior} chained=${unsafe.behavior} edit=${edit.behavior}${edit.flagDenied ? "(flag)" : ""}`,
    );
  }

  if (prompt.includes("[wait-steer]")) {
    const steer = await Promise.race([
      new Promise((resolve) => {
        turn.onSteer = resolve;
      }),
      sleep(3_000).then(() => null),
    ]);
    notes.push(`steered=${steer ?? "none"}`);
  }

  if (prompt.includes("[slow]")) {
    const interrupted = await Promise.race([
      new Promise((resolve) => {
        turn.onInterrupt = () => resolve(true);
      }),
      sleep(5_000).then(() => false),
    ]);
    if (interrupted)
      return {
        is_error: true,
        subtype: "error_during_execution",
        result: null,
        interrupted: true,
      };
  }

  const isReview = disallowed.includes("Edit");
  const summary = `Turn ${turnNo} (model=${state.model} effort=${state.effort ?? "none"} mode=${state.permissionMode} deny=${state.deny.join(",") || "none"} agent=${agent || "none"}${isReview ? ` review disallowed=${disallowed}` : ""})${notes.length ? ` [${notes.join(" ")}]` : ""}: ${prompt}`;
  streamText(summary);
  return { is_error: false, subtype: "success", result: summary };
}

async function processTurns() {
  if (activeTurn) return;
  const next = turnQueue.shift();
  if (!next) return;
  activeTurn = next;
  const started = Date.now();
  let outcome;
  try {
    outcome = await runTurn(next);
  } catch (error) {
    outcome = {
      is_error: true,
      subtype: "error_during_execution",
      result: String(error),
    };
  }
  send({
    type: "result",
    subtype: outcome.subtype,
    is_error: outcome.is_error,
    result: outcome.result,
    duration_ms: Math.max(1, Date.now() - started),
    session_id: sessionId,
    total_cost_usd: outcome.is_error ? 0 : 0.0185,
    usage: outcome.is_error
      ? {}
      : {
          input_tokens: 1200,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 9000,
          output_tokens: 4000,
        },
    terminal_reason: outcome.interrupted ? "aborted_tools" : "completed",
  });
  activeTurn = null;
  void processTurns();
}

function handleControlRequest(requestId, request) {
  switch (request.subtype) {
    case "initialize":
      respond(requestId, {
        models,
        agents,
        current_permission_mode: state.permissionMode,
        commands: [
          {
            name: "compact",
            description: "Compact conversation history",
            argumentHint: "[instructions]",
          },
          {
            name: "plan",
            description: "Discovered plan command (superseded by built-in)",
          },
          {
            name: "review-security",
            description: "Run security audit skill",
            argumentHint: "<scope>",
          },
          {
            name: "init",
            description: "Initialize CLAUDE.md",
          },
          {
            name: "login",
            description: "Sign in to Claude",
          },
          {
            name: "theme",
            description: "Switch terminal theme",
          },
        ],
        pid: process.pid,
      });
      return;
    case "list_models":
      respond(requestId, { models });
      return;
    case "set_model":
      state.model = request.model ?? "default";
      respond(requestId, { model: state.model });
      return;
    case "set_permission_mode":
      state.permissionMode = request.mode;
      respond(requestId, { mode: state.permissionMode });
      send({
        type: "system",
        subtype: "status",
        status: null,
        permissionMode: state.permissionMode,
      });
      return;
    case "apply_flag_settings": {
      const settings = request.settings ?? {};
      if ("effortLevel" in settings) state.effort = settings.effortLevel;
      if (settings.permissions && Array.isArray(settings.permissions.deny))
        state.deny = settings.permissions.deny;
      respond(requestId);
      return;
    }
    case "interrupt":
      respond(requestId, { still_queued: [] });
      activeTurn?.onInterrupt?.();
      for (const resolve of pendingRequests.values())
        resolve({ behavior: "deny", message: "interrupted", interrupt: true });
      pendingRequests.clear();
      return;
    case "get_workspace_diff":
      respond(requestId, {
        diff: {
          stats: { filesCount: 0, linesAdded: 0, linesRemoved: 0 },
          hunks: [],
        },
      });
      return;
    default:
      send({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: requestId,
          error: `Unknown subtype ${request.subtype}`,
        },
      });
  }
}

const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    handleControlRequest(message.request_id, message.request ?? {});
    return;
  }
  if (message.type === "control_response") {
    const response = message.response ?? {};
    const resolve = pendingRequests.get(response.request_id);
    if (resolve) {
      pendingRequests.delete(response.request_id);
      resolve(
        response.subtype === "error"
          ? { error: response.error }
          : (response.response ?? {}),
      );
    }
    return;
  }
  if (message.type === "user") {
    const text = (message.message?.content ?? [])
      .map((c) => c.text ?? "")
      .join("");
    if (activeTurn?.onSteer) {
      const resolve = activeTurn.onSteer;
      activeTurn.onSteer = undefined;
      resolve(text);
      return;
    }
    turnQueue.push({ prompt: text });
    void processTurns();
  }
});
lines.on("close", () => process.exit(0));
