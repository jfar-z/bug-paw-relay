/** Mermaid 12.3.0 发行包注册的文本图型。共享样例另含流程图、时序图和生产类图。 */
export const diagramSamples = [
  `flowchart-elk LR
  A --> B`,
  `agentflow-beta
  A --> B`,
  `C4Context
  Person(user, "Reader")`,
  `C4Container
  Container(app, "App", "Web")`,
  `C4Component
  Component(view, "View", "UI")`,
  `C4Dynamic
  Person(user, "Reader")`,
  `C4Deployment
  Deployment_Node(host, "Host") {
    Container(app, "App", "Web")
  }`,
  `kanban
  Queue
    Task`,
  `erDiagram
  USER ||--o{ NOTE : writes`,
  `gantt
  dateFormat YYYY-MM-DD
  Build :2026-01-01, 1d`,
  `info`,
  `pie
  "A": 1`,
  `requirementDiagram
  requirement check {
    id: 1
    text: Check
    risk: low
    verifymethod: test
  }`,
  `swimlane-beta
  subgraph Team
    A --> B
  end`,
  `timeline
  2026 : Start`,
  `gitGraph
  commit`,
  `stateDiagram-v2
  [*] --> Ready`,
  `journey
  section Review
    Read: 5: User`,
  `quadrantChart
  Item: [0.2, 0.3]`,
  `sankey-beta
A,B,2`,
  `packet-beta
  0-7: "Byte"`,
  `xychart-beta
  x-axis [A, B]
  bar [1, 2]`,
  `block-beta
  A["Start"]`,
  `eventmodeling
  tf 01 evt Start`,
  `treeView-beta
  root/
    file`,
  `radar-beta
  axis a["A"], b["B"], c["C"]
  curve x["X"]{1, 2, 3}`,
  `ishikawa
  Effect
    Cause`,
  `treemap-beta
  "Group"
    "A": 2`,
  `railroad-beta
  word = terminal("a");`,
  `railroad-ebnf-beta
  word = "a";`,
  `railroad-abnf-beta
  word = "a";`,
  `railroad-peg-beta
  word <- "a";`,
  `venn-beta
  set A: 3`,
  `wardley-beta
  component Service [0.5, 0.6]`,
  `cynefin-beta
  title Context`,
  `usecase-beta
  actor User`,
  `mindmap
  root((Start))
    Review`,
  `architecture-beta
  service api(server)[API]`,
];
