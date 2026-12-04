import {
  type AgentCommandInput,
  type AgentSettingOption,
  type BaseToolParams,
  collectAgentQuestions,
  combineSignals,
  createAgentExtension,
  type DelegationContext,
  formatAgentBadge,
  formatCompactLine,
  formatModelBadge,
  type HeaderBadge,
  promptPermissionSelect,
  type RunTurnRequest,
} from "@pi-contrib/pi-agent";
import { Type } from "typebox";
import {
  type ClaudePermissionMode,
  ClaudeStreamSession,
  type ClaudeStreamSessionOptions,
  EFFORT_LEVELS,
  formatPermissionBadge,
  formatPermissionDetails,
  formatPermissionMode,
  formatTurnStatus,
  type InteractiveRequest,
  type InteractiveResponse,
  isPermissionMode,
  PERMISSION_MODES,
  type ToolPermissionDecision,
} from "./stream-json-client.ts";

export const CUSTOM_MESSAGE_TYPE = "claude-delegation";

const DEFAULT_VALUE = "default";
const NO_AGENT = "";
const PLAN_PREVIEW_LINES = 24;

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

const CLAUDE_EXTRA_DENYLIST: readonly string[] = [
  "theme",
  "vim",
  "terminal-setup",
  "statusline",
  "permissions",
  "cost",
];

function inferClaudeCommandInput(
  argumentHint: string | undefined,
): AgentCommandInput {
  const trimmed = argumentHint?.trim();
  if (!trimmed) return "optional";
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return "optional";
  return "required";
}

type ClaudeState = {
  permissionMode: ClaudePermissionMode;
  preferredModelId?: string;
  preferredEffort?: string;
  preferredAgent?: string;
  warnedUnavailableModel?: string;
  shareContext: boolean;
};

type ClaudeToolParams = BaseToolParams & {
  effort?: string;
  agent?: string;
  mode?: ClaudePermissionMode;
};

function formatPlanPreview(plan: string): string {
  const lines = plan.replace(/\r/g, "").trim().split("\n");
  if (lines.length <= PLAN_PREVIEW_LINES) return lines.join("\n");
  return `${lines.slice(0, PLAN_PREVIEW_LINES).join("\n")}\n… ${lines.length - PLAN_PREVIEW_LINES} more lines`;
}

/** Bridge one Claude interactive request (permission, question, plan) to Pi's UI. */
export async function handleInteractiveRequest(
  request: InteractiveRequest,
  ctx: DelegationContext,
  signal: AbortSignal | undefined,
): Promise<InteractiveResponse> {
  if (request.kind === "toolPermission") {
    const { title, detail } = formatPermissionDetails(request, ctx.cwd);
    const decision = await promptPermissionSelect<ToolPermissionDecision>(ctx, {
      title: `Claude approval: ${title}`,
      detail,
      choices: PERMISSION_CHOICES,
      signal,
      onAborted: "cancel",
      onDenied: "decline",
    });
    return { kind: "toolPermission", decision };
  }

  if (request.kind === "askUserQuestion") {
    // Claude keys AskUserQuestion answers by the question text.
    const collected = await collectAgentQuestions(
      request.questions.map((item) => ({
        id: item.question,
        question: item.question,
        header: item.header,
        multiSelect: item.multiSelect,
        allowOther: true,
        options: item.options.map((option) => ({
          label: option.label,
          description: option.description,
        })),
      })),
      ctx,
      {
        agentName: "Claude",
        signal,
        allowSkip: false,
        finishLabel: undefined,
      },
    );
    if (!collected) return { kind: "askUserQuestion", cancelled: true };
    return { kind: "askUserQuestion", answers: collected.answersById };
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

/** Non-interactive runs fall back to read-only unless they only plan. */
function effectiveMode(
  requested: ClaudePermissionMode,
  hasUI: boolean,
): ClaudePermissionMode {
  return hasUI || requested === "plan" || requested === "readOnly"
    ? requested
    : "readOnly";
}

function resolveEffectiveEffort(
  session: ClaudeStreamSession,
  modelId: string | undefined,
  preferredEffort: string | undefined,
  overrideEffort: string | undefined,
): string | undefined {
  const wanted = overrideEffort ?? preferredEffort;
  if (!wanted) return undefined;
  const modelInfo = session.findModel(modelId ?? session.getDefaultModelId());
  const supported = modelInfo?.supportedEffortLevels ?? [];
  if (overrideEffort || supported.length === 0 || supported.includes(wanted)) {
    return wanted;
  }
  return undefined;
}

function buildEffortOptions(
  session: ClaudeStreamSession | undefined,
  modelId: string | undefined,
): AgentSettingOption[] {
  const selected = session?.findModel(modelId ?? session.getDefaultModelId());
  const levels = new Set(selected?.supportedEffortLevels);
  const ordered =
    levels.size > 0
      ? [
          ...EFFORT_LEVELS.filter((l) => levels.has(l)),
          ...[...levels].filter((l) => !EFFORT_LEVELS.includes(l)),
        ]
      : [...EFFORT_LEVELS];
  return [
    {
      value: DEFAULT_VALUE,
      label: "Default",
      description: "Follow your Claude Code settings.",
    },
    ...ordered.map((level) => ({ value: level, label: level })),
  ];
}

function defaultModelLabel(session: ClaudeStreamSession | undefined): string {
  const name = session?.getModelDisplayName(session.getDefaultModelId());
  return name ? `Default (${name})` : "Default";
}

function buildModelOptions(session: ClaudeStreamSession): AgentSettingOption[] {
  return [
    {
      value: DEFAULT_VALUE,
      label: defaultModelLabel(session),
      description: "Follow Claude Code's default model",
    },
    ...session
      .getAvailableModels()
      .filter((model) => model.value !== DEFAULT_VALUE)
      .map((model) => ({
        value: model.value,
        label: session.getModelDisplayName(model.value) ?? model.value,
        description: model.value,
      })),
  ];
}

function buildAgentOptions(session: ClaudeStreamSession): AgentSettingOption[] {
  return [
    { value: NO_AGENT, label: "None", description: "Claude's main agent" },
    ...session.getAvailableAgents().map((agent) => ({
      value: agent.name,
      label: agent.name,
      description: agent.description
        ? formatCompactLine(agent.description, 80)
        : undefined,
    })),
  ];
}

async function resolveModel({
  session,
  state,
  params,
  ctx,
  signal,
  onActivity,
}: Pick<
  RunTurnRequest<ClaudeStreamSession, ClaudeState, ClaudeToolParams>,
  "session" | "state" | "params" | "ctx" | "signal" | "onActivity"
>): Promise<string | undefined> {
  if (params?.model !== undefined) return params.model;
  const saved = state.preferredModelId;
  if (!saved) return undefined;
  await session.ensureConnected(onActivity, signal);
  if (session.getAvailableModels().length === 0 || session.findModel(saved))
    return saved;
  if (state.warnedUnavailableModel !== saved) {
    ctx.ui.notify(
      `Saved Claude model "${saved}" is unavailable; using default.`,
      "warning",
    );
    state.warnedUnavailableModel = saved;
  }
  return undefined;
}

export type ClaudeExtensionOptions = ClaudeStreamSessionOptions & {
  settingsPath?: string | false;
};

export function createClaudeExtension({
  settingsPath,
  ...sessionOptions
}: ClaudeExtensionOptions = {}) {
  const extraParameters = {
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
  };

  return createAgentExtension<
    ClaudeStreamSession,
    ClaudeState,
    typeof extraParameters,
    ClaudeToolParams
  >({
    name: "Claude",
    commandName: "claude",
    commandDescription:
      "Delegate a task, plan, or code review to the Claude Code CLI agent (claude)",
    customMessageType: CUSTOM_MESSAGE_TYPE,
    contextTagName: "claude_delegation",
    tool: {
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
      taskDescription:
        "The task to delegate to the Claude Code CLI agent (claude). Required unless 'review' is specified.",
      modelDescription:
        "Optional single-turn Claude model override (e.g. opus, sonnet, haiku); does not change the sticky model.",
      readOnlyDescription: "Shorthand for mode: 'readOnly'.",
      newSessionDescription:
        "Reset the warm Claude session before running this task.",
      contextDescription:
        "Share the recent Pi conversation with Claude as background (bounded and redacted). Defaults to the sticky /claude context setting.",
      extraParameters,
      formatCallBadges(args) {
        const badges: HeaderBadge[] = [];
        const badge = formatModelBadge(args.model, args.effort);
        if (badge) badges.push({ text: badge, color: "text" });
        const agentBadge = formatAgentBadge(args.agent);
        if (agentBadge) badges.push({ text: agentBadge, color: "accent" });
        if (args.review) {
          badges.push({
            text: `[review: ${args.review.target}]`,
            color: "muted",
          });
        }
        const mode: ClaudePermissionMode | undefined = args.review
          ? "readOnly"
          : (args.mode ?? (args.readOnly ? "readOnly" : undefined));
        const modeBadge = formatPermissionBadge(mode);
        if (modeBadge) badges.push({ text: modeBadge, color: "muted" });
        if (args.newSession) {
          badges.push({ text: "[new session]", color: "muted" });
        }
        if (args.context) {
          badges.push({ text: "[+context]", color: "muted" });
        }
        return badges;
      },
    },
    createInitialState: () => ({
      permissionMode: "ask",
      preferredModelId: undefined,
      preferredEffort: undefined,
      preferredAgent: undefined,
      shareContext: false,
    }),
    getSessionKey: (cwd, state) => `${cwd}\0${state.preferredAgent ?? ""}`,
    createSession: (cwd, state) =>
      new ClaudeStreamSession(cwd, {
        ...sessionOptions,
        agent: state.preferredAgent,
      }),
    async acquireToolSession({ cwd, state, params, isReview, getWarmSession }) {
      const agentOverride = params.agent?.trim() || undefined;
      const useTemporary =
        !isReview &&
        agentOverride !== undefined &&
        agentOverride !== state.preferredAgent;
      if (useTemporary) {
        return {
          session: new ClaudeStreamSession(cwd, {
            ...sessionOptions,
            agent: agentOverride,
          }),
          ephemeral: true,
        };
      }
      return { session: await getWarmSession(), ephemeral: false };
    },
    formatStatus: formatTurnStatus,
    formatContextMeta(result) {
      if (!result.planReturned) return {};
      return {
        metaLines: [
          "Claude produced the plan below in plan mode; it has not been implemented.",
        ],
        llmPrefix: "[Claude plan — produced in plan mode, not implemented]",
      };
    },
    steering: {
      promptTitle: "Steer Claude:",
      placeholder: "Course-correct the active turn...",
    },
    getInitialPanelMeta(session, state, slashOverride) {
      const mode = isPermissionMode(slashOverride)
        ? slashOverride
        : state.permissionMode;
      const effectiveModel = state.preferredModelId;
      const effectiveEffort = resolveEffectiveEffort(
        session,
        effectiveModel,
        state.preferredEffort,
        undefined,
      );
      return {
        startingText: "Starting Claude Code",
        model: session.getModelDisplayName(
          effectiveModel ?? session.getDefaultModelId(),
        ),
        effort: effectiveEffort,
        agent: session.agent,
        modeBadge: formatPermissionBadge(mode),
      };
    },
    delegatePromptTitle: (state) =>
      `Delegate task to Claude (${formatPermissionMode(state.permissionMode)}):`,
    commands: {
      extraDenylist: CLAUDE_EXTRA_DENYLIST,
      getBuiltinCommands() {
        return [
          {
            name: "plan",
            description: "Explore and produce a plan without editing files",
            argumentHint: "<task>",
            input: "required",
            async run(api, args) {
              await api.runSlashTask(args, { slashOverride: "plan" });
            },
          },
        ];
      },
      getDiscoveredCommands(session) {
        return session.getAvailableCommands().map((cmd) => ({
          name: cmd.name,
          description: cmd.description,
          argumentHint: cmd.argumentHint,
          input: inferClaudeCommandInput(cmd.argumentHint),
        }));
      },
    },
    describeStatus({ activeSession, lastKnownSession, state }) {
      const known = activeSession ?? lastKnownSession;
      const activeModelId =
        state.preferredModelId ?? known?.getDefaultModelId();
      const activeModelName = known
        ? known.getModelDisplayName(activeModelId)
        : activeModelId;
      return [
        "Claude",
        formatModelBadge(activeModelName, state.preferredEffort),
        formatAgentBadge(state.preferredAgent),
        formatPermissionMode(state.permissionMode),
        state.shareContext ? "+Pi context" : undefined,
        activeSession ? "active session" : "idle",
      ]
        .filter(Boolean)
        .join(" · ");
    },
    async runTurn({
      session,
      state,
      prompt,
      source,
      params,
      slashOverride,
      ctx,
      signal,
      onActivity,
    }) {
      const requestedMode: ClaudePermissionMode =
        source === "tool"
          ? (params?.mode ??
            (params?.readOnly ? "readOnly" : undefined) ??
            state.permissionMode)
          : isPermissionMode(slashOverride)
            ? slashOverride
            : state.permissionMode;
      const mode = effectiveMode(requestedMode, ctx.hasUI);
      const effectiveModel = await resolveModel({
        session,
        state,
        params,
        ctx,
        signal,
        onActivity,
      });
      const effectiveEffort = resolveEffectiveEffort(
        session,
        effectiveModel,
        state.preferredEffort,
        params?.effort,
      );
      const result = await session.runTurn(prompt, {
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
        onActivity: onActivity
          ? (activity) =>
              onActivity({
                ...activity,
                modeBadge: formatPermissionBadge(activity.mode),
              })
          : undefined,
      });
      return {
        ...result,
        modeBadge: formatPermissionBadge(result.mode),
      };
    },
    review: {
      getInitialPanelMeta(session, state) {
        const effectiveModel = state.preferredModelId;
        const effectiveEffort = resolveEffectiveEffort(
          session,
          effectiveModel,
          state.preferredEffort,
          undefined,
        );
        return {
          startingText: "Starting Claude Code",
          model: session.getModelDisplayName(
            effectiveModel ?? session.getDefaultModelId(),
          ),
          effort: effectiveEffort,
          modeBadge: formatPermissionBadge("readOnly"),
        };
      },
      async runReview({
        session,
        state,
        target,
        params,
        ctx,
        signal,
        onActivity,
      }) {
        const effectiveModel = await resolveModel({
          session,
          state,
          params,
          ctx,
          signal,
          onActivity,
        });
        const effectiveEffort = resolveEffectiveEffort(
          session,
          effectiveModel,
          state.preferredEffort,
          params?.effort,
        );
        const result = await session.runReview({
          target,
          model: effectiveModel,
          effort: effectiveEffort,
          signal,
          onActivity: onActivity
            ? (activity) =>
                onActivity({
                  ...activity,
                  modeBadge: formatPermissionBadge(activity.mode),
                })
            : undefined,
        });
        return {
          ...result,
          modeBadge: formatPermissionBadge(result.mode),
        };
      },
    },
    settings: {
      namespace: "claude",
      filePath: settingsPath,
      serialize: (state) => ({
        model: state.preferredModelId,
        effort: state.preferredEffort,
        permissionMode: state.permissionMode,
        shareContext: state.shareContext,
      }),
      hydrate(state, data) {
        if (typeof data.model === "string" && data.model.trim())
          state.preferredModelId = data.model;
        if (typeof data.effort === "string" && data.effort.trim())
          state.preferredEffort = data.effort;
        if (isPermissionMode(data.permissionMode))
          state.permissionMode = data.permissionMode;
        if (typeof data.shareContext === "boolean")
          state.shareContext = data.shareContext;
      },
      getItems({ state, activeSession, lastKnownSession }) {
        const known = activeSession ?? lastKnownSession;
        return [
          {
            kind: "select",
            id: "model",
            label: "Model",
            description:
              "Model for Claude turns, as reported live by Claude Code.",
            searchable: true,
            currentValue: state.preferredModelId
              ? (known?.getModelDisplayName(state.preferredModelId) ??
                state.preferredModelId)
              : defaultModelLabel(known),
            currentOptionValue: state.preferredModelId ?? DEFAULT_VALUE,
            getCachedOptions: () =>
              known?.getAvailableModels().length
                ? buildModelOptions(known)
                : undefined,
            loadOptions: async ({ ensureSession }) =>
              buildModelOptions(await ensureSession()),
            onSelect(value, { state, activeSession, lastKnownSession }) {
              const session = activeSession ?? lastKnownSession;
              const defaultId = session?.getDefaultModelId();
              state.preferredModelId =
                value === DEFAULT_VALUE || value === defaultId
                  ? undefined
                  : value;
              const supported = session?.findModel(
                state.preferredModelId ?? defaultId,
              )?.supportedEffortLevels;
              if (
                supported?.length &&
                state.preferredEffort &&
                !supported.includes(state.preferredEffort)
              ) {
                state.preferredEffort = undefined;
              }
            },
          },
          {
            kind: "select",
            id: "effort",
            label: "Reasoning effort",
            description:
              "Default follows your Claude Code settings. Available levels depend on the selected model.",
            searchable: false,
            currentValue: state.preferredEffort ?? "Default",
            currentOptionValue: state.preferredEffort ?? DEFAULT_VALUE,
            getCachedOptions: () =>
              buildEffortOptions(known, state.preferredModelId),
            loadOptions: async () =>
              buildEffortOptions(known, state.preferredModelId),
            onSelect(value, { state }) {
              state.preferredEffort =
                value === DEFAULT_VALUE ? undefined : value;
            },
          },
          {
            kind: "cycle",
            id: "mode",
            label: "Permission mode",
            description:
              "Ask prompts for approvals; Accept edits auto-approves file edits; Plan explores without edits; Read-only denies mutating tools.",
            options: PERMISSION_MODES.map((mode) => ({
              value: mode,
              label: formatPermissionMode(mode),
            })),
            currentValue: formatPermissionMode(state.permissionMode),
            onSelect(value, { state }) {
              if (isPermissionMode(value)) state.permissionMode = value;
            },
          },
          {
            kind: "select",
            id: "agent",
            label: "Agent",
            description:
              "Claude agent (session only — switching resets the active session).",
            searchable: true,
            currentValue: state.preferredAgent ?? "None",
            currentOptionValue: state.preferredAgent ?? NO_AGENT,
            getCachedOptions: () =>
              known ? buildAgentOptions(known) : undefined,
            loadOptions: async ({ ensureSession }) =>
              buildAgentOptions(await ensureSession()),
            async onSelect(value, { state, resetSession }) {
              const next = value || undefined;
              if (next !== state.preferredAgent) {
                state.preferredAgent = next;
                await resetSession();
              }
            },
          },
          {
            kind: "cycle",
            id: "shareContext",
            label: "Share Pi conversation",
            description:
              "Prepend recent Pi messages (bounded and redacted) to tasks. The claude tool can override this per call.",
            options: [
              { value: "off", label: "Off" },
              { value: "on", label: "On" },
            ],
            currentValue: state.shareContext ? "On" : "Off",
            onSelect(value, { state }) {
              state.shareContext = value === "on";
            },
          },
        ];
      },
    },
  });
}

export default createClaudeExtension();
