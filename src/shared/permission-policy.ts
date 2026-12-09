import { z } from "zod";
import { AppError } from "./contracts.js";
import { message as i18nMessage } from "./i18n.js";

/** 自动审批能力标识，连接器在握手时上报。 */
export const autoApprovalCapability = "auto-approval-v1";

/** 环境上报 Claude 以 root 运行时，原生完全权限不可用。 */
export function claudeRunsAsRoot(env: { tools?: any } | null | undefined) {
  return env?.tools?.claude?.runsAsRoot === true;
}

/** 目标已知受限时拒绝完全权限；未知身份不推断为 root，由连接器启动前复核。 */
export function ensurePermissionAllowed(
  permission: string | undefined,
  runtimes: string[] | null | undefined,
  env: any,
) {
  if (permission !== "full" || !claudeRunsAsRoot(env)) return;
  // 智能体可同时支持 Codex 时，完全权限仍可用于 Codex，运行时到达启动点再校验。
  if (!runtimes || runtimes.some((r) => r !== "claude")) return;
  throw new AppError(
    "PERMISSION_UNAVAILABLE",
    i18nMessage("errors.PERMISSION_UNAVAILABLE.claude.root.full"),
    409,
  );
}

const pathSpec = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("path"), path: z.string() }),
  z.strictObject({ type: z.literal("glob_pattern"), pattern: z.string() }),
  z.strictObject({ type: z.literal("special"), value: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.enum(["root", "minimal", "tmpdir", "slash_tmp"]) }),
    z.strictObject({ kind: z.literal("project_roots"), subpath: z.string().nullish() }),
    z.strictObject({ kind: z.literal("unknown"), path: z.string(), subpath: z.string().nullish() }),
  ]) }),
]);
const permissions = z.strictObject({
  network: z.strictObject({ enabled: z.boolean().nullish() }).nullish(),
  fileSystem: z.strictObject({
    read: z.array(z.string()).nullish(),
    write: z.array(z.string()).nullish(),
    entries: z.array(z.strictObject({ path: pathSpec, access: z.enum(["read", "write", "deny"]) })).nullish(),
    globScanMaxDepth: z.number().int().positive().nullish(),
  }).nullish(),
});

// 本地工具目录由连接器提供。协议新增未知字段时保留待处理，展示元数据不参与决定。
const persistOption = z.enum(["session", "always"]);
const localMcpPermission = z.strictObject({
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  serverName: z.string().min(1),
  environmentId: z.null().optional(),
  mode: z.literal("form"),
  message: z.string(),
  _meta: z.strictObject({
    codex_approval_kind: z.literal("mcp_tool_call"),
    tool_name: z.string().trim().min(1),
    tool_description: z.string().optional(),
    tool_title: z.string().optional(),
    tool_params: z.record(z.string(), z.unknown()).optional(),
    tool_params_display: z.array(z.unknown()).optional(),
    tool_annotations: z.record(z.string(), z.unknown()).optional(),
    persist: z.union([persistOption, z.array(persistOption)]).optional(),
    codex_requires_user_input: z.literal(false).optional(),
    codex_sensitive_action: z.literal(false).optional(),
    codex_strict_auto_review: z.literal(false).optional(),
  }),
  requestedSchema: z.strictObject({
    type: z.literal("object"),
    properties: z.strictObject({}),
    required: z.tuple([]).nullish(),
    $schema: z.string().nullish(),
  }),
});

function permission(answer: Record<string, unknown>, decline: Record<string, unknown>) {
  return { kind: "permission" as const, answer, decline };
}

/** 仅由连接器依据当前运行时回调产生，不能从工具 input 或 MCP _meta 接收。 */
export type NativeApprovalContext = "codex-local-mcp" | "claude-permission" | "manual-permission" | "human-review";

/** SDK 版本间可选字段不同。只扩展有明确语义的当前调用，已有工具仍兼容旧回调。 */
export function claudeApprovalContext(context: {
  toolUseID?: string; requiresUserInteraction?: boolean; decisionReasonType?: string;
  matchedAskRule?: unknown; defaultToNo?: boolean; serverPolicyAskOnly?: boolean;
}): NativeApprovalContext | undefined {
  const reason = context.decisionReasonType;
  if (context.requiresUserInteraction || !context.toolUseID) return "human-review";
  if (context.matchedAskRule || context.defaultToNo || context.serverPolicyAskOnly || (reason && reason !== "mode"))
    return "manual-permission";
  if (context.requiresUserInteraction === false && reason === "mode")
    return "claude-permission";
}

/** 批准与拒绝都限定在原请求范围内，永远不生成持久授权。 */
export function classifyApproval(method: string, params: any, runtime?: string, context?: NativeApprovalContext) {
  if (context === "human-review") return null;
  if (runtime === "claude" && context === "claude-permission" &&
      !["AskUserQuestion", "ExitPlanMode", "EnterPlanMode", "mcp__relay__ask_user"].includes(method))
    return permission({ approve: true }, { approve: false });
  if (["Bash", "Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep", "WebFetch", "WebSearch"].includes(method))
    return runtime === "codex" ? null : permission({ approve: true }, { approve: false });
  if (runtime === "claude") return null;
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    const offered = params?.availableDecisions;
    if (offered == null) return permission({ decision: "accept" }, { decision: "decline" });
    if (!Array.isArray(offered) || !offered.includes("accept")) return null;
    const decline = offered.includes("decline") ? "decline" : offered.includes("cancel") ? "cancel" : null;
    return decline ? permission({ decision: "accept" }, { decision: decline }) : null;
  }
  if (method === "execCommandApproval" || method === "applyPatchApproval")
    return permission({ decision: "approved" }, { decision: { denied: { rejection: "User declined" } } });
  if (method === "item/permissions/requestApproval" && permissions.safeParse(params?.permissions).success)
    return permission({ permissions: params.permissions, scope: "turn" }, { permissions: {}, scope: "turn" });
  if (method === "mcpServer/elicitation/request" && runtime === "codex" &&
      context === "codex-local-mcp" && localMcpPermission.safeParse(params).success)
    return permission({ action: "accept" }, { action: "decline" });
  return null;
}
