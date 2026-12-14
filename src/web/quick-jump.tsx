import { useEffect, useState } from "react";
import { Bot, Columns3, MessagesSquare, type LucideIcon } from "lucide-react";
import { api, ErrorBox, QuickJump } from "./ui/index.js";
import { caughtFeedback, t, useLocale, type UiFeedback } from "./locale.js";

type Destination = {
  id: string;
  name: string;
  icon: LucideIcon;
  detail?: string;
};
type Session = {
  id: string;
  title: string;
  archived?: boolean;
  projectId?: string;
};
type Board = {
  id: string;
  name: string;
  projectId: string;
  pendingCount: number;
};

/** 仅在打开时读取会话索引，不读取对话正文，也不改变页面轮询的版本号。 */
export function WorkspaceJump({
  pages,
  boards,
  close,
}: {
  pages: Destination[];
  boards: Board[];
  close: () => void;
}) {
  useLocale();
  const [projects, setProjects] = useState(new Map<string, string>());
  const [sessions, setSessions] = useState<Session[]>([]);
  const [workbench, setWorkbench] = useState<Session[]>([]);
  const [error, setError] = useState<UiFeedback>("");
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    const report = (reason: unknown) => {
      if (active) setError(caughtFeedback(reason));
    };
    // 一个索引失败时仍可打开其他来源的结果。
    void Promise.all([
      api(
        "/state/query",
        { groups: ["sessions", "projects"], known: {} },
        "POST",
        15000,
      )
        .then(({ changes }) => {
          if (!active) return;
          setProjects(
            new Map(
              changes.projects.value.map((p: { id: string; name: string }) => [
                p.id,
                p.name,
              ]),
            ),
          );
          setSessions(
            changes.sessions.value.filter((row: Session) => !row.archived),
          );
        })
        .catch(report),
      api("/workbench")
        .then((rows) => {
          if (active) setWorkbench(rows);
        })
        .catch(report),
    ]).then(() => {
      if (active) setLoading(false);
    });
    return () => {
      active = false;
    };
  }, []);
  const detail = (label: string, id?: string) =>
    [label, projects.get(id || "")].filter(Boolean).join(" · ");
  const choices = [
    ...pages,
    ...boards.map((b) => ({
      id: "board/" + b.id,
      name: b.name,
      icon: Columns3,
      detail: detail(
        b.pendingCount
          ? t("jump.pendingCount", { count: b.pendingCount })
          : t("web.board"),
        b.projectId,
      ),
    })),
    ...sessions.map((s) => ({
      id: "chat/" + s.id,
      name: s.title,
      icon: MessagesSquare,
      detail: detail(t("web.sessions"), s.projectId),
    })),
    ...workbench.map((s) => ({
      id: "workbench/" + s.id,
      name: s.title,
      icon: Bot,
      detail: t("web.workbench"),
    })),
  ];
  return (
    <QuickJump
      choices={choices}
      loading={loading}
      feedback={<ErrorBox error={error} />}
      onClose={close}
      onSelect={(id) => {
        close();
        // 走统一路由，保留流程草稿离开确认。
        location.hash = id;
      }}
    />
  );
}
