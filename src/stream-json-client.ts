import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { relative } from "node:path";
import { createInterface, type Interface } from "node:readline";

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_TURN_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CANCEL_GRACE_MS = 2_000;
const CONTROL_TIMEOUT_MS = 15_000;
const TERM_GRACE_MS = 1_000;
const KILL_GRACE_MS = 2_000;
export const MAX_OUTPUT_CHARS = 200_000;
export const MAX_DIFF_CHARS = 100_000;
const STREAM_PREVIEW_CHARS = 1_200;
const STDERR_TAIL_CHARS = 2_000;

/** Base flags for Claude Code's bidirectional stream-json control protocol. */
export const CLAUDE_STREAM_ARGS: readonly string[] = [
  "-p",
  "--input-format",
  "stream-json",
  "--output-format",
  "stream-json",
  "--verbose",
  "--permission-prompt-tool",
  "stdio",
  "--include-partial-messages",
  "--forward-subagent-text",
  "--no-session-persistence",
  "--system-prompt-snapshot",
  "off",
];

/** Tools that can never run inside an isolated review process. */
export const REVIEW_DISALLOWED_TOOLS: readonly string[] = [
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "AskUserQuestion",
  "ExitPlanMode",
];

/** Built-in tools that are always safe in read-only turns and reviews. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
]);

/** Mutating built-ins hard-denied via flag settings during read-only turns. */
const READ_ONLY_DENY_RULES: readonly string[] = [
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "Bash",
  "WebFetch",
];

/** Flag-setting deny rules for isolated reviews (Bash stays, filtered to git). */
const REVIEW_DENY_RULES: readonly string[] = ["WebFetch"];

/** Redact obvious credential shapes while preserving line structure. */
export function redactSecrets(text: string): string {
  return text
    .replace(/sk-ant-[A-Za-z0-9_-]{10,}/g, "sk-ant-<redacted>")
    .replace(/sk-(?!ant-<redacted>)[A-Za-z0-9_-]{10,}/g, "sk-<redacted>")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer <redacted>")
    .replace(/oauth[^\s]*token[^\s]*/gi, "<redacted>");
}

/** Redact obvious credential shapes before showing any upstream text. */
export function sanitizeExcerpt(message: string, maxLength = 120): string {
  const oneLine = redactSecrets(message).replace(/\s+/g, " ").trim();
  return oneLine.length > maxLength
    ? `${oneLine.slice(0, Math.max(0, maxLength - 3))}...`
    : oneLine;
}

function isAuthMessage(message: string): boolean {
  return /not logged in|please run \/login|authentication required|unauthenticated|unauthorized|invalid api key|oauth token (?:has )?expired|login required/i.test(
    message.trim(),
  );
}

const AUTH_ERROR_TEXT =
  "Claude sign-in required. Run 'claude auth login' in your terminal (or configure ANTHROPIC_API_KEY), then retry.";

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export type ClaudePermissionMode = "ask" | "acceptEdits" | "plan" | "readOnly";

export const PERMISSION_MODES: readonly ClaudePermissionMode[] = [
  "ask",
  "acceptEdits",
  "plan",
  "readOnly",
];

export function isPermissionMode(
  value: unknown,
): value is ClaudePermissionMode {
  return (
    typeof value === "string" &&
    (PERMISSION_MODES as readonly string[]).includes(value)
  );
}

export function formatPermissionMode(mode: ClaudePermissionMode): string {
  switch (mode) {
    case "ask":
      return "Ask";
    case "acceptEdits":
      return "Accept edits";
    case "plan":
      return "Plan";
    case "readOnly":
      return "Read-only";
  }
}

/** Short badge shown in panel and card headers; Ask is the unbadged default. */
export function formatPermissionBadge(
  mode: ClaudePermissionMode | undefined,
): string | undefined {
  switch (mode) {
    case "readOnly":
      return "[read-only]";
    case "plan":
      return "[plan]";
    case "acceptEdits":
      return "[accept-edits]";
    default:
      return undefined;
  }
}

/** Map a Pi permission mode onto Claude Code's native permission mode. */
export function toClaudePermissionMode(mode: ClaudePermissionMode): string {
  if (mode === "acceptEdits") return "acceptEdits";
  if (mode === "plan") return "plan";
  return "default";
}

export const EFFORT_LEVELS: readonly string[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export type ClaudeModelInfo = {
  value: string;
  resolvedModel?: string;
  displayName: string;
  description?: string;
  supportsEffort: boolean;
  supportedEffortLevels: string[];
};

export type ClaudeAgentInfo = {
  name: string;
  description?: string;
  model?: string;
};

/** Human label for a model: "Opus 5.5" from "Opus 5.5 · Best for…", else displayName. */
export function formatModelLabel(model: ClaudeModelInfo): string {
  const fromDescription = model.description?.split(" · ")[0]?.trim();
  if (fromDescription && fromDescription.length <= 40) return fromDescription;
  return model.displayName || model.value;
}

export type ReviewTarget =
  | { type: "uncommittedChanges" }
  | { type: "baseBranch"; branch: string }
  | { type: "commit"; sha: string; title?: string | null }
  | { type: "custom"; instructions: string };

export type PlanStepStatus = "pending" | "inProgress" | "completed";

export type PlanStep = {
  step: string;
  status: PlanStepStatus;
};

export type TurnDiffSummary = {
  diff: string;
  files: string[];
  added: number;
  removed: number;
};

export type TokenUsageSummary = {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
};

export type AskUserQuestionItem = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
};

export type InteractiveRequest =
  | {
      kind: "toolPermission";
      requestId: string;
      toolName: string;
      input: Record<string, unknown>;
      title?: string;
      description?: string;
      decisionReason?: string;
      blockedPath?: string;
      hasSessionSuggestions: boolean;
    }
  | {
      kind: "askUserQuestion";
      requestId: string;
      questions: AskUserQuestionItem[];
    }
  | {
      kind: "exitPlanMode";
      requestId: string;
      plan: string;
    };

export type ToolPermissionDecision =
  | "accept"
  | "acceptForSession"
  | "decline"
  | "cancel";

export type InteractiveResponse =
  | { kind: "toolPermission"; decision: ToolPermissionDecision }
  | {
      kind: "askUserQuestion";
      answers?: Record<string, string>;
      cancelled?: boolean;
    }
  | {
      kind: "exitPlanMode";
      action: "returnPlan" | "approveAndExecute" | "revise" | "cancel";
      feedback?: string;
    };

export type InteractiveHandler = (
  request: InteractiveRequest,
  signal: AbortSignal,
) => Promise<InteractiveResponse>;

export type DelegationPhase =
  | "starting"
  | "thinking"
  | "message"
  | "tool"
  | "permission"
  | "question"
  | "cancelling"
  | "finished";

export type DelegationActivity = {
  phase: DelegationPhase;
  text: string;
  model?: string;
  effort?: string;
  agent?: string;
  mode?: ClaudePermissionMode;
  activities: string[];
  plan: PlanStep[];
  preview?: string;
  steerable?: boolean;
};

export type DelegationStatus = "completed" | "interrupted" | "failed";

export type DelegationResult = {
  text: string;
  status: DelegationStatus;
  model?: string;
  modelId?: string;
  effort?: string;
  agent?: string;
  mode: ClaudePermissionMode;
  activities: string[];
  plan: PlanStep[];
  diff?: TurnDiffSummary;
  tokenUsage?: TokenUsageSummary;
  costUsd?: number;
  steeredNotes: string[];
  reviewTarget?: ReviewTarget;
  planReturned?: boolean;
  durationMs: number;
};

export type ActivityHandler = (activity: DelegationActivity) => void;

export type ClaudeStreamSessionOptions = {
  /** Executable to spawn (default: `claude`). */
  command?: string;
  /** Full argument list override (default: CLAUDE_STREAM_ARGS). */
  args?: string[];
  /** Extra arguments appended after the base arguments. */
  extraArgs?: string[];
  /** Persona passed as `--agent` at spawn time (agents cannot change mid-process). */
  agent?: string;
  startupTimeoutMs?: number;
  turnTimeoutMs?: number;
  cancelGraceMs?: number;
  env?: NodeJS.ProcessEnv;
};

export type RunTurnOptions = {
  model?: string;
  effort?: string;
  mode?: ClaudePermissionMode;
  signal?: AbortSignal;
  onInteractive?: InteractiveHandler;
  onActivity?: ActivityHandler;
};

export type RunReviewOptions = {
  target: ReviewTarget;
  model?: string;
  effort?: string;
  signal?: AbortSignal;
  onActivity?: ActivityHandler;
};

export function formatTurnStatus(status: string): string {
  switch (status) {
    case "completed":
      return "Turn ended normally";
    case "interrupted":
      return "Turn was cancelled";
    case "failed":
      return "Turn failed";
    default:
      return "Unknown turn status";
  }
}

export function formatReviewTargetLabel(target: ReviewTarget): string {
  switch (target.type) {
    case "uncommittedChanges":
      return "Code review: uncommitted changes";
    case "baseBranch":
      return `Code review: vs ${target.branch}`;
    case "commit":
      return target.title
        ? `Code review: ${target.sha.slice(0, 8)} (${sanitizeExcerpt(target.title, 60)})`
        : `Code review: commit ${target.sha.slice(0, 8)}`;
    case "custom":
      return `Code review: ${sanitizeExcerpt(target.instructions, 80)}`;
  }
}

const REVIEW_GUIDELINES = [
  "You are performing a strictly read-only code review. Do not modify files, stage changes, commit, or run anything other than read-only git inspection commands (git status, git diff, git log, git show, git merge-base, git ls-files, git rev-parse, git blame) and the Read/Glob/Grep tools.",
  "Report findings ordered by severity using P0 (critical) to P3 (nit), each with a file:line reference, a concise explanation of the defect, and a suggested fix.",
  "Focus on correctness, security, data loss, concurrency, and maintainability issues introduced by the change; skip pure style preferences.",
  "Finish with a one-line overall verdict. If you find no issues, say so explicitly.",
].join("\n");

function quoteRef(ref: string): string {
  return /^[A-Za-z0-9._/@^~:-]+$/.test(ref) ? ref : JSON.stringify(ref);
}

/** Build the targeted review prompt for an isolated read-only review run. */
export function buildReviewPrompt(target: ReviewTarget): string {
  let scope: string;
  switch (target.type) {
    case "uncommittedChanges":
      scope =
        "Review all uncommitted changes in this repository: staged (`git diff --staged`), unstaged (`git diff`), and untracked files (`git status --porcelain` / `git ls-files --others --exclude-standard`, then read them).";
      break;
    case "baseBranch": {
      const branch = quoteRef(target.branch);
      scope = `Review the changes on the current branch relative to the base branch \`${target.branch}\`. Find the merge base with \`git merge-base HEAD ${branch}\` and inspect \`git diff <merge-base>\` plus \`git log --oneline <merge-base>..HEAD\`.`;
      break;
    }
    case "commit": {
      const sha = quoteRef(target.sha);
      const title = target.title ? ` ("${target.title}")` : "";
      scope = `Review the changes introduced by commit \`${target.sha}\`${title}. Inspect them with \`git show ${sha}\`.`;
      break;
    }
    case "custom":
      scope = target.instructions.trim();
      break;
  }
  return `${scope}\n\n${REVIEW_GUIDELINES}`;
}

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "diff",
  "log",
  "show",
  "status",
  "merge-base",
  "ls-files",
  "rev-parse",
  "blame",
]);

/** True only for a single, metacharacter-free read-only git inspection command. */
export function isReadOnlyGitCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || /[;&|`$<>(){}\\\n\r]/.test(trimmed)) return false;
  const tokens = trimmed.split(/\s+/);
  if (tokens[0] !== "git") return false;
  let index = 1;
  while (tokens[index] === "--no-pager") index += 1;
  const sub = tokens[index];
  if (!sub || !READ_ONLY_GIT_SUBCOMMANDS.has(sub)) return false;
  return !tokens
    .slice(index + 1)
    .some((token) =>
      /^(?:--output(?:=|$)|-o$|--ext-diff$|--exec(?:=|$)|--textconv$)/.test(
        token,
      ),
    );
}

export function parseUnifiedDiffSummary(
  rawDiff: string,
): TurnDiffSummary | undefined {
  const trimmed = rawDiff.trim();
  if (!trimmed) return undefined;
  const bounded =
    rawDiff.length > MAX_DIFF_CHARS
      ? `${rawDiff.slice(0, MAX_DIFF_CHARS)}\n[diff truncated]`
      : rawDiff;
  const fileSet = new Set<string>();
  let added = 0;
  let removed = 0;

  for (const line of bounded.split("\n")) {
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      if (match?.[2]) fileSet.add(match[2]);
      continue;
    }
    if (line.startsWith("+++ ")) {
      const candidate = line.slice(4).trim();
      if (candidate && candidate !== "/dev/null") {
        fileSet.add(candidate.replace(/^b\//, ""));
      }
      continue;
    }
    if (line.startsWith("--- ")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }

  return { diff: bounded, files: [...fileSet], added, removed };
}

type StructuredHunk = {
  oldStart?: number;
  oldLines?: number;
  newStart?: number;
  newLines?: number;
  lines?: unknown[];
};

function splitContentLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r/g, "").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * Build a unified diff for one completed Edit / MultiEdit / Write call, preferring
 * Claude's own `structuredPatch` and falling back to the tool input.
 */
export function buildFileDiff(
  toolName: string,
  input: JsonObject,
  toolUseResult: unknown,
  cwd: string,
): string | undefined {
  const result = asObject(toolUseResult);
  const filePath =
    asString(result.filePath) ??
    asString(input.file_path) ??
    asString(input.notebook_path);
  if (!filePath) return undefined;
  const rel = shortenPath(filePath, cwd);
  const created =
    result.type === "create" ||
    (toolName === "Write" && result.originalFile === null);
  const header = created
    ? `diff --git a/${rel} b/${rel}\nnew file\n--- /dev/null\n+++ b/${rel}`
    : `diff --git a/${rel} b/${rel}\n--- a/${rel}\n+++ b/${rel}`;

  const hunks = Array.isArray(result.structuredPatch)
    ? (result.structuredPatch as StructuredHunk[])
    : [];
  if (hunks.length > 0) {
    const body = hunks.map((hunk) => {
      const lines = (hunk.lines ?? []).filter(
        (line): line is string => typeof line === "string",
      );
      return `@@ -${hunk.oldStart ?? 0},${hunk.oldLines ?? 0} +${hunk.newStart ?? 0},${hunk.newLines ?? 0} @@\n${lines.join("\n")}`;
    });
    return `${header}\n${body.join("\n")}`;
  }

  if (toolName === "Write") {
    const content = asString(result.content) ?? asString(input.content) ?? "";
    const lines = splitContentLines(content);
    if (lines.length === 0) return `${header}`;
    return `${header}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}`;
  }

  const edits: Array<{ old: string; next: string }> = [];
  if (toolName === "MultiEdit" && Array.isArray(input.edits)) {
    for (const entry of input.edits) {
      const edit = asObject(entry);
      edits.push({
        old: asString(edit.old_string) ?? "",
        next: asString(edit.new_string) ?? "",
      });
    }
  } else if (toolName === "Edit") {
    edits.push({
      old: asString(input.old_string) ?? "",
      next: asString(input.new_string) ?? "",
    });
  }
  if (edits.length === 0) return undefined;
  const body = edits.map(({ old, next }) => {
    const oldLines = splitContentLines(old);
    const newLines = splitContentLines(next);
    return `@@ -?,${oldLines.length} +?,${newLines.length} @@\n${[
      ...oldLines.map((l) => `-${l}`),
      ...newLines.map((l) => `+${l}`),
    ].join("\n")}`;
  });
  return `${header}\n${body.join("\n")}`;
}

const realCwdCache = new Map<string, string>();

function realCwd(cwd: string): string {
  let real = realCwdCache.get(cwd);
  if (real === undefined) {
    try {
      real = realpathSync(cwd);
    } catch {
      real = cwd;
    }
    realCwdCache.set(cwd, real);
  }
  return real;
}

/** Repo-relative path when inside cwd (also via symlinks such as /tmp → /private/tmp). */
function shortenPath(filePath: string, cwd: string): string {
  for (const base of new Set([cwd, realCwd(cwd)])) {
    const rel = relative(base, filePath);
    if (rel && !rel.startsWith("..") && !rel.startsWith("/")) return rel;
  }
  return filePath;
}

/** Claude's own plan-mode scratch files are not workspace changes. */
function isClaudePlanFile(filePath: string): boolean {
  return /[\\/]\.claude[\\/]plans[\\/]/.test(filePath);
}

/** Internal meta tools that are not worth a step in the activity list. */
const HIDDEN_TOOLS: ReadonlySet<string> = new Set(["ToolSearch"]);

function parseMcpToolName(
  name: string,
): { server: string; tool: string } | undefined {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match ? { server: match[1], tool: match[2] } : undefined;
}

/** Compact, sanitized label describing one Claude tool call. */
export function describeToolUse(
  name: string,
  input: Record<string, unknown>,
  cwd: string,
): string {
  const path =
    asString(input.file_path) ??
    asString(input.notebook_path) ??
    asString(input.path);
  switch (name) {
    case "Bash":
      return `$ ${sanitizeExcerpt(asString(input.command) ?? "command", 88)}`;
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
    case "LS":
      return `${name} ${sanitizeExcerpt(path ? shortenPath(path, cwd) : "file", 88)}`;
    case "Glob":
    case "Grep": {
      const pattern = asString(input.pattern) ?? "";
      const where = path ? ` in ${shortenPath(path, cwd)}` : "";
      return sanitizeExcerpt(`${name} ${pattern}${where}`, 88);
    }
    case "WebFetch":
      return `WebFetch ${sanitizeExcerpt(asString(input.url) ?? "url", 80)}`;
    case "WebSearch":
      return `WebSearch ${sanitizeExcerpt(asString(input.query) ?? "", 80)}`;
    case "Agent":
    case "Task": {
      const agent = asString(input.subagent_type) ?? "subagent";
      const description = asString(input.description) ?? "";
      return sanitizeExcerpt(
        description ? `◈ ${agent}: ${description}` : `◈ ${agent}`,
        88,
      );
    }
    case "Skill":
      return `Skill ${sanitizeExcerpt(asString(input.skill) ?? asString(input.command) ?? "", 80)}`;
    default: {
      const mcp = parseMcpToolName(name);
      if (mcp) return sanitizeExcerpt(`${mcp.server}/${mcp.tool}`, 88);
      return sanitizeExcerpt(name, 88);
    }
  }
}

function toolVerb(name: string): string {
  switch (name) {
    case "Bash":
      return "Ran";
    case "Read":
    case "LS":
      return "Read";
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return "Edited";
    case "Write":
      return "Wrote";
    case "Glob":
    case "Grep":
    case "WebSearch":
      return "Searched";
    case "WebFetch":
      return "Fetched";
    default:
      return "Completed";
  }
}

/** Title + detail for a Claude tool permission prompt. */
export function formatPermissionDetails(
  request: Extract<InteractiveRequest, { kind: "toolPermission" }>,
  cwd: string,
): { title: string; detail?: string } {
  const label = describeToolUse(request.toolName, request.input, cwd);
  const title =
    request.toolName === "Bash"
      ? "Run shell command"
      : ["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(
            request.toolName,
          )
        ? "Modify file"
        : `Use ${sanitizeExcerpt(request.title ?? request.toolName, 60)}`;
  const details: string[] = [label];
  if (request.description?.trim()) {
    details.push(sanitizeExcerpt(request.description, 100));
  }
  if (request.decisionReason?.trim()) {
    details.push(sanitizeExcerpt(request.decisionReason, 100));
  }
  if (
    request.blockedPath?.trim() &&
    !label.includes(shortenPath(request.blockedPath, cwd))
  ) {
    details.push(`path: ${shortenPath(request.blockedPath, cwd)}`);
  }
  return { title, detail: sanitizeExcerpt(details.join(" · "), 200) };
}

function extractThinkingHeadline(raw: string): string | undefined {
  const cleaned = raw
    .replace(/\r/g, "")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*#+\s*/, "")
        .replace(/\*\*/g, "")
        .trim(),
    )
    .find((line) => line.length > 0);
  if (!cleaned) return undefined;
  return sanitizeExcerpt(cleaned, 72);
}

function toPlanStatus(value: unknown): PlanStepStatus {
  if (value === "completed") return "completed";
  if (value === "in_progress" || value === "inProgress") return "inProgress";
  return "pending";
}

export class ClaudeStreamError extends Error {
  readonly cancelled: boolean;

  constructor(message: string, options?: { cancelled?: boolean }) {
    super(message);
    this.name = "ClaudeStreamError";
    this.cancelled = options?.cancelled ?? false;
  }
}

function cancelledError(): ClaudeStreamError {
  return new ClaudeStreamError("Claude delegation was cancelled.", {
    cancelled: true,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown Claude CLI failure";
}

function safeError(message: string): ClaudeStreamError {
  if (/ENOENT|spawn .*claude/i.test(message)) {
    return new ClaudeStreamError(
      "Claude Code CLI (claude) was not found on PATH. Install it (https://docs.anthropic.com/en/docs/claude-code/overview) and run 'claude auth login'.",
    );
  }
  if (isAuthMessage(message)) return new ClaudeStreamError(AUTH_ERROR_TEXT);
  return new ClaudeStreamError(
    `Claude CLI failed: ${sanitizeExcerpt(message, 160)}`,
  );
}

type PendingControl = {
  resolve: (value: JsonObject) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  subtype: string;
};

type ResultPayload = JsonObject & {
  subtype?: string;
  is_error?: boolean;
  result?: string;
  terminal_reason?: string;
};

type ActiveTurnWaiter = {
  resolve: (result: ResultPayload) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  remainingMs: number;
  timerStartedAt: number;
};

type TrackedTool = {
  name: string;
  input: JsonObject;
  label: string;
};

type TurnFilter = "none" | "readOnly" | "review";

export class ClaudeStreamSession {
  private readonly cwd: string;
  private readonly options: ClaudeStreamSessionOptions;
  private readonly command: string;
  private readonly args: string[];
  private readonly startupTimeoutMs: number;
  private readonly turnTimeoutMs: number;
  private readonly cancelGraceMs: number;
  readonly agent: string | undefined;

  private child: ChildProcessWithoutNullStreams | undefined;
  private lines: Interface | undefined;
  private exitPromise: Promise<void> | undefined;
  private closed = false;
  private initialized = false;
  private nextRequestId = 1;
  private readonly pending = new Map<string, PendingControl>();
  private stderrTail = "";

  private sessionId: string | undefined;
  private availableModels: ClaudeModelInfo[] = [];
  private availableAgents: ClaudeAgentInfo[] = [];
  private defaultModelId: string | undefined;
  private resolvedModelId: string | undefined;

  // Settings currently applied to the warm process.
  private appliedModel: string | undefined;
  private appliedPermissionMode: string | undefined;
  private appliedEffort: string | undefined;
  private appliedDenyKey = "";
  private readonly sessionAllowSignatures = new Set<string>();

  // Active turn state
  private turnActive = false;
  private activeTurnSteerable = false;
  private activeFilter: TurnFilter = "none";
  private activeMode: ClaudePermissionMode = "ask";
  private activeTurnWaiter: ActiveTurnWaiter | undefined;
  private activeModelLabel: string | undefined;
  private activeEffort: string | undefined;
  private currentInteractiveHandler: InteractiveHandler | undefined;
  private currentActivityHandler: ActivityHandler | undefined;
  private currentCancelCallback: (() => void) | undefined;
  private lastPhase: DelegationPhase = "starting";
  private lastStatusText = "Starting Claude Code";

  private activities: string[] = [];
  private currentPlan: PlanStep[] = [];
  private readonly taskIds: string[] = [];
  private readonly fileDiffs = new Map<string, string[]>();
  private steeredNotes: string[] = [];
  private pendingTexts: string[] = [];
  private textTruncated = false;
  private activePreviewText = "";
  private thinkingStartedAt: number | undefined;
  private thinkingText = "";
  private returnedPlan: string | undefined;
  private readonly tools = new Map<string, TrackedTool>();
  private readonly finishedTools = new Set<string>();
  private readonly interactiveControllers = new Map<string, AbortController>();
  private interactiveDepth = 0;

  constructor(cwd: string, options: ClaudeStreamSessionOptions = {}) {
    this.cwd = cwd;
    this.options = options;
    this.agent = options.agent?.trim() || undefined;
    this.command = options.command ?? "claude";
    this.args = [
      ...(options.args ?? CLAUDE_STREAM_ARGS),
      ...(options.extraArgs ?? []),
      ...(this.agent ? ["--agent", this.agent] : []),
    ];
    this.startupTimeoutMs =
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  }

  isActive(): boolean {
    return (
      !this.closed &&
      this.initialized &&
      this.child !== undefined &&
      this.child.exitCode === null
    );
  }

  isRunningTurn(): boolean {
    return this.turnActive;
  }

  canSteerActiveTurn(): boolean {
    return (
      this.turnActive &&
      this.activeTurnSteerable &&
      this.activeTurnWaiter !== undefined &&
      this.lastPhase !== "cancelling"
    );
  }

  getDefaultModelId(): string | undefined {
    return this.defaultModelId;
  }

  getAvailableModels(): ClaudeModelInfo[] {
    return [...this.availableModels];
  }

  getAvailableAgents(): ClaudeAgentInfo[] {
    return [...this.availableAgents];
  }

  findModel(modelId: string | undefined): ClaudeModelInfo | undefined {
    if (!modelId) return undefined;
    return (
      this.availableModels.find((entry) => entry.value === modelId) ??
      this.availableModels.find((entry) => entry.resolvedModel === modelId)
    );
  }

  getModelDisplayName(modelId: string | undefined): string | undefined {
    if (!modelId) return undefined;
    const model = this.findModel(modelId);
    return model ? formatModelLabel(model) : modelId;
  }

  async ensureConnected(
    onActivity?: ActivityHandler,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.isActive()) return;
    if (signal?.aborted) throw cancelledError();

    if (this.child || this.closed) {
      await this.close();
      this.closed = false;
    }

    const previousHandler = this.currentActivityHandler;
    if (onActivity) this.currentActivityHandler = onActivity;
    this.emit("starting", "Starting Claude Code");

    const onAbort = () => {
      void this.close();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.startProcess();
      const response = await this.control(
        { subtype: "initialize" },
        this.startupTimeoutMs,
      );
      this.loadInitialize(response);
      this.initialized = true;
    } catch (error) {
      const tail = this.stderrTail;
      await this.close();
      if (signal?.aborted) throw cancelledError();
      if (tail && isAuthMessage(tail)) {
        throw new ClaudeStreamError(AUTH_ERROR_TEXT);
      }
      if (error instanceof ClaudeStreamError) throw error;
      throw safeError(errorMessage(error));
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (onActivity) this.currentActivityHandler = previousHandler;
    }
  }

  async steerTurn(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!this.canSteerActiveTurn()) {
      throw new ClaudeStreamError(
        "No steerable Claude turn is currently active.",
      );
    }
    this.writeUserMessage(trimmed);
    this.steeredNotes.push(trimmed);
    this.activities.push(`↳ Steered: ${sanitizeExcerpt(trimmed, 100)}`);
    this.emit(this.lastPhase, this.lastStatusText);
  }

  async runTurn(
    task: string,
    options: RunTurnOptions = {},
  ): Promise<DelegationResult> {
    const mode = options.mode ?? "ask";
    return this.executeTurn(task, {
      model: options.model,
      effort: options.effort,
      mode,
      filter: mode === "readOnly" ? "readOnly" : "none",
      steerable: true,
      signal: options.signal,
      onInteractive: options.onInteractive,
      onActivity: options.onActivity,
    });
  }

  /**
   * Run an unattended read-only review in a dedicated ephemeral `claude` process
   * so the warm coding session is never disturbed.
   */
  async runReview(options: RunReviewOptions): Promise<DelegationResult> {
    const reviewer = new ClaudeStreamSession(this.cwd, {
      ...this.options,
      agent: undefined,
      extraArgs: [
        ...(this.options.extraArgs ?? []),
        "--disallowedTools",
        REVIEW_DISALLOWED_TOOLS.join(","),
      ],
    });
    try {
      return await reviewer.executeTurn(buildReviewPrompt(options.target), {
        model: options.model,
        effort: options.effort,
        mode: "readOnly",
        filter: "review",
        steerable: false,
        reviewTarget: options.target,
        signal: options.signal,
        onActivity: options.onActivity,
      });
    } finally {
      await reviewer.close();
    }
  }

  private async executeTurn(
    task: string,
    config: {
      model?: string;
      effort?: string;
      mode: ClaudePermissionMode;
      filter: TurnFilter;
      steerable: boolean;
      reviewTarget?: ReviewTarget;
      signal?: AbortSignal;
      onInteractive?: InteractiveHandler;
      onActivity?: ActivityHandler;
    },
  ): Promise<DelegationResult> {
    if (this.turnActive) {
      throw new ClaudeStreamError("A Claude delegation is already running.");
    }
    if (config.signal?.aborted) throw cancelledError();

    const startedAt = Date.now();
    this.turnActive = true;
    this.activeTurnSteerable = false;
    this.activeFilter = config.filter;
    this.activeMode = config.mode;
    this.currentInteractiveHandler = config.onInteractive;
    this.currentActivityHandler = config.onActivity;
    this.resetTurnState();

    let cancelGraceTimer: NodeJS.Timeout | undefined;
    let cancelRequested = false;
    let promptSent = false;

    const triggerInterrupt = () => {
      if (cancelRequested) return;
      cancelRequested = true;
      for (const controller of this.interactiveControllers.values()) {
        controller.abort();
      }
      this.emit("cancelling", "Cancelling");
      if (promptSent) {
        void this.control({ subtype: "interrupt" }, this.cancelGraceMs).catch(
          () => {},
        );
      }
      cancelGraceTimer = setTimeout(() => {
        void this.close();
      }, this.cancelGraceMs);
      cancelGraceTimer.unref();
    };

    this.currentCancelCallback = triggerInterrupt;
    config.signal?.addEventListener("abort", triggerInterrupt, { once: true });

    try {
      await this.ensureConnected(config.onActivity, config.signal);
      if (cancelRequested) throw cancelledError();

      const modelId = config.model ?? this.defaultModelId;
      const modelInfo = this.findModel(modelId);
      const effort =
        config.effort &&
        (!modelInfo ||
          modelInfo.supportedEffortLevels.length === 0 ||
          modelInfo.supportedEffortLevels.includes(config.effort))
          ? config.effort
          : undefined;
      this.activeModelLabel = modelInfo
        ? formatModelLabel(modelInfo)
        : (modelId ?? this.resolvedModelId);
      this.activeEffort = effort;

      await this.applyTurnSettings(
        config.model,
        config.mode,
        effort,
        config.filter,
      );
      if (cancelRequested) throw cancelledError();

      const resultPromise = this.createTurnWaiter();
      this.writeUserMessage(task);
      promptSent = true;
      // Only steerable once the task itself is on stdin, so steering never
      // overtakes the prompt.
      this.activeTurnSteerable = config.steerable;
      this.emit("thinking", "Thinking");

      const result = await resultPromise;
      if (cancelGraceTimer !== undefined) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = undefined;
      }

      if (cancelRequested || config.signal?.aborted) throw cancelledError();

      const resultText = asString(result.result) ?? "";
      if (result.is_error || (result.subtype && result.subtype !== "success")) {
        if (this.returnedPlan === undefined) {
          throw this.resultError(result);
        }
      }

      this.emit("finished", formatTurnStatus("completed"));

      let text: string;
      if (this.returnedPlan !== undefined) {
        text = this.returnedPlan;
      } else {
        const streamed = this.pendingTexts.join("\n\n").trim();
        text = streamed || resultText.trim();
      }
      if (text.length > MAX_OUTPUT_CHARS) {
        text = text.slice(0, MAX_OUTPUT_CHARS);
        this.textTruncated = true;
      }
      if (this.textTruncated) {
        text = `${text}\n\n[Claude response truncated at ${MAX_OUTPUT_CHARS} characters]`;
      }

      const durationMs =
        typeof result.duration_ms === "number"
          ? result.duration_ms
          : Date.now() - startedAt;
      const resolvedModel = this.resolvedModelId
        ? this.findModel(this.resolvedModelId)
        : undefined;

      return {
        text,
        status: "completed",
        model:
          this.activeModelLabel ??
          (resolvedModel ? formatModelLabel(resolvedModel) : undefined),
        modelId: modelId ?? this.resolvedModelId,
        effort,
        agent: this.agent,
        mode: config.mode,
        activities: [...this.activities],
        plan: [...this.currentPlan],
        diff: this.buildTurnDiff(),
        tokenUsage: extractTokenUsage(result.usage),
        costUsd:
          typeof result.total_cost_usd === "number" && result.total_cost_usd > 0
            ? result.total_cost_usd
            : undefined,
        steeredNotes: [...this.steeredNotes],
        reviewTarget: config.reviewTarget,
        planReturned: this.returnedPlan !== undefined,
        durationMs,
      };
    } catch (error) {
      if (cancelGraceTimer !== undefined) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = undefined;
      }
      this.clearTurnWaiter();
      if (cancelRequested || config.signal?.aborted) throw cancelledError();
      if (error instanceof ClaudeStreamError) throw error;
      throw safeError(errorMessage(error));
    } finally {
      config.signal?.removeEventListener("abort", triggerInterrupt);
      if (cancelGraceTimer !== undefined) clearTimeout(cancelGraceTimer);
      this.clearTurnWaiter();
      for (const controller of this.interactiveControllers.values()) {
        controller.abort();
      }
      this.interactiveControllers.clear();
      this.turnActive = false;
      this.activeTurnSteerable = false;
      this.activeFilter = "none";
      this.currentInteractiveHandler = undefined;
      this.currentActivityHandler = undefined;
      this.currentCancelCallback = undefined;
      this.interactiveDepth = 0;
    }
  }

  private resetTurnState(): void {
    this.activities = [];
    this.currentPlan = [];
    this.taskIds.length = 0;
    this.fileDiffs.clear();
    this.steeredNotes = [];
    this.pendingTexts = [];
    this.textTruncated = false;
    this.activePreviewText = "";
    this.thinkingStartedAt = undefined;
    this.thinkingText = "";
    this.returnedPlan = undefined;
    this.tools.clear();
    this.finishedTools.clear();
    this.interactiveControllers.clear();
    this.interactiveDepth = 0;
  }

  private async applyTurnSettings(
    model: string | undefined,
    mode: ClaudePermissionMode,
    effort: string | undefined,
    filter: TurnFilter,
  ): Promise<void> {
    const desiredModel = model ?? this.defaultModelId;
    if (desiredModel && desiredModel !== this.appliedModel) {
      await this.control({ subtype: "set_model", model: desiredModel });
      this.appliedModel = desiredModel;
    }

    const nativeMode = toClaudePermissionMode(mode);
    if (nativeMode !== this.appliedPermissionMode) {
      await this.control({ subtype: "set_permission_mode", mode: nativeMode });
      this.appliedPermissionMode = nativeMode;
    }

    const settings: JsonObject = {};
    if ((effort ?? null) !== (this.appliedEffort ?? null)) {
      settings.effortLevel = effort ?? null;
    }
    // Reviews keep Bash (filtered to read-only git) but never fetch the web.
    const denyRules =
      filter === "review"
        ? [...REVIEW_DENY_RULES]
        : filter === "readOnly"
          ? [...READ_ONLY_DENY_RULES]
          : [];
    const denyKey = denyRules.join(",");
    if (denyKey !== this.appliedDenyKey) {
      settings.permissions = { deny: denyRules };
    }
    if (Object.keys(settings).length > 0) {
      await this.control({ subtype: "apply_flag_settings", settings });
      this.appliedEffort = effort;
      this.appliedDenyKey = denyKey;
    }
  }

  async close(): Promise<void> {
    if (this.closed && !this.child) return;
    this.closed = true;
    this.initialized = false;

    const closeErr = new ClaudeStreamError("Claude CLI closed.");
    for (const waiter of this.pending.values()) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.reject(closeErr);
    }
    this.pending.clear();
    for (const controller of this.interactiveControllers.values()) {
      controller.abort();
    }

    if (this.activeTurnWaiter) {
      const waiter = this.activeTurnWaiter;
      this.clearTurnWaiter();
      waiter.reject(closeErr);
    }

    const child = this.child;
    const exitPromise = this.exitPromise;
    this.child = undefined;
    this.exitPromise = undefined;
    this.sessionId = undefined;
    this.appliedModel = undefined;
    this.appliedPermissionMode = undefined;
    this.appliedEffort = undefined;
    this.appliedDenyKey = "";
    this.sessionAllowSignatures.clear();
    this.lines?.close();
    this.lines = undefined;

    if (!child || child.exitCode !== null) return;

    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    this.killChild(child, "SIGTERM");
    await this.waitForExit(exitPromise, TERM_GRACE_MS);

    if (child.exitCode === null) {
      this.killChild(child, "SIGKILL");
      await this.waitForExit(exitPromise, KILL_GRACE_MS);
    }
  }

  private loadInitialize(response: JsonObject): void {
    const models: ClaudeModelInfo[] = [];
    for (const entry of Array.isArray(response.models) ? response.models : []) {
      const model = asObject(entry);
      const value = asString(model.value);
      if (!value) continue;
      const levels = Array.isArray(model.supportedEffortLevels)
        ? model.supportedEffortLevels.filter(
            (level): level is string => typeof level === "string",
          )
        : [];
      models.push({
        value,
        resolvedModel: asString(model.resolvedModel),
        displayName: asString(model.displayName) ?? value,
        description: asString(model.description),
        supportsEffort: model.supportsEffort === true || levels.length > 0,
        supportedEffortLevels: levels,
      });
    }
    this.availableModels = models;
    this.defaultModelId =
      models.find((model) => model.value === "default")?.value ??
      models[0]?.value;

    const agents: ClaudeAgentInfo[] = [];
    for (const entry of Array.isArray(response.agents) ? response.agents : []) {
      const agent = asObject(entry);
      const name = asString(agent.name);
      if (!name) continue;
      agents.push({
        name,
        description: asString(agent.description),
        model: asString(agent.model),
      });
    }
    this.availableAgents = agents;
    const currentMode = asString(response.current_permission_mode);
    if (currentMode) this.appliedPermissionMode = currentMode;
  }

  private createTurnWaiter(): Promise<ResultPayload> {
    return new Promise<ResultPayload>((resolve, reject) => {
      const waiter: ActiveTurnWaiter = {
        resolve,
        reject,
        remainingMs: this.turnTimeoutMs,
        timerStartedAt: Date.now(),
      };
      waiter.timer = setTimeout(() => {
        if (this.activeTurnWaiter === waiter) this.activeTurnWaiter = undefined;
        reject(new ClaudeStreamError("Claude turn timed out."));
      }, this.turnTimeoutMs);
      waiter.timer.unref();
      this.activeTurnWaiter = waiter;
    });
  }

  private clearTurnWaiter(): void {
    const waiter = this.activeTurnWaiter;
    if (!waiter) return;
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    this.activeTurnWaiter = undefined;
  }

  private pauseTurnTimer(): void {
    this.interactiveDepth += 1;
    if (this.interactiveDepth !== 1) return;
    const waiter = this.activeTurnWaiter;
    if (!waiter || waiter.timer === undefined) return;
    clearTimeout(waiter.timer);
    waiter.timer = undefined;
    const elapsed = Date.now() - waiter.timerStartedAt;
    waiter.remainingMs = Math.max(1_000, waiter.remainingMs - elapsed);
  }

  private resumeTurnTimer(): void {
    this.interactiveDepth = Math.max(0, this.interactiveDepth - 1);
    if (this.interactiveDepth !== 0) return;
    const waiter = this.activeTurnWaiter;
    if (!waiter || waiter.timer !== undefined) return;
    waiter.timerStartedAt = Date.now();
    waiter.timer = setTimeout(() => {
      if (this.activeTurnWaiter === waiter) this.activeTurnWaiter = undefined;
      waiter.reject(new ClaudeStreamError("Claude turn timed out."));
    }, waiter.remainingMs);
    waiter.timer.unref();
  }

  private startProcess(): void {
    if (this.child) return;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.command, this.args, {
        cwd: this.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        env: { ...process.env, ...this.options.env },
      });
    } catch (error) {
      throw safeError(errorMessage(error));
    }

    this.child = child;
    this.stderrTail = "";
    this.exitPromise = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    child.stdin.on("error", () => {});

    this.lines = createInterface({ input: child.stdout });
    this.lines.on("line", (line) => this.receive(line));
    child.on("error", (error) => {
      this.initialized = false;
      this.failAll(safeError(error.message));
    });
    child.on("close", () => {
      if (this.child !== child) return;
      this.initialized = false;
      this.child = undefined;
      const tail = sanitizeExcerpt(this.stderrTail, 160);
      this.failAll(
        isAuthMessage(this.stderrTail)
          ? new ClaudeStreamError(AUTH_ERROR_TEXT)
          : new ClaudeStreamError(
              tail
                ? `Claude CLI exited unexpectedly: ${tail}`
                : "Claude CLI exited unexpectedly.",
            ),
      );
    });
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let message: JsonObject;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      message = parsed as JsonObject;
    } catch {
      // Claude may print non-JSON diagnostics; ignore them.
      return;
    }

    switch (message.type) {
      case "control_response":
        this.handleControlResponse(asObject(message.response));
        return;
      case "control_request":
        void this.handleControlRequest(
          asString(message.request_id) ?? "",
          asObject(message.request),
        );
        return;
      case "control_cancel_request": {
        const id = asString(message.request_id);
        if (id) this.interactiveControllers.get(id)?.abort();
        return;
      }
      case "system":
        this.handleSystem(message);
        return;
      case "stream_event":
        this.handleStreamEvent(message);
        return;
      case "assistant":
        this.handleAssistant(message);
        return;
      case "user":
        this.handleUser(message);
        return;
      case "result":
        this.handleResult(message as ResultPayload);
        return;
      default:
        return;
    }
  }

  private handleControlResponse(response: JsonObject): void {
    const id = asString(response.request_id);
    if (!id) return;
    const waiter = this.pending.get(id);
    if (!waiter) return;
    this.pending.delete(id);
    if (waiter.timer !== undefined) clearTimeout(waiter.timer);
    if (response.subtype === "error") {
      const message = asString(response.error) ?? "request failed";
      waiter.reject(
        isAuthMessage(message)
          ? new ClaudeStreamError(AUTH_ERROR_TEXT)
          : new ClaudeStreamError(
              `Claude ${waiter.subtype} failed: ${sanitizeExcerpt(message)}`,
            ),
      );
      return;
    }
    waiter.resolve(asObject(response.response));
  }

  private async handleControlRequest(
    requestId: string,
    request: JsonObject,
  ): Promise<void> {
    if (!requestId) return;
    const subtype = asString(request.subtype);
    if (subtype === "can_use_tool") {
      let response: JsonObject;
      try {
        response = await this.decideToolUse(requestId, request);
      } catch {
        response = {
          behavior: "deny",
          message: "Pi could not process this permission request.",
        };
      }
      this.respondControl(requestId, response);
      return;
    }
    if (subtype === "elicitation") {
      this.respondControl(requestId, { action: "decline" });
      return;
    }
    this.respondControlError(
      requestId,
      `Unsupported control request: ${subtype ?? "unknown"}`,
    );
  }

  private async decideToolUse(
    requestId: string,
    request: JsonObject,
  ): Promise<JsonObject> {
    const toolName = asString(request.tool_name) ?? "unknown";
    const input = asObject(request.input);
    const allow = (updatedInput: JsonObject = input): JsonObject => ({
      behavior: "allow",
      updatedInput,
    });
    const deny = (message: string, interrupt = false): JsonObject =>
      interrupt
        ? { behavior: "deny", message, interrupt: true }
        : { behavior: "deny", message };

    if (this.activeFilter === "review") {
      if (READ_ONLY_TOOLS.has(toolName)) return allow();
      if (
        toolName === "Bash" &&
        isReadOnlyGitCommand(asString(input.command) ?? "")
      ) {
        return allow();
      }
      this.activities.push(
        `● Declined (${describeToolUse(toolName, input, this.cwd)})`,
      );
      return deny(
        "This is an isolated read-only code review. Only read-only git inspection commands and Read/Glob/Grep are permitted.",
      );
    }

    if (this.activeFilter === "readOnly") {
      if (READ_ONLY_TOOLS.has(toolName)) return allow();
      return deny(
        `Pi read-only mode: ${toolName} is not permitted. Continue using read-only tools only.`,
      );
    }

    const handler = this.currentInteractiveHandler;

    if (toolName === "AskUserQuestion") {
      const questions = normalizeQuestions(input.questions);
      if (!handler || questions.length === 0) {
        return deny("The user is not available to answer questions right now.");
      }
      const reply = await this.askInteractive(
        { kind: "askUserQuestion", requestId, questions },
        "question",
        `Question: ${sanitizeExcerpt(questions[0]?.question ?? "", 80)}`,
      );
      if (
        reply?.kind !== "askUserQuestion" ||
        reply.cancelled ||
        !reply.answers ||
        Object.keys(reply.answers).length === 0
      ) {
        return deny("The user dismissed the question without answering.");
      }
      return allow({ ...input, answers: reply.answers });
    }

    if (toolName === "ExitPlanMode") {
      const plan = asString(input.plan) ?? "";
      if (!handler) {
        this.returnedPlan = plan;
        return deny(
          "The user will review this plan in Pi. Stop now without implementing anything.",
        );
      }
      const reply = await this.askInteractive(
        { kind: "exitPlanMode", requestId, plan },
        "permission",
        "Plan ready for review",
      );
      const action = reply?.kind === "exitPlanMode" ? reply.action : "cancel";
      if (action === "returnPlan") {
        this.returnedPlan = plan;
        this.activities.push("● Plan returned to Pi");
        return deny(
          "The user chose to take this plan back to Pi. Stop now: do not implement it and do not call any further tools.",
        );
      }
      if (action === "approveAndExecute") {
        this.activities.push("● Plan approved — executing in Claude");
        // Claude leaves plan mode itself; force a re-sync before the next turn.
        this.appliedPermissionMode = undefined;
        return allow();
      }
      if (action === "revise") {
        const feedback =
          reply?.kind === "exitPlanMode" ? reply.feedback?.trim() : undefined;
        this.activities.push(
          `↳ Plan revision: ${sanitizeExcerpt(feedback ?? "", 90)}`,
        );
        return deny(
          `The user wants the plan revised before approving it. Feedback: ${feedback || "(none given)"}. Update the plan and call ExitPlanMode again.`,
        );
      }
      this.currentCancelCallback?.();
      return deny("The user cancelled this turn.", true);
    }

    const signature = `${toolName}:${JSON.stringify(input)}`;
    if (this.sessionAllowSignatures.has(signature)) return allow();

    const suggestions = Array.isArray(request.permission_suggestions)
      ? request.permission_suggestions.map(asObject)
      : [];
    if (!handler) {
      return deny("Pi declined this tool call (no interactive UI available).");
    }

    const permissionRequest: Extract<
      InteractiveRequest,
      { kind: "toolPermission" }
    > = {
      kind: "toolPermission",
      requestId,
      toolName,
      input,
      title: asString(request.title) ?? asString(request.display_name),
      description: asString(request.description),
      decisionReason: asString(request.decision_reason),
      blockedPath: asString(request.blocked_path),
      hasSessionSuggestions: suggestions.length > 0,
    };
    const { title } = formatPermissionDetails(permissionRequest, this.cwd);
    const reply = await this.askInteractive(
      permissionRequest,
      "permission",
      title,
    );
    const decision =
      reply?.kind === "toolPermission" ? reply.decision : "decline";

    if (decision === "accept") return allow();
    if (decision === "acceptForSession") {
      if (suggestions.length === 0) {
        this.sessionAllowSignatures.add(signature);
        return allow();
      }
      return {
        ...allow(),
        updatedPermissions: suggestions.map((suggestion) => ({
          ...suggestion,
          destination: "session",
        })),
      };
    }
    if (decision === "cancel") {
      this.currentCancelCallback?.();
      return deny("The user cancelled this turn.", true);
    }
    return deny(
      "The user declined this tool call in Pi. Adapt your approach without it.",
    );
  }

  private async askInteractive(
    request: InteractiveRequest,
    phase: "permission" | "question",
    statusText: string,
  ): Promise<InteractiveResponse | undefined> {
    const handler = this.currentInteractiveHandler;
    if (!handler) return undefined;
    const controller = new AbortController();
    this.interactiveControllers.set(request.requestId, controller);
    const previousPhase = this.lastPhase;
    const previousText = this.lastStatusText;
    this.emit(phase, statusText);
    this.pauseTurnTimer();
    try {
      return await handler(request, controller.signal);
    } catch {
      return undefined;
    } finally {
      this.interactiveControllers.delete(request.requestId);
      this.resumeTurnTimer();
      if (this.lastPhase === phase && this.turnActive) {
        this.emit(
          previousPhase === "permission" || previousPhase === "question"
            ? "tool"
            : previousPhase,
          previousPhase === "permission" || previousPhase === "question"
            ? "Working"
            : previousText,
        );
      }
    }
  }

  private handleSystem(message: JsonObject): void {
    const subtype = asString(message.subtype);
    if (subtype === "init") {
      this.sessionId = asString(message.session_id) ?? this.sessionId;
      const model = asString(message.model);
      if (model) this.resolvedModelId = model;
      const mode = asString(message.permissionMode);
      if (mode) this.appliedPermissionMode = mode;
      return;
    }
    if (subtype === "status") {
      const mode = asString(message.permissionMode);
      if (mode) this.appliedPermissionMode = mode;
      return;
    }
    if (!this.turnActive) return;
    const subagentType = asString(message.subagent_type);
    if (!subagentType) return;
    const description = sanitizeExcerpt(
      asString(message.description) ?? "",
      80,
    );
    if (subtype === "task_started") {
      this.activities.push(
        `◈ Subagent ${subagentType} started${description ? `: ${description}` : ""}`,
      );
      this.emit("tool", `◈ ${subagentType}: ${description || "working"}`);
      return;
    }
    if (subtype === "task_progress") {
      this.emit("tool", `◈ ${subagentType}: ${description || "working"}`);
      return;
    }
    if (subtype === "task_notification") {
      const status = asString(message.status) ?? "finished";
      this.activities.push(
        `◈ Subagent ${subagentType} ${status}${description ? `: ${description}` : ""}`,
      );
      this.emit("tool", `◈ ${subagentType} ${status}`);
    }
  }

  private handleStreamEvent(message: JsonObject): void {
    if (!this.turnActive || message.parent_tool_use_id) return;
    const event = asObject(message.event);
    const type = asString(event.type);
    if (type === "content_block_start") {
      const block = asObject(event.content_block);
      if (block.type === "thinking" || block.type === "redacted_thinking") {
        this.thinkingStartedAt = Date.now();
        this.thinkingText = "";
        this.emit("thinking", "Thinking");
      } else if (block.type === "text") {
        this.activePreviewText = "";
      } else if (block.type === "tool_use") {
        const name = asString(block.name) ?? "tool";
        this.emit("tool", `Preparing: ${sanitizeExcerpt(name, 60)}`);
      }
      return;
    }
    if (type === "content_block_delta") {
      const delta = asObject(event.delta);
      if (delta.type === "thinking_delta") {
        this.thinkingText += asString(delta.thinking) ?? "";
        const headline = extractThinkingHeadline(this.thinkingText);
        this.emit("thinking", headline ? `Thinking: ${headline}` : "Thinking");
      } else if (delta.type === "text_delta") {
        this.activePreviewText = (
          this.activePreviewText + (asString(delta.text) ?? "")
        ).slice(-STREAM_PREVIEW_CHARS * 2);
        this.emit("message", "Responding");
      }
    }
  }

  private handleAssistant(message: JsonObject): void {
    if (!this.turnActive) return;
    const parent = asString(message.parent_tool_use_id);
    const content = asObject(message.message).content;
    const blocks = Array.isArray(content) ? content.map(asObject) : [];

    if (parent) {
      const subagent = this.tools.get(parent);
      const agentName =
        asString(subagent?.input.subagent_type) ??
        asString(message.subagent_type) ??
        "subagent";
      for (const block of blocks) {
        if (block.type === "tool_use") {
          const label = describeToolUse(
            asString(block.name) ?? "tool",
            asObject(block.input),
            this.cwd,
          );
          this.emit("tool", `◈ ${agentName}: ${label}`);
        } else if (block.type === "text") {
          const text = asString(block.text) ?? "";
          if (text.trim()) {
            this.emit("tool", `◈ ${agentName}: ${sanitizeExcerpt(text, 80)}`);
          }
        }
      }
      return;
    }

    for (const block of blocks) {
      if (block.type === "thinking" || block.type === "redacted_thinking") {
        const text = asString(block.thinking) ?? this.thinkingText;
        const headline = extractThinkingHeadline(text || this.thinkingText);
        const seconds =
          this.thinkingStartedAt !== undefined
            ? `${Math.max(0.1, (Date.now() - this.thinkingStartedAt) / 1000).toFixed(1)}s`
            : undefined;
        const base = seconds ? `○ Thought for ${seconds}` : "○ Thought";
        this.activities.push(headline ? `${base} — ${headline}` : base);
        this.thinkingStartedAt = undefined;
        this.thinkingText = "";
        this.emit("thinking", headline ? `Thought: ${headline}` : "Thinking");
        continue;
      }
      if (block.type === "text") {
        const text = asString(block.text) ?? "";
        if (!text.trim()) continue;
        const used = this.pendingTexts.reduce((n, t) => n + t.length, 0);
        if (used + text.length > MAX_OUTPUT_CHARS) {
          this.pendingTexts.push(
            text.slice(0, Math.max(0, MAX_OUTPUT_CHARS - used)),
          );
          this.textTruncated = true;
        } else {
          this.pendingTexts.push(text);
        }
        this.activePreviewText = text.slice(-STREAM_PREVIEW_CHARS * 2);
        this.emit("message", "Responding");
        continue;
      }
      if (block.type === "tool_use") {
        this.flushCommentary();
        const id = asString(block.id) ?? `tool-${this.tools.size}`;
        const name = asString(block.name) ?? "tool";
        const input = asObject(block.input);
        const label = describeToolUse(name, input, this.cwd);
        this.tools.set(id, { name, input, label });
        this.trackPlanTool(name, input);
        this.emit("tool", `Running: ${label}`);
      }
    }
  }

  private flushCommentary(): void {
    for (const text of this.pendingTexts) {
      this.activities.push(`\uf075 ${sanitizeExcerpt(text, 100)}`);
    }
    this.pendingTexts = [];
  }

  private trackPlanTool(name: string, input: JsonObject): void {
    if (name === "TodoWrite" && Array.isArray(input.todos)) {
      const next: PlanStep[] = [];
      for (const entry of input.todos) {
        const todo = asObject(entry);
        const text = asString(todo.content) ?? asString(todo.activeForm);
        if (!text?.trim()) continue;
        next.push({
          step: sanitizeExcerpt(text, 100),
          status: toPlanStatus(todo.status),
        });
      }
      this.currentPlan = next;
      return;
    }
    if (name === "TaskCreate") {
      const subject = asString(input.subject) ?? asString(input.description);
      if (!subject?.trim()) return;
      this.currentPlan = [
        ...this.currentPlan,
        { step: sanitizeExcerpt(subject, 100), status: "pending" },
      ];
      this.taskIds.push(String(this.taskIds.length + 1));
      return;
    }
    if (name === "TaskUpdate") {
      const taskId = String(input.taskId ?? input.id ?? "");
      const index = this.taskIds.indexOf(taskId);
      if (index < 0) return;
      if (input.status === "deleted") {
        this.currentPlan = this.currentPlan.filter((_, i) => i !== index);
        this.taskIds.splice(index, 1);
        return;
      }
      const current = this.currentPlan[index];
      if (!current) return;
      const subject = asString(input.subject);
      const next = [...this.currentPlan];
      next[index] = {
        step: subject?.trim() ? sanitizeExcerpt(subject, 100) : current.step,
        status:
          input.status === undefined
            ? current.status
            : toPlanStatus(input.status),
      };
      this.currentPlan = next;
    }
  }

  private handleUser(message: JsonObject): void {
    if (!this.turnActive || message.parent_tool_use_id) return;
    const content = asObject(message.message).content;
    if (!Array.isArray(content)) return;
    for (const entry of content) {
      const block = asObject(entry);
      if (block.type !== "tool_result") continue;
      const id = asString(block.tool_use_id);
      if (!id || this.finishedTools.has(id)) continue;
      this.finishedTools.add(id);
      const tool = this.tools.get(id);
      if (!tool) continue;
      const resultText =
        typeof block.content === "string"
          ? block.content
          : JSON.stringify(block.content ?? "");
      const declined =
        /doesn't want to proceed|permission to use .* (?:has been|was) denied|declined this tool call|read-only mode|isolated read-only code review|user (?:declined|cancelled)/i.test(
          resultText,
        );
      const failed = block.is_error === true;
      if (tool.name === "TodoWrite" || tool.name.startsWith("Task")) {
        if (!failed) continue;
      }
      if (
        tool.name === "ExitPlanMode" ||
        tool.name === "AskUserQuestion" ||
        HIDDEN_TOOLS.has(tool.name)
      ) {
        continue;
      }
      if (tool.name === "TaskCreate" && !failed) {
        const created = asObject(asObject(message.tool_use_result).task);
        const createdId = asString(created.id);
        if (createdId) this.taskIds[this.taskIds.length - 1] = createdId;
      }
      const verb = declined
        ? "Declined"
        : failed
          ? "Failed"
          : toolVerb(tool.name);
      // "Read src/a.ts" → "● Read (src/a.ts)"; keep the tool name otherwise.
      const label =
        verb === toolVerb(tool.name) && tool.label.startsWith(`${tool.name} `)
          ? tool.label.slice(tool.name.length + 1)
          : tool.label;
      this.activities.push(`● ${verb} (${label})`);
      if (
        !declined &&
        !failed &&
        ["Edit", "MultiEdit", "Write", "NotebookEdit"].includes(tool.name)
      ) {
        this.recordFileDiff(tool, message.tool_use_result);
      }
      this.emit("tool", `${verb}: ${label}`);
    }
  }

  private recordFileDiff(tool: TrackedTool, toolUseResult: unknown): void {
    const diff = buildFileDiff(tool.name, tool.input, toolUseResult, this.cwd);
    if (!diff) return;
    const filePath =
      asString(asObject(toolUseResult).filePath) ??
      asString(tool.input.file_path) ??
      asString(tool.input.notebook_path) ??
      "file";
    if (isClaudePlanFile(filePath)) return;
    const existing = this.fileDiffs.get(filePath) ?? [];
    if (existing.length > 0) {
      // Keep only hunks for repeat edits of the same file.
      existing.push(
        diff
          .split("\n")
          .slice(diff.includes("new file") ? 4 : 3)
          .join("\n"),
      );
    } else {
      existing.push(diff);
    }
    this.fileDiffs.set(filePath, existing);
  }

  private buildTurnDiff(): TurnDiffSummary | undefined {
    if (this.fileDiffs.size === 0) return undefined;
    const combined = [...this.fileDiffs.values()]
      .map((parts) => parts.join("\n"))
      .join("\n");
    return parseUnifiedDiffSummary(combined);
  }

  private handleResult(message: ResultPayload): void {
    const waiter = this.activeTurnWaiter;
    if (!waiter) return;
    this.clearTurnWaiter();
    waiter.resolve(message);
  }

  private resultError(result: ResultPayload): ClaudeStreamError {
    const errors = Array.isArray(result.errors)
      ? result.errors.filter((e): e is string => typeof e === "string")
      : [];
    const message =
      asString(result.result) ||
      errors.join("; ") ||
      asString(result.terminal_reason) ||
      asString(result.subtype) ||
      "Claude turn failed.";
    if (isAuthMessage(message)) return new ClaudeStreamError(AUTH_ERROR_TEXT);
    if (result.subtype === "error_max_turns") {
      return new ClaudeStreamError(
        "Claude turn stopped: maximum turns reached.",
      );
    }
    return new ClaudeStreamError(
      `Claude turn failed: ${sanitizeExcerpt(message, 160)}`,
    );
  }

  private emit(phase: DelegationPhase, text: string): void {
    this.lastPhase = phase;
    this.lastStatusText = text;
    const preview =
      this.activePreviewText.length > 0
        ? this.activePreviewText.slice(-STREAM_PREVIEW_CHARS)
        : undefined;
    this.currentActivityHandler?.({
      phase,
      text,
      model: this.activeModelLabel,
      effort: this.activeEffort,
      agent: this.agent,
      mode: this.activeMode,
      activities: [...this.activities],
      plan: [...this.currentPlan],
      preview,
      steerable: this.canSteerActiveTurn(),
    });
  }

  private control(
    request: JsonObject,
    timeoutMs = CONTROL_TIMEOUT_MS,
  ): Promise<JsonObject> {
    if (!this.child || this.closed) {
      return Promise.reject(
        new ClaudeStreamError("Claude CLI is not running."),
      );
    }
    const subtype = asString(request.subtype) ?? "request";
    const id = `pi-${this.nextRequestId++}`;
    return new Promise((resolve, reject) => {
      const waiter: PendingControl = { resolve, reject, subtype };
      waiter.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new ClaudeStreamError(`Claude CLI timed out during ${subtype}.`),
        );
      }, timeoutMs);
      waiter.timer.unref();
      this.pending.set(id, waiter);
      this.write({ type: "control_request", request_id: id, request });
    });
  }

  private respondControl(requestId: string, response: JsonObject): void {
    this.write({
      type: "control_response",
      response: { subtype: "success", request_id: requestId, response },
    });
  }

  private respondControlError(requestId: string, error: string): void {
    this.write({
      type: "control_response",
      response: { subtype: "error", request_id: requestId, error },
    });
  }

  private writeUserMessage(text: string): void {
    this.write({
      type: "user",
      session_id: this.sessionId ?? "",
      parent_tool_use_id: null,
      message: { role: "user", content: [{ type: "text", text }] },
    });
  }

  private write(message: JsonObject): void {
    if (!this.child || this.closed) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
    if (this.activeTurnWaiter) {
      const waiter = this.activeTurnWaiter;
      this.clearTurnWaiter();
      waiter.reject(error);
    }
  }

  private killChild(
    child: ChildProcessWithoutNullStreams,
    signal: NodeJS.Signals,
  ): void {
    if (process.platform === "win32") {
      child.kill();
      return;
    }
    try {
      if (child.pid === undefined) throw new Error("missing child pid");
      process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  }

  private async waitForExit(
    exitPromise: Promise<void> | undefined,
    timeoutMs: number,
  ): Promise<void> {
    if (!exitPromise) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      exitPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }
}

function normalizeQuestions(raw: unknown): AskUserQuestionItem[] {
  if (!Array.isArray(raw)) return [];
  const questions: AskUserQuestionItem[] = [];
  for (const entry of raw) {
    const item = asObject(entry);
    const question = asString(item.question);
    if (!question?.trim()) continue;
    const options = (Array.isArray(item.options) ? item.options : [])
      .map(asObject)
      .map((option) => ({
        label: asString(option.label) ?? "",
        description: asString(option.description),
      }))
      .filter((option) => option.label.trim().length > 0);
    questions.push({
      question,
      header: asString(item.header),
      multiSelect: item.multiSelect === true,
      options,
    });
  }
  return questions;
}

function extractTokenUsage(raw: unknown): TokenUsageSummary | undefined {
  const usage = asObject(raw);
  const num = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  const input = num(usage.input_tokens);
  const cacheCreation = num(usage.cache_creation_input_tokens);
  const cacheRead = num(usage.cache_read_input_tokens);
  const output = num(usage.output_tokens);
  const total = input + cacheCreation + cacheRead + output;
  if (total <= 0) return undefined;
  return {
    totalTokens: total,
    inputTokens: input + cacheCreation + cacheRead,
    cachedInputTokens: cacheRead,
    outputTokens: output,
  };
}
