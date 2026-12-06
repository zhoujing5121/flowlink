# CSS 走读报告（任务 5.1）

日期：2026-12-06。对象：`renderer/app.css`（8466 行，静态解析出 1179 条规则），
以及 `renderer/index.html` 的三张样式表（`app.css` → `dist/rrweb-replay.css` →
`dist/renderer-vendor.css`，vendor 最后加载）。

方法：静态分析脚本（位于 `%TEMP%/flowlink-analysis/css-walk/`，不入库）产出
原始候选——规则解析、同选择器重复、同属性覆盖、类名全仓字面量检索
（`renderer/index.html` + `renderer/**/*.js`）、`:root` 变量使用计数、
`!important` 清单、vendor 类规则清单；随后人工复核每类候选：排查动态类名
拼接（`classList.add("status-" + s)`、`"result-" + s` 为真用法；`"step-"/"group-"/
"reference-"/"recording-" + …` 拼接产物是数据 id 不是 CSS 类）、整节零命中抽验
（`reference-files.js` 全文无 DOM 构建；`#captureControlHost` 只被 `replaceChildren()`
清空、从不填充）。

## 清单一：可合并或删除（可证明等价，5.2 执行）

### 1a. 同选择器重复规则

同选择器文本在文件中出现 ≥2 次的共 **155 组**。其中 **75 组**存在"早规则
的全部属性被其后某条同选择器规则完全覆盖"——同选择器同 specificity 下
后者恒胜，删除早声明可证明等价：

- **17 组值完全相同**（纯冗余重复，直接删）；
- **58 组值不同但被覆盖**（删早声明等于保持既有级联结果）。

完整 75 条见附录 A（行号 `早→晚`）。典型分层：`.assistant-steps`（4 次）、
`.field.full`（3 次）、`.query`（4 次）、`#profilePanel .profile-basic-grid`（3 次）、
`.summary-tabs .tab[aria-selected="true"]:after`（3 次）——多为设计迭代层层叠加
的产物。

其余 **80 组**重复选择器的各次出现属性集不完全重叠（例如 hover 态在后面
补一条同选择器），属于"可合并"候选：按 5.2 的约束（只做可证明等价的合并、
不搬动保留声明的位置）并入最后一次出现即可。

规则内重复属性：0 条。

### 1b. 未使用 `:root` 变量

- `--text-placeholder`（app.css:7573）：全仓无 `var(--text-placeholder)` 引用，可删。

## 清单二：疑似无用（零字面量命中，待用户确认删除范围）

初筛 70 个类，剔除 12 个动态拼接类（`status-pass/fail/skip/running/skipped/pending`、
`result-pass/fail/skip`——`ai-pane.js:358`、`node-views.js:97/132/213/249/268`、
`test-panel.js:61/63` 拼接构造，在用），剩 **58 个**。按簇归组（行号为规则位置）：

| 簇 | 类 | 规则行 | 证据 |
| --- | --- | --- | --- |
| 旧原生流程图（4.5 画布化前遗物，约 2631–2865 整段） | `process-map`、`process-map-node`、`process-map-number`、`process-map-row`、`process-map-rows`、`process-map-terminal`、`process-graph-limit`、`native-analysis-process`、`native-process-node`、`input-node`、`last-row`、`right-end` | 2631–2865、3562、5641–5680 | 全仓零命中；Process 已由 X6 画布渲染 |
| 旧步骤内联编辑 | `editable-steps`、`editable-step-card/-head/-number/-tools/-type` | 2432–2523（+3453/3473/3483/3487 的 `#designPanel` 组合） | 全仓零命中 |
| Instruction 操作类型选择器（约 6755–6935 整段） | `step-type-picker`、`type-picker-trigger/-toolbar/-options/-option/-check/-empty/-popup` | 6755–6935 | 全仓零命中（该节注释描述的控件不存在） |
| 侧栏自动化率与步骤卡 Auto 徽标 | `automation-rate`、`step-auto-badge` | 7665–7700 | 全仓零命中（含 `.expanded .automation-rate` 显隐规则） |
| 旧展开/折叠控件 | `step-disclosure`、`step-expand`、`collapse-label`、`expand-label` | 4570–4629、4711、4752、4789 | 全仓零命中 |
| 旧录制引导（4.2 已删 guide 功能） | `recording-guide` | 1786–1800、1860–1864、2394–2398 | 全仓零命中 |
| 旧分析页元素 | `analysis-operation`、`analysis-references`、`analysis-reference-files` | 2295–2343、2541、2802 | 全仓零命中 |
| 录制捕获控件 | `capture-control`、`capture-status`、`solid` | 1749–1880、2202–2203、3451–3522 | `#captureControlHost` 从不被填充（`browser-toolbar.js:223` 只清空）；DOM 无该类 |
| Reference 旧文件呈现 | `reference-file`、`reference-file-heading`、`reference-file-preview`、`file-type-badge`、`markdown-file`、`records-reference-image`、`reference-name-input`、`reference-dialog-btn` | 2548–2604、2807–2822、3102、3172 | `reference-files.js` 无 DOM 构建；文件列表 DOM 用其他类；3172 还是 `!important` 规则（见 3b） |
| 表单旧控件 | `service-button`、`service-arrow`、`field-clear` | 934–982、1353–1396 | Service Level 选择器现用 `servicePickerPopup`（`service-levels.js`），无这些类 |
| 散件 | `ai-continue-test`、`ai-repair-flow`、`recording-frame`、`recording-summary-status`、`merged-process-image`、`metric-table`、`group-insert-menu`、`drawer-close`、`text-actions`、`updated-records`、`version-name` | 2026–2057、1807/3278、1911–2261/4941、2207/2419、5447、4040/4101、841、370、5629–5636、6596/6957 | 全仓零命中（对应功能已改 id 驱动或已删除） |

删除这些类的规则预计可削减约 400–500 行（整节死亡簇占大头）；确切数字在
5.2 执行时按确认范围统计。

## 清单三：跨域覆盖约束（5.3 拆分与 `<link>` 排序必须保持）

### 3a. 状态类跨域驱动（这些规则与被驱动域不能被拆到"被驱动域先加载"的顺序里）

| 驱动状态 | 波及 | app.css 行 |
| --- | --- | --- |
| `.drawer.ai-open`（workspace 根状态，AI 开合） | 重排 `.recording-layout`（grid/rows/gap）、`.design-body` overflow、`.workspace-splitter` display、`.recording-browser` min-height、`--assistant-width` 变量 | 5690–5826、5944、6156、6204–6219 |
| `.recording-layout.is-test`（录制容器状态，Test 模式） | `.recording-list`、`.workspace-splitter`、`.capture-surface`、`#captureControlHost`、`.ai-dock` 显隐与布局 | 2108–2203 |
| `.recording-layout.is-recording` | `.capture-surface`、`.recording-browser`；`.drawer.ai-open` + `.is-recording` 三域叠加用 `!important` 钉住 rows | 3256–3412 |
| `.summary-result-content.process-active` / `.reference-active` | workspace 内容态 → Process/Reference 内容缩放 | 2988、3544、4967、7112 |
| `.test-tab-shell.has-visible-ai-dock` | Test 壳 → AI 浮动开关显隐 | 2162 |
| `#designPanel .browser-tool/.browser-new-page/.browser-page-close/.capture-status/...` | Design 面板锚定录制工具栏整套样式 | 3453–3522 |
| `.expanded`（侧栏状态）→ `.nav-*` | 同属 workspace 域，拆分时同文件即可 | 227–1261 |

### 3b. `!important` 清单（22 处声明 / 12 条规则）

74（`[hidden]`）、598、2108×2、2197、3172×3、3403×2、4909、4913、5254×2、
5767×2、7014×6。三点值得注意：

- **结构性根因**：`.recording-layout` 基础规则无条件 `display: grid`，迫使
  4909/4913 用 `!important` 反杀 `[hidden]`。合并阶段可把基础规则改为
  `:not([hidden])` 消除这对 hack（等价性需快照验证后执行）。
- **全局 hammer**：7014 `body .btn` 六连 `!important` 钉 48px 按钮尺寸（"shared
  design contracts" 节），覆盖全部按钮域——5.3 拆分后必须保持其最后加载。
- **死规则**：3172 `.btn.reference-dialog-btn` 三连 `!important`，引用的类在
  清单二（待确认删除）。

### 3c. vendor 顺序约束

- app.css 仅两条规则触及 vendor 生成的 DOM：`.rrweb-tab-view .replayer-wrapper`（8040）、
  `.rrweb-tab-view .replayer-wrapper > iframe`（8044）。当前靠 specificity（0,2,0）压过
  `dist/renderer-vendor.css` 的 `.replayer-wrapper`（0,1,0），与加载顺序无关，但拆分后
  必须保持 specificity 不降。
- `dist/renderer-vendor.css`（rrweb 基础样式）必须保持最后加载；
  `session-player.js` 有 `stylesMissed` 内联兜底 + 量测超时显式报错，样式链不可断。
- `rrweb-player-*`、`rrweb-tab-*`、`rrweb-seek/time/tabs/tab-btn/error/diagnostic/notice`
  虽以 rrweb 开头，实为**渲染层自建播放器 DOM**（`session-player.js` 构造，前缀撞名
  vendor），归属 panels/record 域——拆分时不要误归 vendor 覆盖文件。

### 3d. 同选择器跨节分层（155 组重复多数跨节）

同一选择器的多次出现分属不同设计节时，最后一次出现所在节决定生效值。
5.2 合并后此约束自然消解；若保留不合并，5.3 拆分时"最后一次出现"所在的域
文件必须后于"较早出现"的域文件加载。3a 的 `#designPanel .capture-status`
（3522）等也受此约束。

## 验证方式（供 5.2/5.3 使用）

- `scripts/css-style-snapshot.mjs` 11 个状态的计算样式快照对等（第 0 阶段基线）。
- 每批修改后真机抽查：列表页、Design 各页签、对话框。

## 数字汇总

| 指标 | 值 |
| --- | --- |
| 规则总数 / 行数 | 1179 / 8466 |
| 重复选择器组 | 155（其中 75 组早声明被完全覆盖：17 同值 + 58 异值） |
| 疑似无用类 | 58（另有 12 个动态类经排查剔除） |
| 未使用 `:root` 变量 | 1（`--text-placeholder`） |
| `!important` | 22 处声明 / 12 条规则 |
| vendor 生成 DOM 的覆盖规则 | 2 条（specificity 保证，顺序无关） |

## 附录 A：完全被覆盖的早声明（75 条）

`SAME` = 后声明值完全相同（纯冗余）；`OVR` = 被后声明覆盖（后值生效）。

```
SAME 1008→1444  .query  [flex-wrap]
OVR  1008→1419  .query  [gap]
OVR  165→1225   .nav-toggle:hover  [background]
OVR  217→6662   .nav-bottom  [height,flex]
OVR  235→1252   .expanded .nav-item  [padding,gap]
OVR  402→1202   .btn:active:not(:disabled)  [background,border-color]
OVR  424→1207   .btn:disabled  [background,border-color,color]
OVR  660→7152   .page-word  [margin]
SAME 872→1291   .form-section + .form-section  [margin-top]
SAME 876→1295   .form-section h3  [font-size,line-height,font-weight,margin]
OVR  895→1024   .field.full  [grid-column]
SAME 895→1311   .field.full  [grid-column]
OVR  895→1438   .field.full  [grid-column]
OVR  1024→1311  .field.full  [grid-column]
SAME 1024→1438  .field.full  [grid-column]
OVR  1311→1438  .field.full  [grid-column]
OVR  899→1315   .field-label  [font-size,line-height,font-weight,margin-bottom,color]
OVR  1012→1424  .query-fields  [flex-basis]
OVR  1424→1449  .query-fields  [flex-basis]
SAME 1012→1449  .query-fields  [flex-basis]
OVR  1020→1304  .form-grid  [grid-template-columns]
SAME 1020→1434  .form-grid  [grid-template-columns]
SAME 1083→1213  .drawer-footer .btn  [width,min-width]
OVR  1116→1419  .query  [gap]
OVR  1467→1843  .design-body  [overflow]
OVR  1884→2282  .recording-actions  [padding]
SAME 1864→2394  .recording-guide h3  [margin-bottom]
OVR  2350→2610  .recording-layout  [grid-template-columns,gap]
OVR  2389→3424  .recording-items:empty  [border,background]
OVR  1956→3537  .summary-tabs .tab[aria-selected="true"]:after  [bottom,left,right,height]
SAME 2414→3537  .summary-tabs .tab[aria-selected="true"]:after  [bottom,height]
OVR  2663→2852  .process-map-terminal.right-end  [margin-left]
OVR  3018→8173  .reference-table .reference-name-column  [width]
OVR  3022→3235  .reference-table .reference-value-column  [width]
OVR  3022→8197  .reference-table .reference-value-column  [width]
OVR  3235→8197  .reference-table .reference-value-column  [width]
OVR  3026→3231  .reference-table .reference-actions-column  [width]
OVR  3026→8201  .reference-table .reference-actions-column  [width]
SAME 3231→8201  .reference-table .reference-actions-column  [width]
OVR  3075→3245  .reference-table td.reference-action-cell  [padding]
OVR  4958→7101  #designPanel .summary-tabs .tab[aria-selected="true"]:after  [left,right]
SAME 4967→7112  #designPanel .summary-result-content.process-active  [padding]
SAME 5457→8169  .reference-table .reference-check-column  [width]
OVR  5686→5707  .drawer.ai-open  [--assistant-width]
OVR  5543→5852  .assistant-steps  [flex,min-height,overflow-y,padding]
OVR  5718→5852  .assistant-steps  [padding]
OVR  5718→6001  .assistant-steps  [padding]
OVR  5846→5852  .assistant-steps  [min-height]
SAME 6239→6257  .assistant-steps  [padding-top]
OVR  5726→5867  .assistant-step  [gap,padding,font-size,line-height]
OVR  5726→6109  .assistant-step  [gap,padding,font-size,line-height]
SAME 5910→6245  .assistant-step  [padding-top,padding-bottom,font-size,line-height,min-height]
OVR  5722→5750  .assistant-composer  [padding]
SAME 5722→5832  .assistant-composer  [padding]
OVR  5722→6130  .assistant-composer  [padding]
OVR  5832→6130  .assistant-composer  [padding]
OVR  5690→6204  .drawer.ai-open .recording-layout  [grid-template-columns,grid-template-rows,height,min-height]
OVR  5826→6204  .drawer.ai-open .recording-layout  [gap]
OVR  5697→5944  .drawer.ai-open .design-body  [overflow]
OVR  5701→6219  .drawer.ai-open .recording-browser  [min-height]
OVR  5836→6156  .assistant-input-box  [padding]
OVR  5789→6174  .assistant-composer textarea::placeholder  [color,opacity]
OVR  5822→6215  .drawer.ai-open .workspace-splitter  [display]
OVR  6339→6390  .assistant-group-options > button:hover  [color]
OVR  6343→6399  .assistant-group-options > button:focus-visible  [outline,outline-offset]
OVR  6550→7080  .flow-enabled.deactive .flow-status-dot  [background]
OVR  6570→7052  #profilePanel .profile-basic-grid  [gap]
OVR  6570→7276  #profilePanel .profile-basic-grid  [gap]
OVR  7052→7276  #profilePanel .profile-basic-grid  [gap]
OVR  6574→6644  #profilePanel .profile-service-field  [max-width]
OVR  6574→6727  #profilePanel .profile-service-field  [max-width]
SAME 6644→6727  #profilePanel .profile-service-field  [max-width]
OVR  6746→7070  .required-marker  [color]
OVR  7225→7635  #query .query-expand:disabled  [color,background,border-color]
OVR  7428→7552  #query #categoryField  [grid-column]
```
