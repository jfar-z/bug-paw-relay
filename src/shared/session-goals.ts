import { z } from "zod";
import { ensure } from "./contracts.js";
import { message } from "./i18n.js";

export const goalCapability = "session-goals-v1";
const clearWords = ["clear", "stop", "off", "reset", "none", "cancel"];

/** 仅处理主动提交的 /goal 参数，按钮与命令共用保留字规则。 */
export function goalCommand(args: string) {
  const objective = args.trim();
  const word = objective.toLowerCase();
  if (!word) return { action: "read" } as const;
  if (clearWords.includes(word)) return { action: "clear" } as const;
  if (word === "pause" || word === "resume") return { action: word } as const;
  return { action: "set", objective } as const;
}

const revision = z.int().nonnegative();
const tokenBudget = z.int().positive();
export const goalAction = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("set"), revision, replace: z.boolean().optional(),
    objective: z.string().trim().min(1).refine(s => [...s].length <= 4000 && goalCommand(s).action === "set"),
    tokenBudget: tokenBudget.optional(),
  }),
  z.strictObject({ action: z.literal("resume"), revision }),
  z.strictObject({ action: z.literal("pause"), revision }),
  z.strictObject({ action: z.literal("budget"), revision, tokenBudget: tokenBudget.nullable() }),
  z.strictObject({ action: z.literal("clear"), revision }),
  z.strictObject({
    action: z.literal("supplement"), revision, executionId: z.uuid(),
    text: z.string().trim().min(1).max(100000).refine(s => !s.startsWith("/")),
  }),
]);
export type GoalAction = z.infer<typeof goalAction>;
export type GoalStart = Extract<GoalAction, { action: "set" | "resume" }>;

export function parseGoal(input: unknown, runtime: string) {
  const result = goalAction.safeParse(input);
  ensure(result.success, "GOAL_INPUT", message("goal.input"));
  const action = result.data;
  ensure(runtime === "codex" || (runtime === "claude" &&
    (action.action === "set" ? action.tokenBudget === undefined :
      action.action === "clear" || action.action === "supplement")),
    "GOAL_UNSUPPORTED", message("goal.unsupported"), 409);
  return action;
}

/** present 表示原生目标仍存在，执行状态独立取自会话账本。 */
export interface SessionGoal {
  objective: string;
  present: boolean;
  status: "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" |
    "complete" | "impossible" | "cleared" | "error" | "unknown";
  reason?: string;
  tokenBudget?: number | null;
  tokensUsed?: number;
  timeUsedSeconds?: number;
  iterations?: number;
}
export interface GoalView {
  sessionId: string;
  revision: number;
  goal: SessionGoal | null;
  executionId?: string;
  executionStatus?: string;
  controls: GoalAction["action"][];
}
