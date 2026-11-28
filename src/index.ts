import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  type AgentToolUpdateCallback,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  DynamicBorder,
  defineTool,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionToolContext,
  formatSize,
  getMarkdownTheme,
  type KeybindingsManager,
  type Theme,
  truncateHead,
  truncateToVisualLines,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  type Component,
  Container,
  Markdown,
  type SelectItem,
  SelectList,
  type SelectListTheme,
  type SettingItem,
  SettingsList,
  type SettingsListTheme,
  Spacer,
  Text,
  type TUI,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import {
  type AskUserQuestionItem,
  type ClaudePermissionMode,
  ClaudeStreamError,
  ClaudeStreamSession,
  type ClaudeStreamSessionOptions,
  type DelegationActivity,
  type DelegationResult,
  EFFORT_LEVELS,
  formatPermissionBadge,
  formatPermissionDetails,
  formatPermissionMode,
  formatReviewTargetLabel,
  formatTurnStatus,
  type InteractiveRequest,
  type InteractiveResponse,
  PERMISSION_MODES,
  type PlanStep,
  type ReviewTarget,
  redactSecrets,
  type TokenUsageSummary,
  type ToolPermissionDecision,
  type TurnDiffSummary,
} from "./stream-json-client.ts";

const execFileAsync = promisify(execFile);

export const CUSTOM_MESSAGE_TYPE = "claude-delegation";
const TOOL_PREVIEW_LINES = 15;
const LIVE_PREVIEW_LINES = 6;
const LIVE_ACTIVITY_LINES = 4;
const LIVE_PLAN_LINES = 5;
const EXPANDED_DIFF_MAX_LINES = 80;
const PLAN_PREVIEW_LINES = 24;
const OTHER_ANSWER = "Other (type custom answer)...";
const DONE_SELECTING = "Done selecting";

const reviewTargetSchema = Type.Object({
  target: Type.Union([
    Type.Literal("uncommittedChanges"),
    Type.Literal("baseBranch"),
    Type.Literal("commit"),
    Type.Literal("custom"),
  ]),
  branch: Type.Optional(
    Type.String({
      description: "Base branch name when target is 'baseBranch'.",
    }),
  ),
  sha: Type.Optional(
    Type.String({ description: "Commit SHA when target is 'commit'." }),
  ),
  title: Type.Optional(
    Type.String({
      description: "Optional commit subject/label when target is 'commit'.",
    }),
  ),
  instructions: Type.Optional(
    Type.String({
      description: "Custom review instructions when target is 'custom'.",
    }),
  ),
});

const claudeParameters = Type.Object({
  task: Type.Optional(
    Type.String({
      description:
        "The task to delegate to the Claude Code CLI agent (claude). Required unless 'review' is specified.",
    }),
  ),
  review: Type.Optional(reviewTargetSchema),
  model: Type.Optional(
    Type.String({
      description:
        "Optional single-turn Claude model override (e.g. opus, sonnet, haiku); does not change the sticky model.",
    }),
  ),
  effort: Type.Optional(
    Type.String({
      description:
        "Optional single-turn reasoning effort override (low, medium, high, xhigh, max).",
    }),
  ),
  agent: Type.Optional(
    Type.String({
      description:
        "Optional single-turn Claude agent persona (e.g. Explore, Plan, or a .claude/agents name). Runs in a separate ephemeral Claude process.",
    }),
  ),
  mode: Type.Optional(
    Type.Union(
      [
        Type.Literal("ask"),
        Type.Literal("acceptEdits"),
        Type.Literal("plan"),
        Type.Literal("readOnly"),
      ],
      {
        description:
          "Permission mode for this call: ask (prompt for tools), acceptEdits (auto-accept file edits), plan (plan only, returns the plan), readOnly (deny all mutating tools).",
      },
    ),
  ),
  readOnly: Type.Optional(
    Type.Boolean({
      description: "Shorthand for mode: 'readOnly'.",
    }),
  ),
  newSession: Type.Optional(
    Type.Boolean({
      description: "Reset the warm Claude session before running this task.",
    }),
  ),
  context: Type.Optional(
    Type.Boolean({
      description:
        "Share the recent Pi conversation with Claude as background (bounded and redacted). Defaults to the sticky /claude context setting.",
    }),
  ),
});

type DelegationContext = Pick<
  ExtensionToolContext | ExtensionCommandContext,
  "cwd" | "ui" | "hasUI" | "signal" | "mode"
>;

export type ClaudeToolPartialDetails = {
  partial: true;
  phase: DelegationActivity["phase"];
  statusText: string;
  model?: string;
  effort?: string;
  agent?: string;
  mode?: ClaudePermissionMode;
  activities: string[];
  plan?: PlanStep[];
  preview?: string;
};

export type ClaudeDelegationDetails = {
  partial?: false;
  delegated: true;
  task: string;
  model?: string;
  effort?: string;
  agent?: string;
  mode?: ClaudePermissionMode;
  status?: string;
  activities: string[];
  plan?: PlanStep[];
  diff?: TurnDiffSummary;
  tokenUsage?: TokenUsageSummary;
  costUsd?: number;
  steeredNotes?: string[];
  planReturned?: boolean;
  contextMessages?: number;
  contextOmitted?: number;
  responseText: string;
  durationMs?: number;
};

type ClaudeToolDetails = ClaudeToolPartialDetails | ClaudeDelegationDetails;

type ToolTimerState = {
  startedAt?: number;
  endedAt?: number;
  interval?: NodeJS.Timeout;
};

export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${remainder}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

export function formatModelBadge(
  model: string | undefined,
  effort: string | undefined,
): string | undefined {
  if (!model) return effort ? `(${effort})` : undefined;
  return effort ? `${model} (${effort})` : model;
}

export function formatAgentBadge(
  agent: string | undefined,
): string | undefined {
  return agent ? `@${agent}` : undefined;
}

export function formatTokenCount(
  tokenUsage: TokenUsageSummary | undefined,
): string | undefined {
  const total = tokenUsage?.totalTokens;
  if (typeof total !== "number" || total <= 0) return undefined;
  if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M tok`;
  if (total >= 1_000) return `${(total / 1_000).toFixed(1)}k tok`;
  return `${total} tok`;
}

export function formatCostUsd(costUsd: number | undefined): string | undefined {
  if (typeof costUsd !== "number" || !(costUsd > 0)) return undefined;
  return `$${costUsd < 1 ? costUsd.toFixed(4) : costUsd.toFixed(2)}`;
}

export function formatDiffBadge(
  diff: TurnDiffSummary | undefined,
): string | undefined {
  if (!diff || (diff.added === 0 && diff.removed === 0)) return undefined;
  return `+${diff.added} -${diff.removed}`;
}

export function formatPlanStepLine(step: PlanStep): string {
  const glyph =
    step.status === "completed"
      ? "✓"
      : step.status === "inProgress"
        ? "▸"
        : "○";
  return `${glyph} ${step.step}`;
}

export function formatBoundedDiffMarkdown(
  diffText: string,
  maxLines = EXPANDED_DIFF_MAX_LINES,
): string {
  const lines = diffText.replace(/\r/g, "").split("\n");
  if (lines.length <= maxLines) {
    return `\`\`\`diff\n${lines.join("\n")}\n\`\`\``;
  }
  const hidden = lines.length - maxLines;
  return `\`\`\`diff\n${lines.slice(0, maxLines).join("\n")}\n\`\`\`\n_… ${hidden} more diff lines_`;
}

function formatCompactLine(text: string, maxLength = 100): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLength
    ? `${oneLine.slice(0, Math.max(0, maxLength - 3))}...`
    : oneLine;
}

function attr(name: string, value: string | undefined): string | undefined {
  return value ? `${name}="${value.replaceAll('"', "'")}"` : undefined;
}

/** Build a safe, size-bounded string for Pi's LLM context. */
export function buildContextContent(
  task: string,
  result: Pick<
    DelegationResult,
    "text" | "model" | "effort" | "status" | "diff" | "steeredNotes"
  > &
    Partial<Pick<DelegationResult, "agent" | "planReturned">>,
  mode: ClaudePermissionMode,
): string {
  const attrs = [
    attr("model", result.model),
    attr("effort", result.effort),
    attr("agent", result.agent),
    attr("mode", mode),
    `status="${result.status}"`,
  ]
    .filter(Boolean)
    .join(" ");

  const metaLines: string[] = [];
  if (result.planReturned) {
    metaLines.push(
      "Claude produced the plan below in plan mode; it has not been implemented.",
    );
  }
  if (result.steeredNotes && result.steeredNotes.length > 0) {
    metaLines.push(`Steering notes: ${result.steeredNotes.join(" | ")}`);
  }
  if (result.diff && result.diff.files.length > 0) {
    const stats = formatDiffBadge(result.diff);
    const fileList = result.diff.files.slice(0, 12).join(", ");
    const extra =
      result.diff.files.length > 12
        ? ` (+${result.diff.files.length - 12} more)`
        : "";
    metaLines.push(
      `Changed files${stats ? ` (${stats})` : ""}: ${fileList}${extra}`,
    );
  }

  const metaSection =
    metaLines.length > 0 ? `\n${metaLines.join("\n")}\n` : "\n";
  const body = result.text || `(Claude: ${formatTurnStatus(result.status)}.)`;
  const raw = `<claude_delegation ${attrs}>\nTask: ${task}${metaSection}\nResponse:\n${body}\n</claude_delegation>`;
  return truncateForLlm(raw);
}

export function truncateForLlm(text: string): string {
  const truncated = truncateHead(text, {
    maxBytes: DEFAULT_MAX_BYTES,
    maxLines: DEFAULT_MAX_LINES,
  });
  if (!truncated.truncated) return truncated.content;
  return `${truncated.content}\n\n[Output truncated: ${truncated.outputLines} of ${truncated.totalLines} lines (${formatSize(truncated.outputBytes)} of ${formatSize(truncated.totalBytes)})]`;
}

export const PI_CONTEXT_MAX_CHARS = 24_000;
const PI_CONTEXT_MESSAGE_CHARS = 4_000;
const PI_CONTEXT_TOOL_RESULT_CHARS = 1_500;
const PI_CONTEXT_TOOL_ARGS_CHARS = 200;

/** Minimal structural view of Pi's model-visible messages. */
type PiContextMessage = {
  role?: string;
  content?: unknown;
  timestamp?: number;
  toolName?: string;
  customType?: string;
  command?: string;
  output?: string;
  exitCode?: number;
  summary?: string;
};

export type PiContextPreamble = {
  text: string;
  messageCount: number;
  omittedCount: number;
  latestTimestamp?: number;
};

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max
    ? `${trimmed.slice(0, max)}\n[… ${trimmed.length - max} more chars]`
    : trimmed;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const block = part as { type?: string; text?: string };
      if (block.type === "text") return block.text ?? "";
      if (block.type === "image") return "[image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** Render one Pi message as transcript text; undefined to skip it. */
function renderPiMessage(message: PiContextMessage): string | undefined {
  switch (message.role) {
    case "user": {
      const text = contentText(message.content);
      return text.trim()
        ? `User:\n${clip(text, PI_CONTEXT_MESSAGE_CHARS)}`
        : undefined;
    }
    case "assistant": {
      const parts: string[] = [];
      for (const part of Array.isArray(message.content)
        ? message.content
        : []) {
        const block = part as {
          type?: string;
          text?: string;
          name?: string;
          arguments?: unknown;
        };
        if (block.type === "text" && block.text?.trim()) {
          parts.push(clip(block.text, PI_CONTEXT_MESSAGE_CHARS));
        } else if (block.type === "toolCall" && block.name !== "claude") {
          const args = clip(
            JSON.stringify(block.arguments ?? {}),
            PI_CONTEXT_TOOL_ARGS_CHARS,
          ).replace(/\n\[… \d+ more chars\]$/, "…");
          parts.push(`→ ${block.name ?? "tool"} ${args}`);
        }
      }
      return parts.length > 0 ? `Pi:\n${parts.join("\n")}` : undefined;
    }
    case "toolResult": {
      if (message.toolName === "claude") return undefined;
      const text = contentText(message.content);
      return text.trim()
        ? `← ${message.toolName ?? "tool"} result:\n${clip(text, PI_CONTEXT_TOOL_RESULT_CHARS)}`
        : undefined;
    }
    case "bashExecution": {
      const exit =
        typeof message.exitCode === "number"
          ? ` (exit ${message.exitCode})`
          : "";
      return `User ran $ ${message.command ?? ""}${exit}:\n${clip(message.output ?? "", PI_CONTEXT_TOOL_RESULT_CHARS)}`;
    }
    case "custom": {
      if (message.customType === CUSTOM_MESSAGE_TYPE) return undefined;
      const text = contentText(message.content);
      return text.trim()
        ? `Note (${message.customType ?? "extension"}):\n${clip(text, PI_CONTEXT_TOOL_RESULT_CHARS)}`
        : undefined;
    }
    case "compactionSummary":
    case "branchSummary":
      return message.summary?.trim()
        ? `Summary of earlier conversation:\n${clip(message.summary, PI_CONTEXT_MESSAGE_CHARS)}`
        : undefined;
    default:
      return undefined;
  }
}

/**
 * Build a bounded, redacted transcript of the Pi conversation (newest messages
 * win) to hand Claude as background. Messages at or before `sinceTimestamp`
 * were already shared with the warm session and are skipped. Earlier Claude
 * delegations are omitted because Claude already has them.
 */
export function buildPiContextPreamble(
  messages: readonly unknown[],
  options: { maxChars?: number; sinceTimestamp?: number } = {},
): PiContextPreamble | undefined {
  const maxChars = options.maxChars ?? PI_CONTEXT_MAX_CHARS;
  const fresh = (messages as PiContextMessage[]).filter(
    (message) =>
      options.sinceTimestamp === undefined ||
      typeof message.timestamp !== "number" ||
      message.timestamp > options.sinceTimestamp,
  );
  const rendered: string[] = [];
  let used = 0;
  let omitted = 0;
  let latestTimestamp: number | undefined;
  for (let i = fresh.length - 1; i >= 0; i -= 1) {
    const message = fresh[i];
    const text = renderPiMessage(message);
    if (typeof message.timestamp === "number") {
      latestTimestamp = Math.max(latestTimestamp ?? 0, message.timestamp);
    }
    if (!text) continue;
    if (used + text.length > maxChars) {
      omitted = fresh
        .slice(0, i + 1)
        .filter((m) => renderPiMessage(m) !== undefined).length;
      break;
    }
    rendered.unshift(redactSecrets(text));
    used += text.length + 2;
  }
  if (rendered.length === 0) return undefined;
  const header = [
    "Background from the user's Pi coding session (another coding agent working in this same repository). Use it for context only; the task that follows is what to do.",
    options.sinceTimestamp !== undefined
      ? "This continues the Pi context shared with you earlier in this session."
      : undefined,
    omitted > 0 ? `[${omitted} earlier messages omitted]` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    text: `<pi_conversation>\n${header}\n\n${rendered.join("\n\n")}\n</pi_conversation>`,
    messageCount: rendered.length,
    omittedCount: omitted,
    latestTimestamp,
  };
}

/** Prefix the task with shared Pi context, if any. */
export function withPiContext(
  task: string,
  preamble: PiContextPreamble | undefined,
): string {
  return preamble ? `${preamble.text}\n\nTask:\n${task}` : task;
}

const PERMISSION_CHOICES: ReadonlyArray<{
  label: string;
  decision: ToolPermissionDecision;
}> = [
  { label: "Allow once", decision: "accept" },
  { label: "Allow for session", decision: "acceptForSession" },
  { label: "Decline", decision: "decline" },
  { label: "Cancel turn", decision: "cancel" },
];

const PLAN_CHOICES: ReadonlyArray<{
  label: string;
  action: "returnPlan" | "approveAndExecute" | "revise" | "cancel";
}> = [
  { label: "Finish & return plan to Pi", action: "returnPlan" },
  { label: "Approve & execute in Claude", action: "approveAndExecute" },
  { label: "Revise plan...", action: "revise" },
  { label: "Cancel turn", action: "cancel" },
];

const MODE_DESCRIPTIONS: Record<ClaudePermissionMode, string> = {
  ask: "prompt in Pi before tools that need approval",
  acceptEdits: "auto-accept file edits, prompt for everything else",
  plan: "explore and plan only; return or approve the plan",
  readOnly: "deny every mutating tool, no prompts",
};

function delegationHeader(
  status: string | undefined,
  failed: boolean,
): { icon: string; label: string; color: "success" | "warning" | "error" } {
  if (failed || status === "failed")
    return { icon: "✗", label: "Failed", color: "error" };
  if (status === "interrupted")
    return { icon: "✗", label: "Cancelled", color: "error" };
  if (status === "completed")
    return { icon: "✓", label: "Completed", color: "success" };
  return { icon: "◆", label: "Finished", color: "warning" };
}

class MarkdownPreviewComponent implements Component {
  private readonly markdown: Markdown;
  private readonly maxVisualLines: number;
  private readonly formatHint: (hidden: number) => string;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  constructor(
    text: string,
    theme: Theme,
    maxVisualLines: number,
    formatHint: (hidden: number) => string,
  ) {
    this.markdown = new Markdown(text, 0, 0, getMarkdownTheme(), {
      color: (value) => theme.fg("toolOutput", value),
    });
    this.maxVisualLines = maxVisualLines;
    this.formatHint = formatHint;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.markdown.invalidate();
  }

  render(width: number): string[] {
    if (this.cachedWidth === width && this.cachedLines) {
      return this.cachedLines;
    }
    const rendered = this.markdown.render(width);
    if (rendered.length <= this.maxVisualLines) {
      this.cachedWidth = width;
      this.cachedLines = [...rendered];
      return this.cachedLines;
    }
    const hidden = rendered.length - this.maxVisualLines;
    this.cachedWidth = width;
    this.cachedLines = [
      ...rendered.slice(0, this.maxVisualLines),
      truncateToWidth(this.formatHint(hidden), width),
    ];
    return this.cachedLines;
  }
}

function planColor(step: PlanStep): "success" | "accent" | "dim" {
  return step.status === "completed"
    ? "success"
    : step.status === "inProgress"
      ? "accent"
      : "dim";
}

class ClaudeLivePanel implements Component {
  private static readonly SPINNER = ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"];
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly task: string;
  private readonly onCancel: () => void;
  private readonly onSteer?: () => void;
  private readonly startedAt = Date.now();
  private readonly timer: NodeJS.Timeout;
  private readonly topBorder: DynamicBorder;
  private readonly bottomBorder: DynamicBorder;
  private frame = 0;
  private expanded = false;
  private activity: DelegationActivity;

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    task: string,
    initial: {
      model?: string;
      effort?: string;
      agent?: string;
      mode: ClaudePermissionMode;
    },
    onCancel: () => void,
    onSteer?: () => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.task = task;
    this.onCancel = onCancel;
    this.onSteer = onSteer;
    this.activity = {
      phase: "starting",
      text: "Starting Claude Code",
      model: initial.model,
      effort: initial.effort,
      agent: initial.agent,
      mode: initial.mode,
      activities: [],
      plan: [],
      steerable: false,
    };
    const borderColor = (s: string) => theme.fg("accent", s);
    this.topBorder = new DynamicBorder(borderColor);
    this.bottomBorder = new DynamicBorder(borderColor);
    this.timer = setInterval(() => {
      this.frame += 1;
      this.tui.requestRender();
    }, 120);
    this.timer.unref();
  }

  update(activity: DelegationActivity): void {
    this.activity = {
      ...activity,
      model: activity.model ?? this.activity.model,
      effort: activity.effort ?? this.activity.effort,
      agent: activity.agent ?? this.activity.agent,
      mode: activity.mode ?? this.activity.mode,
    };
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.onCancel();
      return;
    }
    if (this.keybindings.matches(data, "app.tools.expand")) {
      this.expanded = !this.expanded;
      this.tui.requestRender();
      return;
    }
    if (
      (data === "\r" || data === "\n") &&
      this.activity.steerable &&
      this.onSteer
    ) {
      this.onSteer();
    }
  }

  invalidate(): void {
    this.topBorder.invalidate();
    this.bottomBorder.invalidate();
  }

  dispose(): void {
    clearInterval(this.timer);
  }

  render(width: number): string[] {
    const innerWidth = Math.max(10, width - 2);
    const elapsed = formatDuration(Date.now() - this.startedAt);
    const isBlocked =
      this.activity.phase === "permission" ||
      this.activity.phase === "question";
    const isCancelling = this.activity.phase === "cancelling";
    const glyph = isBlocked
      ? this.theme.fg("warning", "⚠")
      : this.theme.fg(
          isCancelling ? "dim" : "accent",
          ClaudeLivePanel.SPINNER[this.frame % ClaudeLivePanel.SPINNER.length],
        );

    const headerParts = [
      `${glyph} ${this.theme.bold(this.theme.fg("accent", "Claude"))}`,
    ];
    const badge = formatModelBadge(this.activity.model, this.activity.effort);
    if (badge) headerParts.push(this.theme.fg("text", badge));
    const agentBadge = formatAgentBadge(this.activity.agent);
    if (agentBadge) headerParts.push(this.theme.fg("accent", agentBadge));
    const modeBadge = formatPermissionBadge(this.activity.mode);
    if (modeBadge) headerParts.push(this.theme.fg("muted", modeBadge));
    const phaseLabel =
      this.activity.phase === "permission"
        ? this.theme.fg(
            "warning",
            `Waiting for approval: ${this.activity.text}`,
          )
        : this.activity.phase === "question"
          ? this.theme.fg(
              "warning",
              `Waiting for answer: ${this.activity.text}`,
            )
          : isCancelling
            ? this.theme.fg("dim", "Cancelling...")
            : this.theme.fg("muted", this.activity.text);
    headerParts.push(phaseLabel);
    headerParts.push(this.theme.fg("dim", elapsed));

    const lines: string[] = [
      ...this.topBorder.render(width),
      ` ${truncateToWidth(headerParts.join(this.theme.fg("dim", " · ")), innerWidth)}`,
      ` ${truncateToWidth(this.theme.fg("dim", `▸ ${formatCompactLine(this.task, innerWidth)}`), innerWidth)}`,
    ];

    if (this.activity.plan.length > 0) {
      lines.push("");
      const planSteps = this.expanded
        ? this.activity.plan
        : this.activity.plan.slice(0, LIVE_PLAN_LINES);
      for (const planStep of planSteps) {
        lines.push(
          ` ${truncateToWidth(this.theme.fg(planColor(planStep), formatPlanStepLine(planStep)), innerWidth)}`,
        );
      }
      if (!this.expanded && this.activity.plan.length > LIVE_PLAN_LINES) {
        lines.push(
          ` ${truncateToWidth(this.theme.fg("dim", `… ${this.activity.plan.length - LIVE_PLAN_LINES} more`), innerWidth)}`,
        );
      }
    }

    const recentSteps = this.expanded
      ? this.activity.activities
      : this.activity.activities.slice(-LIVE_ACTIVITY_LINES);
    if (recentSteps.length > 0) {
      lines.push("");
      for (const step of recentSteps) {
        lines.push(
          ` ${truncateToWidth(this.theme.fg("muted", step), innerWidth)}`,
        );
      }
    }

    const preview = this.activity.preview?.trim();
    if (preview) {
      lines.push("");
      const { visualLines } = truncateToVisualLines(
        preview,
        LIVE_PREVIEW_LINES,
        innerWidth,
        0,
        "end",
      );
      for (const line of visualLines) {
        lines.push(
          ` ${truncateToWidth(this.theme.fg("toolOutput", line), innerWidth)}`,
        );
      }
    }

    const stepsHint = this.expanded
      ? "ctrl+o to collapse steps"
      : "ctrl+o to expand steps";
    const footerHint =
      this.activity.steerable && this.onSteer
        ? `enter to steer · ${stepsHint} · esc to cancel`
        : `${stepsHint} · esc to cancel`;
    lines.push("");
    lines.push(
      ` ${truncateToWidth(this.theme.fg("dim", footerHint), innerWidth)}`,
    );
    lines.push(...this.bottomBorder.render(width));
    return lines;
  }
}

const MENU_ACTIONS = [
  "Delegate task...",
  "Plan task...",
  "Run code review...",
  "Settings...",
] as const;
const RESET_ACTION = "Reset session";

type SettingsSnapshot = {
  modelId?: string;
  effort?: string;
  agent?: string;
  mode: ClaudePermissionMode;
  shareContext: boolean;
};

export type SettingsBindings = {
  current: () => SettingsSnapshot;
  setModel: (modelId: string) => void;
  setEffort: (effort: string | undefined) => void;
  setAgent: (agent: string | undefined) => void;
  setMode: (mode: ClaudePermissionMode) => void;
  setShareContext: (enabled: boolean) => void;
};

const DEFAULT_VALUE = "default";
const NO_AGENT = "none";

function settingsListTheme(theme: Theme): SettingsListTheme {
  return {
    label: (text, selected) => (selected ? theme.fg("accent", text) : text),
    value: (text, selected) =>
      selected ? theme.fg("accent", text) : theme.fg("muted", text),
    description: (text) => theme.fg("dim", text),
    cursor: theme.fg("accent", "→ "),
    hint: (text) => theme.fg("dim", text),
  };
}

function selectListTheme(theme: Theme): SelectListTheme {
  return {
    selectedPrefix: (text) => theme.fg("accent", text),
    selectedText: (text) => theme.fg("accent", text),
    description: (text) => theme.fg("muted", text),
    scrollInfo: (text) => theme.fg("muted", text),
    noMatch: (text) => theme.fg("muted", text),
  };
}

/** Titled picker shown as a SettingsList submenu (Esc returns to the list). */
class PickerSubmenu extends Container {
  private readonly list: SelectList;

  constructor(
    theme: Theme,
    title: string,
    description: string,
    items: SelectItem[],
    currentValue: string,
    onSelect: (value: string) => void,
    onCancel: () => void,
  ) {
    super();
    this.addChild(new Text(theme.bold(theme.fg("accent", title)), 0, 0));
    this.addChild(new Spacer(1));
    this.addChild(new Text(theme.fg("muted", description), 0, 0));
    this.addChild(new Spacer(1));
    this.list = new SelectList(
      items,
      Math.min(items.length, 10),
      selectListTheme(theme),
      { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 },
    );
    const index = items.findIndex((item) => item.value === currentValue);
    if (index >= 0) this.list.setSelectedIndex(index);
    this.list.onSelect = (item) => onSelect(item.value);
    this.list.onCancel = onCancel;
    this.addChild(this.list);
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(theme.fg("dim", "  Enter to select · Esc to go back"), 0, 0),
    );
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
  }
}

function modelValueLabel(
  session: ClaudeStreamSession,
  modelId: string | undefined,
): string {
  const id = modelId ?? session.getDefaultModelId();
  const name = session.getModelDisplayName(id) ?? id ?? DEFAULT_VALUE;
  return id === session.getDefaultModelId() ? `Default (${name})` : name;
}

function effortValues(
  session: ClaudeStreamSession,
  modelId: string | undefined,
): string[] {
  const info = session.findModel(modelId ?? session.getDefaultModelId());
  const levels =
    info && info.supportedEffortLevels.length > 0
      ? info.supportedEffortLevels
      : [...EFFORT_LEVELS];
  return [DEFAULT_VALUE, ...levels];
}

/**
 * Persistent `/claude` settings screen built on Pi's SettingsList idiom:
 * Enter/Space cycles simple values in place, Model and Agent open pickers,
 * and nothing closes until Esc.
 */
export function createSettingsPanel(
  tui: TUI,
  theme: Theme,
  session: ClaudeStreamSession,
  bindings: SettingsBindings,
  onClose: () => void,
): Component & { capturesViewportInput?: boolean } {
  const state = bindings.current();
  const modeLabels = PERMISSION_MODES.map(formatPermissionMode);
  const modeDescription = (mode: ClaudePermissionMode) =>
    `${formatPermissionMode(mode)}: ${MODE_DESCRIPTIONS[mode]}.`;

  const effortItem: SettingItem = {
    id: "effort",
    label: "Reasoning effort",
    description:
      "How hard Claude thinks per turn. Default follows your Claude Code settings.",
    currentValue: state.effort ?? DEFAULT_VALUE,
    values: effortValues(session, state.modelId),
  };
  const modeItem: SettingItem = {
    id: "mode",
    label: "Permission mode",
    description: modeDescription(state.mode),
    currentValue: formatPermissionMode(state.mode),
    values: modeLabels,
  };

  const items: SettingItem[] = [
    {
      id: "model",
      label: "Model",
      description:
        "Model for Claude turns. Default follows your Claude Code settings.",
      currentValue: modelValueLabel(session, state.modelId),
      submenu: (_value, done) => {
        const current =
          bindings.current().modelId ?? session.getDefaultModelId();
        const options = session.getAvailableModels().map((model) => ({
          value: model.value,
          label:
            model.value === session.getDefaultModelId()
              ? `Default (${session.getModelDisplayName(model.value)})`
              : (session.getModelDisplayName(model.value) ?? model.value),
          description: model.value,
        }));
        return new PickerSubmenu(
          theme,
          "Model",
          "Models reported live by Claude Code.",
          options,
          current ?? "",
          (value) => {
            bindings.setModel(value);
            const next = bindings.current();
            effortItem.values = effortValues(session, next.modelId);
            list.updateValue("effort", next.effort ?? DEFAULT_VALUE);
            done(modelValueLabel(session, next.modelId));
          },
          () => done(),
        );
      },
    },
    effortItem,
    modeItem,
    {
      id: "agent",
      label: "Agent",
      description:
        "Claude agent persona (Explore, Plan, or your .claude/agents). Changing it starts a fresh Claude session.",
      currentValue: state.agent ?? NO_AGENT,
      submenu: (_value, done) => {
        const options: SelectItem[] = [
          {
            value: NO_AGENT,
            label: "None",
            description: "Claude's main agent",
          },
          ...session.getAvailableAgents().map((agent) => ({
            value: agent.name,
            label: agent.name,
            description: agent.description
              ? formatCompactLine(agent.description, 80)
              : undefined,
          })),
        ];
        return new PickerSubmenu(
          theme,
          "Agent",
          "Agents reported live by Claude Code. Switching starts a fresh session.",
          options,
          bindings.current().agent ?? NO_AGENT,
          (value) => {
            bindings.setAgent(value === NO_AGENT ? undefined : value);
            done(value);
          },
          () => done(),
        );
      },
    },
    {
      id: "context",
      label: "Share Pi conversation",
      description:
        "Prepend the recent Pi conversation (bounded, redacted) to /claude tasks. The claude tool can override this per call.",
      currentValue: state.shareContext ? "on" : "off",
      values: ["off", "on"],
    },
  ];

  const list = new SettingsList(
    items,
    items.length + 2,
    settingsListTheme(theme),
    (id, value) => {
      if (id === "effort") {
        bindings.setEffort(value === DEFAULT_VALUE ? undefined : value);
      } else if (id === "mode") {
        const mode =
          PERMISSION_MODES[modeLabels.indexOf(value)] ??
          bindings.current().mode;
        bindings.setMode(mode);
        modeItem.description = modeDescription(mode);
      } else if (id === "context") {
        bindings.setShareContext(value === "on");
      }
    },
    onClose,
  );

  const container = new Container();
  container.addChild(
    new Text(theme.bold(theme.fg("accent", "Claude settings")), 0, 0),
  );
  container.addChild(
    new Text(
      theme.fg(
        "dim",
        "Sticky for this Pi session · defaults for the claude tool",
      ),
      0,
      0,
    ),
  );
  container.addChild(new Spacer(1));
  container.addChild(list);

  return {
    capturesViewportInput: list.capturesViewportInput,
    render: (width) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput: (data) => {
      list.handleInput(data);
      tui.requestRender();
    },
  };
}

/** Owns the lazy warm `claude` process for one Pi session. */
export class ClaudeSessionManager {
  private readonly options: ClaudeStreamSessionOptions;
  private session: ClaudeStreamSession | undefined;
  private sessionCwd: string | undefined;

  constructor(options: ClaudeStreamSessionOptions = {}) {
    this.options = options;
  }

  getActiveSession(): ClaudeStreamSession | undefined {
    return this.session?.isActive() ? this.session : undefined;
  }

  /** Agents are a spawn-time option, so a different agent means a fresh process. */
  async getOrCreate(cwd: string, agent?: string): Promise<ClaudeStreamSession> {
    const wanted = agent?.trim() || undefined;
    if (
      this.session &&
      this.sessionCwd === cwd &&
      this.session.agent === wanted
    ) {
      return this.session;
    }
    await this.reset();
    this.session = this.create(cwd, wanted);
    this.sessionCwd = cwd;
    return this.session;
  }

  /** Create a standalone session that the caller must close. */
  create(cwd: string, agent?: string): ClaudeStreamSession {
    return new ClaudeStreamSession(cwd, { ...this.options, agent });
  }

  async reset(): Promise<void> {
    const existing = this.session;
    this.session = undefined;
    this.sessionCwd = undefined;
    if (existing) await existing.close();
  }
}

async function listGitBranches(cwd: string): Promise<string[]> {
  try {
    const [branchesRes, headRes] = await Promise.all([
      execFileAsync("git", ["branch", "--format=%(refname:short)"], {
        cwd,
        timeout: 3_000,
      }),
      execFileAsync(
        "git",
        ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
        { cwd, timeout: 3_000 },
      ).catch(() => ({ stdout: "" })),
    ]);
    const defaultBranch = headRes.stdout.trim().replace(/^origin\//, "");
    const branches = branchesRes.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const unique = [...new Set(branches)];
    const priority = [defaultBranch, "main", "master"].filter(Boolean);
    unique.sort((a, b) => {
      const ia = priority.indexOf(a);
      const ib = priority.indexOf(b);
      if (ia !== -1 || ib !== -1) {
        if (ia === -1) return 1;
        if (ib === -1) return -1;
        return ia - ib;
      }
      return a.localeCompare(b);
    });
    return unique;
  } catch {
    return [];
  }
}

async function listRecentCommits(
  cwd: string,
): Promise<Array<{ sha: string; title: string }>> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["log", "-n", "10", "--pretty=format:%h\t%s"],
      { cwd, timeout: 3_000 },
    );
    return stdout
      .split("\n")
      .map((line) => {
        const [sha, ...rest] = line.split("\t");
        return { sha: sha?.trim() ?? "", title: rest.join("\t").trim() };
      })
      .filter((entry) => entry.sha.length > 0);
  } catch {
    return [];
  }
}

function resolveToolReviewTarget(
  review: Static<typeof reviewTargetSchema>,
  fallbackTask: string | undefined,
): ReviewTarget | { error: string } {
  if (review.target === "uncommittedChanges") {
    return { type: "uncommittedChanges" };
  }
  if (review.target === "baseBranch") {
    const branch = review.branch?.trim();
    if (!branch) {
      return {
        error: "review.branch is required when review.target is 'baseBranch'.",
      };
    }
    return { type: "baseBranch", branch };
  }
  if (review.target === "commit") {
    const sha = review.sha?.trim();
    if (!sha) {
      return {
        error: "review.sha is required when review.target is 'commit'.",
      };
    }
    return { type: "commit", sha, title: review.title ?? null };
  }
  const instructions = review.instructions?.trim() || fallbackTask?.trim();
  if (!instructions) {
    return {
      error:
        "review.instructions (or task) is required when review.target is 'custom'.",
    };
  }
  return { type: "custom", instructions };
}

function combineSignals(
  ...signals: Array<AbortSignal | undefined>
): AbortSignal | undefined {
  const present = signals.filter((s): s is AbortSignal => s !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present[0];
  return AbortSignal.any(present);
}

async function promptToolPermission(
  request: Extract<InteractiveRequest, { kind: "toolPermission" }>,
  ctx: DelegationContext,
  signal: AbortSignal | undefined,
): Promise<InteractiveResponse> {
  const { title, detail } = formatPermissionDetails(request, ctx.cwd);
  const promptTitle = detail
    ? `Claude approval: ${title}\n${detail}`
    : `Claude approval: ${title}`;
  const selected = await ctx.ui.select(
    promptTitle,
    PERMISSION_CHOICES.map((choice) => choice.label),
    { signal, blockedKind: "permission" },
  );
  const match = PERMISSION_CHOICES.find((choice) => choice.label === selected);
  return {
    kind: "toolPermission",
    decision: match ? match.decision : signal?.aborted ? "cancel" : "decline",
  };
}

function formatOptionLabel(option: {
  label: string;
  description?: string;
}): string {
  return option.description?.trim()
    ? `${option.label} — ${formatCompactLine(option.description, 90)}`
    : option.label;
}

async function askOneQuestion(
  question: AskUserQuestionItem,
  ctx: DelegationContext,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const header = question.header ? `[${question.header}] ` : "";
  const title = `Claude asks: ${header}${question.question}`;
  const labels = question.options.map(formatOptionLabel);

  if (question.multiSelect) {
    const chosen = new Set<number>();
    for (;;) {
      const entries = question.options.map(
        (_, index) => `${chosen.has(index) ? "[x]" : "[ ]"} ${labels[index]}`,
      );
      const selected = await ctx.ui.select(
        `${title}\n(select all that apply)`,
        [...entries, OTHER_ANSWER, DONE_SELECTING],
        { signal, blockedKind: "question" },
      );
      if (!selected) return undefined;
      if (selected === DONE_SELECTING) {
        if (chosen.size === 0) continue;
        return [...chosen]
          .sort((a, b) => a - b)
          .map((index) => question.options[index]?.label ?? "")
          .join(", ");
      }
      if (selected === OTHER_ANSWER) {
        const custom = await ctx.ui.input(title, "Type your answer...", {
          signal,
          blockedKind: "question",
        });
        if (custom == null) continue;
        const values = [...chosen]
          .sort((a, b) => a - b)
          .map((index) => question.options[index]?.label ?? "");
        if (custom.trim()) values.push(custom.trim());
        if (values.length > 0) return values.join(", ");
        continue;
      }
      const index = entries.indexOf(selected);
      if (index >= 0) {
        if (chosen.has(index)) chosen.delete(index);
        else chosen.add(index);
      }
    }
  }

  const selected = await ctx.ui.select(title, [...labels, OTHER_ANSWER], {
    signal,
    blockedKind: "question",
  });
  if (!selected) return undefined;
  if (selected === OTHER_ANSWER) {
    const custom = await ctx.ui.input(title, "Type your answer...", {
      signal,
      blockedKind: "question",
    });
    return custom?.trim() || undefined;
  }
  const index = labels.indexOf(selected);
  return index >= 0 ? question.options[index]?.label : selected;
}

function formatPlanPreview(plan: string): string {
  const lines = plan.replace(/\r/g, "").trim().split("\n");
  if (lines.length <= PLAN_PREVIEW_LINES) return lines.join("\n");
  return `${lines.slice(0, PLAN_PREVIEW_LINES).join("\n")}\n… ${lines.length - PLAN_PREVIEW_LINES} more lines`;
}

/** Bridge one Claude interactive request (permission, question, plan) to Pi's TUI. */
export async function handleInteractiveRequest(
  request: InteractiveRequest,
  ctx: DelegationContext,
  signal: AbortSignal | undefined,
): Promise<InteractiveResponse> {
  if (request.kind === "toolPermission") {
    if (signal?.aborted) return { kind: "toolPermission", decision: "cancel" };
    if (!ctx.hasUI) return { kind: "toolPermission", decision: "decline" };
    return promptToolPermission(request, ctx, signal);
  }

  if (request.kind === "askUserQuestion") {
    if (signal?.aborted || !ctx.hasUI) {
      return { kind: "askUserQuestion", cancelled: true };
    }
    const answers: Record<string, string> = {};
    for (const question of request.questions) {
      const answer = await askOneQuestion(question, ctx, signal);
      if (answer === undefined) {
        return { kind: "askUserQuestion", cancelled: true };
      }
      answers[question.question] = answer;
    }
    return { kind: "askUserQuestion", answers };
  }

  if (signal?.aborted) return { kind: "exitPlanMode", action: "cancel" };
  if (!ctx.hasUI) return { kind: "exitPlanMode", action: "returnPlan" };
  const selected = await ctx.ui.select(
    `Claude plan ready:\n\n${formatPlanPreview(request.plan)}`,
    PLAN_CHOICES.map((choice) => choice.label),
    { signal, blockedKind: "permission" },
  );
  const match = PLAN_CHOICES.find((choice) => choice.label === selected);
  if (!match) {
    // Esc keeps the plan without executing anything.
    return {
      kind: "exitPlanMode",
      action: signal?.aborted ? "cancel" : "returnPlan",
    };
  }
  if (match.action === "revise") {
    const feedback = await ctx.ui.input(
      "Revise Claude's plan:",
      "What should change?",
      { signal, blockedKind: "question" },
    );
    if (!feedback?.trim()) {
      return { kind: "exitPlanMode", action: "returnPlan" };
    }
    return {
      kind: "exitPlanMode",
      action: "revise",
      feedback: feedback.trim(),
    };
  }
  return { kind: "exitPlanMode", action: match.action };
}

function costLine(costUsd: number | undefined): string | undefined {
  const cost = formatCostUsd(costUsd);
  return cost ? `Estimated API cost: ${cost}` : undefined;
}

function appendExpandedDetails(
  container: { addChild: (child: Component) => void },
  details: ClaudeDelegationDetails,
  theme: Theme,
): void {
  if (details.plan && details.plan.length > 0) {
    container.addChild(new Spacer(1));
    for (const planStep of details.plan) {
      container.addChild(
        new Text(
          theme.fg(planColor(planStep), formatPlanStepLine(planStep)),
          0,
          0,
        ),
      );
    }
  }

  if (details.activities.length > 0) {
    container.addChild(new Spacer(1));
    for (const activity of details.activities) {
      container.addChild(new Text(theme.fg("muted", activity), 0, 0));
    }
  }

  const footer = [
    details.contextMessages
      ? `Shared Pi context: ${details.contextMessages} message${details.contextMessages === 1 ? "" : "s"}${details.contextOmitted ? ` (${details.contextOmitted} older omitted)` : ""}`
      : undefined,
    costLine(details.costUsd),
  ].filter((line): line is string => Boolean(line));
  if (footer.length > 0) {
    container.addChild(new Spacer(1));
    for (const line of footer) {
      container.addChild(new Text(theme.fg("dim", line), 0, 0));
    }
  }

  if (details.diff?.diff) {
    container.addChild(new Spacer(1));
    const lines = details.diff.diff.replace(/\r/g, "").split("\n");
    const visible = lines.slice(0, EXPANDED_DIFF_MAX_LINES);
    for (const line of visible) {
      const color =
        line.startsWith("diff --git") || line.startsWith("@@")
          ? "accent"
          : line.startsWith("+") && !line.startsWith("+++")
            ? "success"
            : line.startsWith("-") && !line.startsWith("---")
              ? "error"
              : "dim";
      container.addChild(new Text(theme.fg(color, line), 0, 0));
    }
    if (lines.length > EXPANDED_DIFF_MAX_LINES) {
      container.addChild(
        new Text(
          theme.fg(
            "muted",
            `… ${lines.length - EXPANDED_DIFF_MAX_LINES} more diff lines`,
          ),
          0,
          0,
        ),
      );
    }
  }
}

function headerBadges(
  details: Pick<
    ClaudeDelegationDetails,
    | "model"
    | "effort"
    | "agent"
    | "mode"
    | "diff"
    | "tokenUsage"
    | "contextMessages"
  >,
  theme: Theme,
): string[] {
  const parts: string[] = [];
  const badge = formatModelBadge(details.model, details.effort);
  if (badge) parts.push(theme.fg("text", badge));
  const agentBadge = formatAgentBadge(details.agent);
  if (agentBadge) parts.push(theme.fg("accent", agentBadge));
  const modeBadge = formatPermissionBadge(details.mode);
  if (modeBadge) parts.push(theme.fg("muted", modeBadge));
  const diffBadge = formatDiffBadge(details.diff);
  if (diffBadge) parts.push(theme.fg("muted", diffBadge));
  if (details.contextMessages) parts.push(theme.fg("muted", "+ctx"));
  const tokenBadge = formatTokenCount(details.tokenUsage);
  if (tokenBadge) parts.push(theme.fg("dim", tokenBadge));
  return parts;
}

function renderMessageCard(
  details: ClaudeDelegationDetails,
  expanded: boolean,
  outputPad: number,
  expandHint: string,
  theme: Theme,
): Component {
  const failed = details.status === "failed";
  const header = delegationHeader(details.status, failed);
  const headerParts = [
    theme.fg(header.color, `${header.icon} Claude`),
    ...headerBadges(details, theme),
  ];
  if (details.durationMs !== undefined) {
    headerParts.push(theme.fg("dim", formatDuration(details.durationMs)));
  }
  if (details.status && details.status !== "completed") {
    headerParts.push(theme.fg(header.color, formatTurnStatus(details.status)));
  }

  const box = new Box(outputPad, 1, (line) =>
    theme.bg("customMessageBg", line),
  );
  box.addChild(new Text(headerParts.join(theme.fg("dim", " · ")), 0, 0));

  const taskText = expanded
    ? details.task
    : formatCompactLine(details.task, 110);
  box.addChild(new Text(theme.fg("dim", `▸ ${taskText}`), 0, 0));

  const hasExpandableDetails =
    details.activities.length > 0 ||
    (details.plan?.length ?? 0) > 0 ||
    Boolean(details.diff?.diff) ||
    formatCostUsd(details.costUsd) !== undefined ||
    Boolean(details.contextMessages);

  if (hasExpandableDetails) {
    if (expanded) {
      appendExpandedDetails(box, details, theme);
    } else {
      const count = details.activities.length;
      const summaryParts: string[] = [];
      if (count > 0) {
        summaryParts.push(count === 1 ? "1 step" : `${count} steps`);
      }
      if (details.diff?.files.length) {
        const fc = details.diff.files.length;
        summaryParts.push(fc === 1 ? "1 file diff" : `${fc} file diffs`);
      }
      const label =
        summaryParts.length > 0 ? summaryParts.join(", ") : "details";
      box.addChild(
        new Text(theme.fg("muted", `● ${label} (${expandHint})`), 0, 0),
      );
    }
  }

  box.addChild(new Spacer(1));
  box.addChild(
    new Markdown(details.responseText, 0, 0, getMarkdownTheme(), {
      color: (value) => theme.fg("toolOutput", value),
    }),
  );
  return box;
}

function getToolTimerText(
  state: ToolTimerState,
  isPartial: boolean,
  isError: boolean,
  durationMs: number | undefined,
  invalidate: () => void,
): string | undefined {
  if (state.startedAt !== undefined && isPartial && !state.interval) {
    state.interval = setInterval(() => invalidate(), 1_000);
    state.interval.unref();
  }
  if (!isPartial || isError) {
    state.endedAt ??= Date.now();
    if (state.interval) {
      clearInterval(state.interval);
      state.interval = undefined;
    }
  }
  if (!isPartial && durationMs !== undefined) {
    return `Took ${formatDuration(durationMs)}`;
  }
  if (state.startedAt === undefined) return undefined;
  const end = state.endedAt ?? Date.now();
  return `${isPartial ? "Elapsed" : "Took"} ${formatDuration(end - state.startedAt)}`;
}

function toDetails(
  taskLabel: string,
  result: DelegationResult,
  responseText: string,
  preamble?: PiContextPreamble,
): ClaudeDelegationDetails {
  return {
    contextMessages: preamble?.messageCount,
    contextOmitted: preamble?.omittedCount || undefined,
    delegated: true,
    task: taskLabel,
    model: result.model,
    effort: result.effort,
    agent: result.agent,
    mode: result.mode,
    status: result.status,
    activities: result.activities,
    plan: result.plan,
    diff: result.diff,
    tokenUsage: result.tokenUsage,
    costUsd: result.costUsd,
    steeredNotes: result.steeredNotes,
    planReturned: result.planReturned,
    responseText,
    durationMs: result.durationMs,
  };
}

export function createClaudeExtension(
  sessionOptions: ClaudeStreamSessionOptions = {},
) {
  return function claude(pi: ExtensionAPI): void {
    const manager = new ClaudeSessionManager(sessionOptions);
    let permissionMode: ClaudePermissionMode = "ask";
    let preferredModelId: string | undefined;
    let preferredEffort: string | undefined;
    let preferredAgent: string | undefined;
    let shareContext = false;
    /** Most recent connected session, kept for model labels after resets. */
    let lastKnownSession: ClaudeStreamSession | undefined;
    /** Newest Pi message timestamp already shared with each warm session. */
    const sharedThrough = new WeakMap<ClaudeStreamSession, number>();

    const resetStickyPreferences = () => {
      permissionMode = "ask";
      preferredModelId = undefined;
      preferredEffort = undefined;
      preferredAgent = undefined;
      shareContext = false;
    };

    /**
     * Build the Pi-context preamble for a turn. A warm session only receives
     * messages newer than what it already saw; a cold or temporary one gets the
     * full bounded window.
     */
    const preparePiContext = (
      session: ClaudeStreamSession,
      ctx: Partial<Pick<ExtensionContext, "sessionManager">>,
      enabled: boolean,
    ): PiContextPreamble | undefined => {
      if (!enabled) return undefined;
      if (!session.isActive()) sharedThrough.delete(session);
      let messages: unknown[] = [];
      try {
        messages = ctx.sessionManager?.buildSessionProjection().messages ?? [];
      } catch {
        return undefined;
      }
      return buildPiContextPreamble(messages, {
        sinceTimestamp: sharedThrough.get(session),
      });
    };

    const markPiContextShared = (
      session: ClaudeStreamSession,
      preamble: PiContextPreamble | undefined,
    ): void => {
      if (preamble?.latestTimestamp !== undefined) {
        sharedThrough.set(session, preamble.latestTimestamp);
      }
    };

    /** Non-interactive runs fall back to read-only unless they only plan. */
    const effectiveMode = (
      requested: ClaudePermissionMode,
      hasUI: boolean,
    ): ClaudePermissionMode =>
      hasUI || requested === "plan" || requested === "readOnly"
        ? requested
        : "readOnly";

    const resolveEffectiveEffort = (
      session: ClaudeStreamSession,
      modelId: string | undefined,
      overrideEffort: string | undefined,
    ): string | undefined => {
      const wanted = overrideEffort ?? preferredEffort;
      if (!wanted) return undefined;
      const modelInfo = session.findModel(
        modelId ?? session.getDefaultModelId(),
      );
      const supported = modelInfo?.supportedEffortLevels ?? [];
      if (
        overrideEffort ||
        supported.length === 0 ||
        supported.includes(wanted)
      ) {
        return wanted;
      }
      return undefined;
    };

    pi.on("session_start", async (event) => {
      if (event.reason !== "startup") {
        resetStickyPreferences();
        await manager.reset();
      }
    });

    pi.on("session_tree", async (event) => {
      if (event.newLeafId !== event.oldLeafId) {
        await manager.reset();
      }
    });

    pi.on("session_shutdown", async () => {
      resetStickyPreferences();
      await manager.reset();
    });

    pi.registerMessageRenderer<ClaudeDelegationDetails>(
      CUSTOM_MESSAGE_TYPE,
      (message, { expanded, outputPad, keyHint }, theme) => {
        const details = message.details;
        if (!details) return undefined;
        return renderMessageCard(
          details,
          expanded,
          outputPad,
          keyHint("app.tools.expand", "to view steps"),
          theme,
        );
      },
    );

    const claudeTool = defineTool<
      typeof claudeParameters,
      ClaudeToolDetails,
      ToolTimerState
    >({
      name: "claude",
      label: "Claude",
      description:
        "Delegate a task, plan, or read-only code review to the signed-in Claude Code CLI agent (claude) over its stream-json protocol. Claude owns its own agent loop, tools, CLAUDE.md, skills, and MCP servers; Pi shows its permission prompts and questions.",
      promptSnippet:
        "Delegate a task, plan, or code review to the Claude Code CLI agent (claude) when explicitly requested by the user",
      promptGuidelines: [
        "Only call claude when the user explicitly asks to consult, ask, plan with, review with, or delegate to Claude (Claude Code); do not invoke it proactively during normal coding turns.",
        "When the user asks Claude to review uncommitted changes, a base branch, or a commit, pass the 'review' parameter to run an isolated read-only review.",
        "When the user asks Claude for a plan, pass mode: 'plan' so Claude returns a plan without changing files.",
      ],
      executionMode: "sequential",
      parameters: claudeParameters,
      renderCall(args, theme, context) {
        if (context.executionStarted && context.state.startedAt === undefined) {
          context.state.startedAt = Date.now();
          context.state.endedAt = undefined;
        }
        const parts = [theme.fg("toolTitle", theme.bold("claude"))];
        const badge = formatModelBadge(args.model, args.effort);
        if (badge) parts.push(theme.fg("text", badge));
        const agentBadge = formatAgentBadge(args.agent);
        if (agentBadge) parts.push(theme.fg("accent", agentBadge));
        if (args.review) {
          parts.push(theme.fg("muted", `[review: ${args.review.target}]`));
        }
        const mode: ClaudePermissionMode | undefined = args.review
          ? "readOnly"
          : (args.mode ?? (args.readOnly ? "readOnly" : undefined));
        const modeBadge = formatPermissionBadge(mode);
        if (modeBadge) parts.push(theme.fg("muted", modeBadge));
        if (args.newSession) parts.push(theme.fg("muted", "[new session]"));
        if (args.context) parts.push(theme.fg("muted", "[+context]"));
        const previewSource =
          args.task ??
          (args.review
            ? args.review.branch
              ? `Review against ${args.review.branch}`
              : args.review.sha
                ? `Review commit ${args.review.sha}`
                : (args.review.instructions ?? "Review uncommitted changes")
            : "...");
        const taskPreview = context.expanded
          ? previewSource
          : formatCompactLine(previewSource, 90);
        return new Text(
          `${parts.join(" ")}\n${theme.fg("dim", `  ${taskPreview}`)}`,
          0,
          0,
        );
      },
      renderResult(result, { expanded, isPartial }, theme, context) {
        const timerText = getToolTimerText(
          context.state,
          isPartial,
          context.isError,
          context.durationMs,
          context.invalidate,
        );

        if (isPartial) {
          const partial = result.details as
            | ClaudeToolPartialDetails
            | undefined;
          const blocked =
            partial?.phase === "permission" || partial?.phase === "question";
          const color = blocked
            ? "warning"
            : partial?.phase === "cancelling"
              ? "dim"
              : "accent";
          const glyph = blocked ? "⚠" : "▸";
          const statusParts = [
            theme.fg(color, `${glyph} ${partial?.statusText ?? "Working..."}`),
          ];
          const badge = formatModelBadge(partial?.model, partial?.effort);
          if (badge) statusParts.push(theme.fg("text", badge));
          const agentBadge = formatAgentBadge(partial?.agent);
          if (agentBadge) statusParts.push(theme.fg("accent", agentBadge));
          if (timerText) statusParts.push(theme.fg("dim", timerText));

          const container = new Container();
          container.addChild(
            new Text(statusParts.join(theme.fg("dim", " · ")), 0, 0),
          );
          for (const planStep of partial?.plan?.slice(0, LIVE_PLAN_LINES) ??
            []) {
            container.addChild(
              new Text(
                theme.fg(planColor(planStep), formatPlanStepLine(planStep)),
                0,
                0,
              ),
            );
          }
          for (const step of partial?.activities.slice(-LIVE_ACTIVITY_LINES) ??
            []) {
            container.addChild(new Text(theme.fg("muted", step), 0, 0));
          }
          const preview = partial?.preview?.trim();
          if (preview) {
            container.addChild(new Spacer(1));
            container.addChild(
              new Text(
                theme.fg(
                  "toolOutput",
                  preview.split("\n").slice(-LIVE_PREVIEW_LINES).join("\n"),
                ),
                0,
                0,
              ),
            );
          }
          return container;
        }

        const details = result.details as ClaudeDelegationDetails | undefined;
        const fallbackText = result.content
          .filter(
            (content): content is { type: "text"; text: string } =>
              content.type === "text",
          )
          .map((content) => content.text)
          .join("\n");
        const bodyText = details?.responseText ?? fallbackText;
        const header = delegationHeader(details?.status, context.isError);

        const headerParts = [
          theme.fg(header.color, `${header.icon} ${header.label}`),
          ...(details ? headerBadges(details, theme) : []),
        ];
        const durationLabel =
          timerText ??
          (details?.durationMs !== undefined
            ? `Took ${formatDuration(details.durationMs)}`
            : undefined);
        if (durationLabel) headerParts.push(theme.fg("dim", durationLabel));
        if (
          details?.status &&
          details.status !== "completed" &&
          !context.isError
        ) {
          headerParts.push(
            theme.fg(header.color, formatTurnStatus(details.status)),
          );
        }
        const activityCount = details?.activities?.length ?? 0;
        if (!expanded && activityCount > 0) {
          headerParts.push(
            theme.fg(
              "muted",
              activityCount === 1 ? "1 step" : `${activityCount} steps`,
            ),
          );
        }

        const container = new Container();
        container.addChild(
          new Text(headerParts.join(theme.fg("dim", " · ")), 0, 0),
        );

        if (expanded && details) {
          appendExpandedDetails(container, details, theme);
        }

        if (bodyText) {
          container.addChild(new Spacer(1));
          if (expanded) {
            container.addChild(
              new Markdown(bodyText, 0, 0, getMarkdownTheme(), {
                color: (value) => theme.fg("toolOutput", value),
              }),
            );
          } else {
            const expandHint = context.keyHint("app.tools.expand", "to expand");
            container.addChild(
              new MarkdownPreviewComponent(
                bodyText,
                theme,
                TOOL_PREVIEW_LINES,
                (hidden) =>
                  theme.fg("muted", `… (${hidden} more lines, ${expandHint})`),
              ),
            );
          }
        }

        return container;
      },
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        const effectiveSignal = signal ?? ctx.signal;
        const isReview = Boolean(params.review);
        const requestedMode: ClaudePermissionMode = isReview
          ? "readOnly"
          : (params.mode ??
            (params.readOnly ? "readOnly" : undefined) ??
            permissionMode);
        const mode = effectiveMode(requestedMode, ctx.hasUI);
        const agentOverride = params.agent?.trim() || undefined;

        const emitPartial = (activity: DelegationActivity) => {
          const statusText =
            activity.phase === "permission"
              ? `Waiting for approval: ${activity.text}`
              : activity.phase === "question"
                ? `Waiting for answer: ${activity.text}`
                : activity.text;
          const update: AgentToolUpdateCallback<ClaudeToolDetails> | undefined =
            onUpdate;
          update?.({
            content: [{ type: "text", text: statusText }],
            details: {
              partial: true,
              phase: activity.phase,
              statusText,
              model: activity.model,
              effort: activity.effort,
              agent: activity.agent,
              mode: activity.mode,
              activities: activity.activities,
              plan: activity.plan,
              preview: activity.preview,
            },
          });
        };

        const failure = (task: string, message: string) => ({
          content: [{ type: "text" as const, text: message }],
          details: {
            delegated: true as const,
            task,
            status: "failed",
            activities: [],
            responseText: message,
            mode,
          },
          isError: true,
        });

        let temporary: ClaudeStreamSession | undefined;
        try {
          let reviewTarget: ReviewTarget | undefined;
          let taskLabel = params.task?.trim() ?? "";

          if (params.review) {
            const resolved = resolveToolReviewTarget(
              params.review,
              params.task,
            );
            if ("error" in resolved) {
              return failure(taskLabel || "Code review", resolved.error);
            }
            reviewTarget = resolved;
            taskLabel = formatReviewTargetLabel(resolved);
          } else if (!taskLabel) {
            return failure("", "Either 'task' or 'review' must be provided.");
          }

          if (params.newSession && !reviewTarget) {
            await manager.reset();
          }

          // A one-off agent persona runs in its own ephemeral process so the
          // warm session (and its sticky agent) is left untouched.
          const useTemporary =
            !reviewTarget &&
            agentOverride !== undefined &&
            agentOverride !== preferredAgent;
          const session = useTemporary
            ? manager.create(ctx.cwd, agentOverride)
            : await manager.getOrCreate(ctx.cwd, preferredAgent);
          if (useTemporary) temporary = session;

          const effectiveModel = params.model ?? preferredModelId;
          const effectiveEffort = resolveEffectiveEffort(
            session,
            effectiveModel,
            params.effort,
          );
          // Reviews stay isolated; tasks may carry the Pi conversation.
          const preamble = reviewTarget
            ? undefined
            : preparePiContext(session, ctx, params.context ?? shareContext);

          const result = reviewTarget
            ? await session.runReview({
                target: reviewTarget,
                model: effectiveModel,
                effort: effectiveEffort,
                signal: effectiveSignal,
                onActivity: emitPartial,
              })
            : await session.runTurn(withPiContext(taskLabel, preamble), {
                model: effectiveModel,
                effort: effectiveEffort,
                mode,
                signal: effectiveSignal,
                onInteractive: ctx.hasUI
                  ? (request, requestSignal) =>
                      handleInteractiveRequest(
                        request,
                        ctx,
                        combineSignals(effectiveSignal, requestSignal),
                      )
                  : undefined,
                onActivity: emitPartial,
              });

          if (!temporary) markPiContextShared(session, preamble);
          const responseText =
            result.text || `(Claude: ${formatTurnStatus(result.status)}.)`;
          const llmParts = [responseText];
          if (result.planReturned) {
            llmParts.unshift(
              "[Claude plan — produced in plan mode, not implemented]",
            );
          }
          if (result.diff && result.diff.files.length > 0) {
            llmParts.push(
              `Changed files (${formatDiffBadge(result.diff) ?? ""}): ${result.diff.files.join(", ")}`,
            );
          }
          return {
            content: [
              { type: "text", text: truncateForLlm(llmParts.join("\n\n")) },
            ],
            details: toDetails(taskLabel, result, responseText, preamble),
          };
        } catch (error) {
          const message =
            error instanceof Error
              ? error.message
              : "Claude delegation failed.";
          return {
            content: [{ type: "text", text: message }],
            details: {
              delegated: true,
              task: params.task ?? "Code review",
              status:
                error instanceof ClaudeStreamError && error.cancelled
                  ? "interrupted"
                  : "failed",
              activities: [],
              responseText: message,
              mode,
            },
            isError: true,
          };
        } finally {
          await temporary?.close();
        }
      },
    });

    pi.registerTool(claudeTool);

    const publishSlashResult = (
      taskLabel: string,
      result: DelegationResult,
      ctx: ExtensionCommandContext,
      preamble?: PiContextPreamble,
    ): void => {
      const responseText = result.text || "No response text was returned.";
      if (ctx.mode === "print") {
        const header = delegationHeader(result.status, false);
        const headerParts = [
          `${header.icon} Claude`,
          formatModelBadge(result.model, result.effort),
          formatAgentBadge(result.agent),
          formatPermissionBadge(result.mode),
          formatDiffBadge(result.diff),
          preamble ? "+ctx" : undefined,
          formatTokenCount(result.tokenUsage),
          formatDuration(result.durationMs),
          result.status !== "completed"
            ? formatTurnStatus(result.status)
            : undefined,
        ].filter(Boolean);
        console.log(headerParts.join(" · "));
        for (const activity of result.activities) {
          console.log(activity);
        }
        console.log("");
        console.log(responseText);
        return;
      }

      pi.sendMessage<ClaudeDelegationDetails>(
        {
          customType: CUSTOM_MESSAGE_TYPE,
          content: buildContextContent(taskLabel, result, result.mode),
          display: true,
          details: toDetails(taskLabel, result, responseText, preamble),
        },
        { triggerTurn: false },
      );
    };

    type LiveRun = (
      session: ClaudeStreamSession,
      signal: AbortSignal | undefined,
      onActivity: ((activity: DelegationActivity) => void) | undefined,
    ) => Promise<DelegationResult>;

    /** Run a turn inside the live panel (TUI) or headless (RPC/print). */
    const runWithPanel = async (
      session: ClaudeStreamSession,
      label: string,
      initial: {
        model?: string;
        effort?: string;
        agent?: string;
        mode: ClaudePermissionMode;
      },
      steerable: boolean,
      run: LiveRun,
      ctx: ExtensionCommandContext,
    ): Promise<DelegationResult | undefined> => {
      if (!(ctx.mode === "tui" && ctx.hasUI)) {
        return run(session, ctx.signal, undefined);
      }
      const abortController = new AbortController();
      const steerDismissController = new AbortController();
      let steerInFlight = false;
      const outcome = await ctx.ui.custom<
        { ok: true; result: DelegationResult } | { ok: false; error: unknown }
      >((tui, theme, keybindings, done) => {
        const handleSteer = () => {
          if (steerInFlight || !session.canSteerActiveTurn()) return;
          steerInFlight = true;
          void ctx.ui
            .input("Steer Claude:", "Course-correct the active turn...", {
              signal: steerDismissController.signal,
            })
            .then(async (note) => {
              const trimmed = note?.trim();
              if (!trimmed) return;
              try {
                await session.steerTurn(trimmed);
              } catch {
                ctx.ui.notify(
                  "Turn already finished — steering was not sent.",
                  "warning",
                );
              }
            })
            .finally(() => {
              steerInFlight = false;
            });
        };

        const panel = new ClaudeLivePanel(
          tui,
          theme,
          keybindings,
          label,
          initial,
          () => {
            steerDismissController.abort();
            abortController.abort();
          },
          steerable ? handleSteer : undefined,
        );
        run(session, abortController.signal, (activity) =>
          panel.update(activity),
        )
          .then((res) => {
            steerDismissController.abort();
            done({ ok: true, result: res });
          })
          .catch((error) => {
            steerDismissController.abort();
            done({ ok: false, error });
          });
        return panel;
      });

      if (!outcome) return undefined;
      if (!outcome.ok) throw outcome.error;
      return outcome.result;
    };

    const runSlashDelegation = async (
      task: string,
      requestedMode: ClaudePermissionMode,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const mode = effectiveMode(requestedMode, ctx.hasUI);
      const session = await manager.getOrCreate(ctx.cwd, preferredAgent);
      const effectiveModel = preferredModelId;
      const effectiveEffort = resolveEffectiveEffort(
        session,
        effectiveModel,
        undefined,
      );
      const preamble = preparePiContext(session, ctx, shareContext);
      const result = await runWithPanel(
        session,
        task,
        {
          model: session.getModelDisplayName(
            effectiveModel ?? session.getDefaultModelId(),
          ),
          effort: effectiveEffort,
          agent: session.agent,
          mode,
        },
        true,
        (s, signal, onActivity) =>
          s.runTurn(withPiContext(task, preamble), {
            model: effectiveModel,
            effort: effectiveEffort,
            mode,
            signal,
            onInteractive: ctx.hasUI
              ? (request, requestSignal) =>
                  handleInteractiveRequest(
                    request,
                    ctx,
                    combineSignals(signal, requestSignal),
                  )
              : undefined,
            onActivity,
          }),
        ctx,
      );
      if (!result) {
        ctx.ui.notify("Claude delegation cancelled.", "info");
        return;
      }
      markPiContextShared(session, preamble);
      publishSlashResult(task, result, ctx, preamble);
    };

    const runSlashReview = async (
      target: ReviewTarget,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const taskLabel = formatReviewTargetLabel(target);
      const session = await manager.getOrCreate(ctx.cwd, preferredAgent);
      const effectiveModel = preferredModelId;
      const effectiveEffort = resolveEffectiveEffort(
        session,
        effectiveModel,
        undefined,
      );
      const result = await runWithPanel(
        session,
        taskLabel,
        {
          model: session.getModelDisplayName(
            effectiveModel ?? session.getDefaultModelId(),
          ),
          effort: effectiveEffort,
          mode: "readOnly",
        },
        false,
        (s, signal, onActivity) =>
          s.runReview({
            target,
            model: effectiveModel,
            effort: effectiveEffort,
            signal,
            onActivity,
          }),
        ctx,
      );
      if (!result) {
        ctx.ui.notify("Claude code review cancelled.", "info");
        return;
      }
      publishSlashResult(taskLabel, result, ctx);
    };

    const showReviewPicker = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const choice = await ctx.ui.select("Select Claude review target", [
        "Uncommitted changes",
        "Against a base branch...",
        "Recent commit...",
        "Custom review instructions...",
      ]);
      if (!choice) return;

      if (choice === "Uncommitted changes") {
        await runSlashReview({ type: "uncommittedChanges" }, ctx);
        return;
      }

      if (choice === "Against a base branch...") {
        const branches = await listGitBranches(ctx.cwd);
        let branch: string | undefined;
        if (branches.length > 0) {
          const manualOption = "Type branch name...";
          const picked = await ctx.ui.select("Select base branch", [
            ...branches,
            manualOption,
          ]);
          if (!picked) return;
          branch =
            picked === manualOption
              ? await ctx.ui.input("Base branch name:", "main")
              : picked;
        } else {
          branch = await ctx.ui.input("Base branch name:", "main");
        }
        const trimmed = branch?.trim();
        if (!trimmed) return;
        await runSlashReview({ type: "baseBranch", branch: trimmed }, ctx);
        return;
      }

      if (choice === "Recent commit...") {
        const commits = await listRecentCommits(ctx.cwd);
        let sha: string | undefined;
        let title: string | null = null;
        if (commits.length > 0) {
          const manualOption = "Enter commit SHA...";
          const entries = commits.map((c) => ({
            label: c.title ? `${c.sha} — ${c.title}` : c.sha,
            commit: c,
          }));
          const picked = await ctx.ui.select("Select commit to review", [
            ...entries.map((e) => e.label),
            manualOption,
          ]);
          if (!picked) return;
          if (picked === manualOption) {
            sha = await ctx.ui.input("Commit SHA:", "HEAD");
          } else {
            const match = entries.find((e) => e.label === picked);
            sha = match?.commit.sha;
            title = match?.commit.title || null;
          }
        } else {
          sha = await ctx.ui.input("Commit SHA:", "HEAD");
        }
        const trimmed = sha?.trim();
        if (!trimmed) return;
        await runSlashReview({ type: "commit", sha: trimmed, title }, ctx);
        return;
      }

      const drafted = await ctx.ui.editor("Custom Claude review instructions:");
      const instructions = drafted?.trim();
      if (!instructions) return;
      await runSlashReview({ type: "custom", instructions }, ctx);
    };

    const connectedSession = async (
      ctx: ExtensionCommandContext,
    ): Promise<ClaudeStreamSession> => {
      const session = await manager.getOrCreate(ctx.cwd, preferredAgent);
      await session.ensureConnected(undefined, ctx.signal);
      lastKnownSession = session;
      return session;
    };

    const showSettings = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const session = await connectedSession(ctx);
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) =>
        createSettingsPanel(
          tui,
          theme,
          session,
          {
            current: () => ({
              modelId: preferredModelId,
              effort: preferredEffort,
              agent: preferredAgent,
              mode: permissionMode,
              shareContext,
            }),
            setModel: (modelId) => {
              preferredModelId =
                modelId === session.getDefaultModelId() ? undefined : modelId;
              const levels = session.findModel(modelId)?.supportedEffortLevels;
              if (
                preferredEffort &&
                levels?.length &&
                !levels.includes(preferredEffort)
              ) {
                preferredEffort = undefined;
              }
            },
            setEffort: (effort) => {
              preferredEffort = effort;
            },
            setMode: (mode) => {
              permissionMode = mode;
            },
            setShareContext: (enabled) => {
              shareContext = enabled;
            },
            setAgent: (agent) => {
              if (agent === preferredAgent) return;
              preferredAgent = agent;
              // Agents are fixed at spawn time: the next turn starts fresh.
              void manager.reset();
            },
          },
          () => done(undefined),
        ),
      );
    };

    const describeStatus = (): string => {
      const active = manager.getActiveSession();
      // Model metadata survives a reset, so labels stay friendly ("Sonnet 5.5").
      const known = active ?? lastKnownSession;
      const activeModelId = preferredModelId ?? known?.getDefaultModelId();
      const activeModelName = known
        ? known.getModelDisplayName(activeModelId)
        : activeModelId;
      return [
        "Claude",
        formatModelBadge(activeModelName, preferredEffort),
        formatAgentBadge(preferredAgent),
        formatPermissionMode(permissionMode),
        shareContext ? "+Pi context" : undefined,
        active ? "active session" : "idle",
      ]
        .filter(Boolean)
        .join(" · ");
    };

    /**
     * Bare `/claude`: an action menu. "Settings..." opens a persistent settings
     * screen and returns here on Esc, so you can configure and then act without
     * re-running the command.
     */
    const showCommandMenu = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      for (;;) {
        const options = [
          ...MENU_ACTIONS,
          ...(manager.getActiveSession() ? [RESET_ACTION] : []),
        ];
        const choice = await ctx.ui.select(describeStatus(), options);
        if (!choice) return;

        switch (choice) {
          case "Settings...":
            await showSettings(ctx);
            continue;
          case RESET_ACTION:
            await manager.reset();
            ctx.ui.notify("Claude session reset.", "info");
            continue;
          case "Run code review...":
            await showReviewPicker(ctx);
            return;
          case "Plan task...": {
            const drafted = await ctx.ui.editor("Plan task with Claude:");
            const task = drafted?.trim();
            if (!task) continue;
            await runSlashDelegation(task, "plan", ctx);
            return;
          }
          default: {
            const drafted = await ctx.ui.editor(
              `Delegate task to Claude (${formatPermissionMode(permissionMode)}):`,
            );
            const task = drafted?.trim();
            if (!task) continue;
            await runSlashDelegation(task, permissionMode, ctx);
            return;
          }
        }
      }
    };

    pi.registerCommand("claude", {
      description:
        "Delegate a task, plan, or code review to the Claude Code CLI agent (claude)",
      handler: async (args, ctx) => {
        const task = args.trim();
        try {
          if (!task) {
            if (ctx.mode === "tui" && ctx.hasUI) {
              await showCommandMenu(ctx);
            } else {
              ctx.ui.notify("Usage: /claude <task>", "warning");
            }
            return;
          }
          await runSlashDelegation(task, permissionMode, ctx);
        } catch (error) {
          if (error instanceof ClaudeStreamError && error.cancelled) {
            ctx.ui.notify("Claude delegation cancelled.", "info");
            return;
          }
          const message =
            error instanceof Error
              ? error.message
              : "Claude delegation failed.";
          ctx.ui.notify(message, "error");
        }
      },
    });
  };
}

export default createClaudeExtension();
