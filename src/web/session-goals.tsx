import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Target } from "lucide-react";
import {
  goalAction, goalCommand, type GoalAction, type GoalView, type SessionGoal,
} from "../shared/session-goals.js";
import { api, canPoll, pollDelay } from "./api.js";
import { caughtFeedback, currentLocale, feedback, localeDate, t, type UiFeedback } from "./locale.js";
import { Button, ErrorBox, Field, Input, Modal, Row, Textarea } from "./ui/index.js";

/** 原生评估与执行状态分别展示。缺少的计量值不以零补齐。 */
function GoalDetails({ goal }: { goal: SessionGoal }) {
  const stats = [
    ["iterations", goal.iterations],
    ["tokens", goal.tokensUsed],
    ["budget", goal.tokenBudget],
    ["seconds", goal.timeUsedSeconds],
  ] as const;
  return <>
    <p className="goal-text">{goal.objective}</p>
    {goal.reason && <p className="goal-text"><strong>{t("web.goal.reason")}</strong>{" · "}{goal.reason}</p>}
    <div className="goal-stats">
      {stats.map(([key, value]) => value != null && (
        <span key={key}>{t("web.goal." + key)} <b>{value.toLocaleString(currentLocale())}</b></span>
      ))}
    </div>
  </>;
}

export function GoalHistory({ results, starts }: {
  results?: { executionId: string; goal: SessionGoal }[];
  starts?: { id: string; createdAt: string }[];
}) {
  if (!results?.length) return null;
  const times = new Map(starts?.map(run => [run.id, run.createdAt]));
  return <details className="goal-history">
    <summary>{t("web.goal.history")} · {results.length.toLocaleString(currentLocale())}</summary>
    {results.map(({ executionId, goal }) => {
      const time = times.get(executionId);
      return <article key={executionId}>
        <strong>{t("web.goal." + goal.status)}</strong>
        {time && <small> · {localeDate(time)}</small>}
        <GoalDetails goal={goal} />
      </article>;
    })}
  </details>;
}

type Editor = {
  action: "set" | "budget" | "clear";
  view: GoalView;
  objective: string;
  budget: string;
  fromCommand: boolean;
};

type Options = {
  id?: string;
  runtime: string;
  online: boolean;
  capable: boolean;
  active: boolean;
  status: string;
  executionId?: string;
  disabled: boolean;
  clearDraft: () => void;
  reconcile: () => void;
};

/** 页面只回读原生结果。所有写请求都来自本次点击或主动提交的命令。 */
export function useSessionGoals({
  id, runtime, online, capable, active, status, executionId, disabled, clearDraft, reconcile,
}: Options) {
  const [view, setView] = useState<GoalView>();
  const [editor, setEditor] = useState<Editor>();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UiFeedback>("");
  const [readError, setReadError] = useState<UiFeedback>("");
  const [notice, setNotice] = useState("");
  const locked = useRef(false);
  const generation = useRef(0);
  const sequence = useRef(0);
  const refresh = useRef(() => {});
  const path = "/sessions/" + id + "/goal";
  const goal = view?.goal;
  // 清除回执只提示当前仍在执行的轮次，后续普通聊天不再挂出旧目标。
  const clearingTurn = active && notice === "web.goal.cleared" && view?.executionId === executionId;
  const codex = runtime === "codex";
  const unavailable = !id ? "goal.scope" : !online ? "web.goal.offline" : !capable ? "goal.upgrade" : "";

  useLayoutEffect(() => {
    setView(undefined);
    setEditor(undefined);
    setError("");
    setReadError("");
    setNotice("");
    setExpanded(false);
    setBusy(false);
    locked.current = false;
    return () => { generation.current++; sequence.current++; };
  }, [id]);

  async function read() {
    const request = ++sequence.current;
    const next: GoalView = await api(path, undefined, undefined, 30000);
    if (request !== sequence.current) return;
    if (next.sessionId !== id) throw feedback("goal.stale");
    setView(next);
    setReadError("");
    return next;
  }

  // SSE 统计可频繁更新。合并相邻通知，读期间再有变更只补一次，旧请求不能覆盖新会话。
  useLayoutEffect(() => {
    if (unavailable) return;
    let pending = false;
    let reading = false;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      if (disposed || pending || document.hidden) return;
      pending = true;
      if (reading) return;
      timer = setTimeout(async () => {
        pending = false;
        if (!canPoll() || locked.current) return schedule();
        reading = true;
        const before = sequence.current;
        try {
          await read();
        } catch (failure) {
          if (!disposed && sequence.current === before + 1) setReadError(caughtFeedback(failure));
        } finally {
          reading = false;
          if (pending) {
            pending = false;
            schedule();
          }
        }
      }, Math.max(180, pollDelay()));
    }
    refresh.current = schedule;
    return () => {
      disposed = true;
      clearTimeout(timer);
      refresh.current = () => {};
    };
  }, [id, unavailable]);

  function edit(action: Editor["action"], snapshot: GoalView, objective?: string, fromCommand = false) {
    setError("");
    setNotice("");
    setEditor({
      action, view: snapshot, fromCommand,
      objective: objective ?? (snapshot.goal?.present ? snapshot.goal.objective : ""),
      budget: String(snapshot.goal?.tokenBudget ?? ""),
    });
  }

  // 等待审批、恢复执行和停止都可能只改变控制项，不改变原生目标版本。
  useEffect(() => {
    if (view?.goal && !unavailable) refresh.current();
  }, [status, executionId, unavailable]);

  /** 绑定用户看到的版本与执行，回执丢失只对账，不换编号重投。 */
  async function submit(action: GoalAction, consume: boolean) {
    if (unavailable) return setError(feedback(unavailable));
    if (locked.current || disabled) return;
    const epoch = generation.current;
    locked.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    sequence.current++;
    try {
      const result = await api(path, { ...action, operationId: crypto.randomUUID() }, "POST", 65000);
      if (epoch !== generation.current) return;
      if (result.sessionId !== id || result.status === "unknown" ||
          (result.action !== "goal" && !result.executionId)) return setError(feedback("goal.unknown"));
      if (result.status === "failed") return setError(feedback("web.commands.failed"));
      if (result.action === "goal") {
        sequence.current++;
        setView(result);
        setReadError("");
      }
      if (consume) clearDraft();
      setEditor(undefined);
      if (action.action !== "supplement") setExpanded(true);
      if (action.action === "supplement") setNotice("web.goal.delivered");
      if (action.action === "clear") setNotice("web.goal.cleared");
    } catch (failure) {
      if (epoch === generation.current) {
        const rejected = failure instanceof Error && "code" in failure && failure.code;
        setError(rejected ? caughtFeedback(failure) : feedback("goal.unknown"));
      }
    } finally {
      if (epoch === generation.current) {
        locked.current = false;
        setBusy(false);
        refresh.current();
        reconcile();
      }
    }
  }

  async function command(args: string, fromCommand = true) {
    if (unavailable) return setError(feedback(unavailable));
    if (locked.current || disabled) return;
    setError("");
    setNotice("");
    const intent = goalCommand(args);
    if (readError && intent.action !== "read") return setError(feedback("goal.stale"));
    if (!codex && (intent.action === "pause" || intent.action === "resume"))
      return setError(feedback("goal.unsupported"));
    if (intent.action === "set" && [...intent.objective].length > 4000)
      return setError(feedback("web.goal.invalidObjective"));
    let snapshot = view;
    // 停止或启动的会话事件可能先于目标回读到达。替换前先展示最新条件。
    if (!snapshot || intent.action === "read" ||
        (intent.action === "set" && !!snapshot.executionId !== active)) {
      const epoch = generation.current;
      locked.current = true;
      setBusy(true);
      try {
        snapshot = await read();
      } catch (failure) {
        if (epoch === generation.current) setReadError(caughtFeedback(failure));
        return;
      } finally {
        if (epoch === generation.current) {
          locked.current = false;
          setBusy(false);
        }
      }
    }
    if (!snapshot) return;
    if (intent.action === "read" && (!snapshot.goal || snapshot.goal.status === "cleared") && !snapshot.controls.includes("set"))
      return setError(feedback("goal.missing"));
    if (intent.action === "read") {
      if (fromCommand) clearDraft();
      if (snapshot.goal && snapshot.goal.status !== "cleared") setExpanded(true);
      else edit("set", snapshot);
      return;
    }
    if (intent.action !== "set" && !snapshot.goal?.present)
      return setError(feedback("goal.missing"));
    if (!snapshot.controls.includes(intent.action) || (active && intent.action === "set"))
      return setError(feedback(active ? "goal.busy" : "web.goal.unavailable"));
    if (intent.action === "set" && snapshot.goal?.present)
      return edit("set", snapshot, intent.objective, fromCommand);
    if (intent.action === "clear" && !codex && snapshot.executionId)
      return edit("clear", snapshot, undefined, fromCommand);
    await submit({ ...intent, revision: snapshot.revision }, fromCommand);
  }

  function save(form: Editor) {
    const revision = form.view.revision;
    if (view?.revision !== revision) return setError(feedback("goal.stale"));
    const raw = form.budget.trim();
    if (raw && (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) <= 0))
      return setError(feedback("web.goal.invalidBudget"));
    const result = goalAction.safeParse(form.action === "set" ? {
      action: "set", revision, objective: form.objective, replace: !!form.view.goal?.present,
      ...(codex && raw ? { tokenBudget: Number(raw) } : {}),
    } : form.action === "budget" ? { action: "budget", revision, tokenBudget: raw ? Number(raw) : null }
      : { action: "clear", revision });
    if (!result.success) return setError(feedback("web.goal.invalidObjective"));
    void submit(result.data, form.fromCommand);
  }

  function supplement(text: string) {
    if (!view?.executionId || view.executionId !== executionId || status !== "running" ||
        !view.controls.includes("supplement") || readError) return setError(feedback("goal.busy"));
    void submit({ action: "supplement", revision: view.revision, executionId, text }, true);
  }

  const replacing = editor?.action === "set" && editor.view.goal?.present;
  const waiting = status === "waiting";
  const running = status === "running" && (goal?.status === "paused" || clearingTurn);
  const roundHint = waiting ? "web.goal.waiting" : running ? "web.goal.round" : "";
  const message = busy ? "web.goal.checking" :
    notice === "web.goal.cleared" && running ? "web.goal.clearedRunning" : notice;
  const controls = view?.controls ?? [];
  const blocked = disabled || busy || !!unavailable || !!readError;
  const retained = !!goal?.present && goal.status !== "complete";
  return {
    busy, refresh, command, supplement, retained,
    resetFeedback: () => { setError(""); setNotice(""); },
    entry: id && <Button shape="icon" variant="ghost" aria-label={t("web.goal.title")}
      title={t("web.goal.title")} disabled={disabled} aria-disabled={busy} aria-busy={busy}
      onClick={() => void command("", false)}><Target aria-hidden="true" /></Button>,
    bar: id && goal && (goal.status !== "cleared" || clearingTurn) && (
      <details className="session-goal" open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
        <summary>
          <strong>{t("web.goal." + goal.status)}</strong>
          {roundHint && <span>{t(roundHint)}</span>}
          <span className="goal-preview">{goal.objective}</span>
        </summary>
        <div className="goal-body">
          <GoalDetails goal={goal} />
          {goal.status === "budgetLimited" && !controls.includes("resume") && <p>{t("web.goal.limit")}</p>}
          {["blocked", "error", "unknown"].includes(goal.status) && <p>{t("web.goal.resolve")}</p>}
          <Row>
            {controls.includes("set") && <Button disabled={blocked || active} onClick={() => edit("set", view!)}>
              {t("web.goal.edit")}
            </Button>}
            {codex && controls.includes("budget") && <Button disabled={blocked} onClick={() => edit("budget", view!)}>
              {t("web.goal.adjust")}
            </Button>}
            {(["pause", "resume", "clear"] as const).map(action => controls.includes(action) && (
              <Button key={action} disabled={blocked} onClick={() => void command(action, false)}>
                {t("web.goal." + action)}
              </Button>
            ))}
          </Row>
        </div>
      </details>
    ),
    feedback: <>
      {!editor && <ErrorBox error={error} />}
      {!editor && readError && <Row><ErrorBox error={readError} />
        <Button disabled={busy || !!unavailable} onClick={() => void command("", false)}>{t("web.goal.check")}</Button>
      </Row>}
      {!!goal && unavailable && <small className="goal-note" role="status">{t(unavailable)}</small>}
      {!editor && message && <small className="goal-note" role="status">{t(message)}</small>}
      {retained && !unavailable && !busy && (!active || (!error && !waiting && !running)) && <small className="goal-note">
        {t(!active ? "web.goal.continue" :
          controls.includes("supplement") ? "web.goal.supplement" : "goal.busy")}
      </small>}
    </>,
    dialog: editor && <Modal title={t(editor.action === "budget" ? "web.goal.adjust" :
      editor.action === "clear" ? "web.goal.clear" : "web.goal.title")}
      busy={busy} onClose={() => { setEditor(undefined); setError(""); }}>
      {editor.action === "clear" ? <p>{t("web.goal.interrupt")}</p> : <>
        {editor.action === "set" && <>
          {replacing ? <>
            <strong>{t("web.goal.previous")}</strong>
            <p className="goal-text goal-previous" tabIndex={0}>{editor.view.goal?.objective}</p>
            <p>{t("goal.replace")}</p>
          </> : <p>{t("web.goal.empty")}</p>}
          <Field label={t("web.goal.objective")}>
            <Textarea data-initial-focus rows={5} disabled={busy} value={editor.objective}
              onChange={e => setEditor({ ...editor, objective: e.target.value })} />
          </Field>
          <small>{t("web.goal.hint")}</small>
        </>}
        {codex && <Field label={t("web.goal.budget")}>
          <Input data-initial-focus={editor.action === "budget" || undefined} inputMode="numeric"
            disabled={busy} placeholder={t("web.goal.default")} value={editor.budget}
            onChange={e => setEditor({ ...editor, budget: e.target.value })} />
        </Field>}
      </>}
      <ErrorBox error={error || (unavailable ? feedback(unavailable) : readError)} />
      <footer>
        <Button disabled={busy} onClick={() => { setEditor(undefined); setError(""); }}>{t("web.cancel")}</Button>
        <Button variant={editor.action === "clear" ? "danger" : "primary"} disabled={blocked}
          onClick={() => save(editor)}>
          {t(editor.action === "clear" ? "web.goal.clear" : editor.action === "budget" ? "web.save" :
            replacing ? "web.goal.replace" : "web.goal.start")}
        </Button>
      </footer>
    </Modal>,
  };
}
