# GenOffice 四格式 Web 对齐验收

初始对齐候选为 DyOffice `c87e947a`，后续版本的结果见各项复验记录。GenOffice 功能对照使用仓库已有的复用基线 `19a389b39be75f611ec21dcda4a7b91a658239d2` 和当前保留的编辑器实现。验收范围是个人工作区中的 DOCX、XLSX、PPTX、PDF，覆盖原生编辑、文件保存与重开、助手工具和 Web 权限。保存成品在 Web 编辑器或原生执行器中重开，按格式核对文件内容、可编辑对象和原修订。宿主专属行为需明确映射到 Web 等价操作或记录能力差异。依据见[复用约定](../reuse.md)和[验收矩阵](../acceptance-matrix.md)。

| 条目 | Web 验收 | 成品核验与差异 |
| --- | --- | --- |
| F01 DOCX | 原生段落、表格、样式、批注，撤销、租约与回执恢复 | 下载后核对实际 OOXML、历史原件和 Web 重开；逐项记录复杂布局与字体的结果 |
| F02 XLSX | 使用 Univer 和原 XLSX 写入链验证公式、格式、定义名称、图表、透视表与批量撤销 | 核对公式、缓存、原始数值和未编辑部件。纯 Node 支持查看、换源和断开外链；默认 Node/WASI、Rust 及混合部署另支持刷新。加密工作簿已验证导入、保存、密码轮换及重开 |
| F03 PPTX | 原生文本、形状、图片、图表、页序、撤销与保存 | 复开后继续编辑原生对象并核对母版关系。Web 已接母版和版式编辑、PNG/JPEG、MP4 和 PDF 导出。直接下载及保存到工作区的 PDF 支持矢量形状和可搜索文字，文件菜单另有浏览器打印入口 |
| F04 PDF | 原文编辑、批注、页面、表单、扫描页和受保护文档 | 独立提取与渲染核对内容、像素和历史原件。实际签名验证与特殊样本单独记结果 |
| 四格式助手 | 工具按可执行能力注册；真实工具写回、保存、重开，核对委派后的恢复 | 分别记录测试替身、真实模型、本机或外接 Harness、正式隔离环境的结果 |

## 四格式核心保存与重开复验

### Word 编辑后保留字符间距

Chromium 打开基于仓库 DOCX 样本生成的文档，在带有 `w:spacing w:val="32"` 的文字中间插入 `cost `，保存并重新打开。原生解析保存后的修订时，整段 `Budget cost estimate` 中的每个文字片段均保留该字符间距。前后两个段落保留原 XML，样式、设置、正文关系和自定义 XML 部件逐字节一致。历史修订也与导入文件逐字节一致。本次浏览器验证复用了已有的 Word Vite 构建。[Word 保存重开回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

### 四格式工作区的快捷键、保存与标签恢复

Chromium 同时打开 Word、Excel、PowerPoint 和 PDF，依次从活动标签执行打印和另存为，并逐一检查其他编辑器没有打开对应对话框。保存与恢复使用另一组四份文档，逐次下载保存修订，核对 Word 新增段落、Excel 的 A2 数值 21.25、PowerPoint 的 4∶3 页面尺寸和 PDF 的 90 度旋转，同时核对其余文件的修订号。恢复流程覆盖关闭标签时取消放弃修改、刷新后重开、重命名标签时保留 Word 草稿。[四格式工作区浏览器回归](../../../apps/web/test/local-browser/workspace-print.test.mjs)

### 系统主题变化时的四格式工作区

Chromium 同时打开 DOCX、XLSX、PPTX 和 PDF，另开独立 PDF 页面。在工作区将界面设为“跟随系统”、文档设为跟随界面后，独立 PDF 页收到系统主题设置。将浏览器配色从浅色切至深色再切回，Word 纸张和 Excel 网格随之切换。四份文档的修订号和下载字节均与打开时一致。[四格式主题回归](../../../apps/web/test/local-browser/workspace-print.test.mjs)

### 保存后继续编辑与历史回执

使用 Node.js 22.23.5、PostgreSQL 16.16 与 MinIO（服务版本 2025-07-23），针对候选 `56bbdb15` 的保存实现复验。PowerPoint 原生会话接续第一次保存的修订，再编辑同一文本框并第二次保存。重放第一次提交得到原回执，当前版本仍指向第二次保存。两个成品分别在新的原生会话中读出各自的文本，导入原件逐字节一致，数据库有两份保存回执和两个事件，预留空间归零。Excel 保存公式和样式、PDF 保存页面旋转后，也逐字节核对了各自的历史原件。三项定向集成测试均通过。[PowerPoint](../../../apps/web/test/local-integration/pptx-save-s3.test.mjs) · [Excel](../../../apps/web/test/local-integration/xlsx-save-t06.test.mjs) · [PDF](../../../apps/web/test/local-integration/pdf-save-s3.test.mjs)

### PDF 保存回执返回前修改旋转、页序与表单（F09）

Chromium 在页面角度为 270° 时向右旋转并保存。服务器已生成 0° 的修订，浏览器暂缓接收回执，此时再向左旋转。旧版收到回执后显示已保存。修复后，反向旋转仍标为未保存，再次保存后下载的 PDF 为 270°。重新读取第一次保存的修订仍为 0°，导入原件的字节也保持一致。[PDF 保存回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

在同一用例中，将两页 PDF 倒序保存，服务器提交后、回执返回前按撤销。旧版会丢失撤销操作。修复后，回执返回时仍显示有未保存修改。第一次保存的两页宽度依次为 360、240 点，再次保存后为 240、360 点。

表单回归将文本框从 `Pending` 改为 `Approved` 并勾选复选框，在回执返回前连续撤销两次。第一次保存的 PDF 保留 `Approved` 和勾选状态。修复后，界面显示未保存，再次保存的 PDF 读回 `Pending` 和未勾选状态，导入原件逐字节一致。[表单撤销回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

同一表单回归还修改单选组和下拉框，分别从已有选项和空值开始。回执返回后再次保存，下载文件恢复原选项；初始留空的字段也恢复为空。两次保存均可独立读回，第一次修订仍保留修改后的选项。

PDF 多选列表显示全部已选项。Chromium 从预选两项和初始空选两种表单开始，选中另外两项并保存，在回执返回前撤销。下载的两次修订分别保留新选择和原选择。样本使用不同的显示文字与导出值。原生写入回归另核对选项编号 2、10 在 PDF 的 `/I` 数组中按数字排序，并复验清空、重复值和不存在的选项。[浏览器回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs) [原生写入回归](../../../apps/web/test/pdf-apply-ops.test.mjs)

Chromium 使用模拟模型响应驱动 PDF 助手读取多选字段。助手能区分 `North, East` 和 `South` 两个已选值，根据字段清单中显示文字与导出值的映射，将用户指定的 `Central district` 和 `South district` 一次改选为 `Central` 和 `South`，并在保存前读回两项。手动保存后，测试从新修订的 PDF 读回这两个值，并逐字节核对原始修订。[助手表单回归](../../../apps/web/test/local-browser/native-pdf-page-copies.test.mjs)

删除第一页并交换余下两页后，PDF 助手按当前顺序列出第三页和第二页的字段，页码沿用工具约定的原页码。跨页单选组仅列出这两页可选的值。Chromium 使用模拟模型响应尝试填写已删除页的字段，工具返回字段不存在；保存后从 PDF 读回的两页宽度与新顺序一致。单元测试另核对同一批次先删除页面、再填写该页独有选项时，整批编辑均被拒绝。[浏览器回归](../../../apps/web/test/local-browser/native-pdf-page-copies.test.mjs) [工具回归](../../../apps/pdf/tests/ai-tools.test.ts)

Chromium 使用模拟模型响应创建带默认值的必填下拉框和双选项单选组。下拉框的默认值不在选项中时，工具拒绝整批创建；改用有效值后，保存的 PDF 含有两种可交互的 AcroForm 字段。[助手创建表单回归](../../../apps/web/test/local-browser/native-pdf-page-copies.test.mjs)

向已有单选组追加按钮时，PDF 助手检查文件中的选项、之前工具调用留下的草稿和本批次的新增选项。Chromium 用例从默认选中 `Pickup` 的文件开始，分别尝试重复已保存的选项、重复待保存的选项和设置第二个待保存默认项。有效操作追加 `Courier` 和 `Mail`，并将默认项改为 `Courier`。[助手单选组回归](../../../apps/web/test/local-browser/native-pdf-page-copies.test.mjs)

已有只读单选组不能追加按钮。若批次还包含对可编辑组的修改，助手会整批拒绝，重新提交可编辑部分后即可保存。浏览器回归从保存的 PDF 核对只读标记、原选项和原选中值。独立表单写入测试分别覆盖追加选中和未选中的按钮。[浏览器回归](../../../apps/web/test/local-browser/native-pdf-page-copies.test.mjs) [表单写入回归](../../../apps/web/test/pdf-form-fields.test.mjs)

PDF 助手的字段清单显示文本框长度上限，按与输入控件一致的 UTF-16 单元计数。Chromium 用例在上限为 3 的字段中尝试写入 `AB😀`，同时修改另一字段，再用 `新12` 重试。测试从保存的 PDF 核对有效值、原长度限制及另一字段的原值，并通过键盘输入再次保存。[表单长度回归](../../../apps/web/test/local-browser/native-pdf-page-copies.test.mjs)

PDF 助手列出密码字段时，仅返回字段名、页码和固定的隐藏标记。Chromium 用模拟模型响应触发字段清单，检查发给模型的两次请求：普通字段的值可见，密码字段的保存值和手动输入的草稿均未出现。读取清单后编辑器保留草稿，文件修订号未改变。[字段清单浏览器回归](../../../apps/web/test/local-browser/native-pdf-page-copies.test.mjs)

“完成填写”按当前页序检查可填写控件。清空多选框后，列表、未选中的必填单选组和空的可编辑下拉框均标记为缺失，检查会将焦点移到第一个缺失项。Chromium 在清空和补填后分别触发助手读取字段清单，核对这三个字段的缺失或已填写状态与“完成填写”一致，再从保存的 PDF 读回单选值、多选值和自定义下拉框文字。[必填字段浏览器回归](../../../apps/web/test/local-browser/native-pdf-page-copies.test.mjs)

单选下拉框也区分显示文字与导出值。文件级回归读取字段值及控件外观流，确认选中 `Two` 时写入 `2`，绘制文字仍为 `Two`。浏览器用例中，`Reviewer` 和 `Manager` 分别对应导出值 `R` 和 `M`。[文件级回归](../../../apps/web/test/pdf-form-values.test.mjs) [浏览器回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

允许自由输入的 PDF 下拉框可以保存预设列表以外的文字。Chromium 输入“现场复核”，在保存回执返回前撤销，重开后恢复原选项或空值。再次输入 `Operations East` 并保存，刷新后仍显示该文字。文件级测试还核对了中文自定义值、清空操作、原选项列表和可编辑标记。[表单写入](../../../apps/web/test/pdf-form-values.test.mjs) [保存与重开](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

### PDF 的全角页码与选页副本

打印范围输入“１－３”并选择奇数页后，Chromium 输出的 PDF 保留了原第 1、3 页各自的颜色和纸张尺寸。输入“１－２”并选偶数页另存副本，工作区只收到第 2 页，重开的副本保留了可编辑表单。抽取对话框也接受全角单页“２”。[打印回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs) [选页副本回归](../../../apps/web/test/local-browser/native-pdf-page-copies.test.mjs)

### Word、Excel 和 PowerPoint 的全角打印页码

Word 的自定义打印范围输入“２－３”后，Chromium 导出的 PDF 依次包含纵向第二页与横向第三页，跨页书签跳至输出文件的第二页。PowerPoint 输入“２－２”并勾选打印隐藏页后，导出的备注 PDF 仅含隐藏的第二页。两个编辑器共用范围解析，混合全角半角输入会去重并按页码排序，逆序和越界范围仍无法提交。[Word 成品回归](../../../apps/web/test/native-docs/roundtrip.test.mjs) [PowerPoint 成品回归](../../../apps/web/test/native-slides/image-export.test.mjs)

Excel 的起止页输入支持全角数字。范围模式下清空页码、输入零、小数或超出预览页数的值时，打印和 PDF 导出均不可用。方向键可逐页调整端点。本轮 Chromium 使用 esbuild 打包的 Web 编辑器，输入全角起止页后，从浏览器打印内容生成的单页 PDF 中可提取第 120 行的标记和计算值。[打印对话框回归](../../../apps/sheets/tests/print-dialog.test.ts) [工作簿选页与 PDF 回归](../../../apps/web/test/native-sheets/entry.test.mjs)

Excel 打印预览支持用 Tab 聚焦预览区，用 Page Up、Page Down、Home 和 End 翻页，用 Escape 关闭。Chromium 同时核对预览页码、显示的纸张、起止页输入框对方向键的响应，以及单页 PDF 中的工作表内容。浏览器测试使用 esbuild 构建的编辑器。同一构建两次通过，期间一次复跑在工作簿渲染阶段超时，另一次在限定 Node 堆为 256 MiB 时耗尽内存；将堆上限调到 688 MiB 后复跑通过。[键盘翻页与导出回归](../../../apps/web/test/native-sheets/entry.test.mjs)

### Excel 跨工作表选页导出

Chromium 打开两张工作表的 XLSX，选择打印整个工作簿。预览共三页，第三页是 Ledger 的首页，工作表设置的起始页码为 8。仅导出第三页后，从单页 PDF 提取到与预览一致的首页页眉 `First sheet page - Ledger`、正文 `Ledger balance` 和页脚 `Printed 8 of 3`。导出前后的源 XLSX 修订号和字节一致。本次使用 esbuild 打包的 Web 编辑器。[跨表选页回归](../../../apps/web/test/native-sheets/entry.test.mjs)

Excel 网格的分页预览与 PDF 导出共用纸张尺寸表。分页预览读取工作表保存的方向、纸张和页边距，并按本次编辑覆盖对应设置。单元测试核对横向 Folio 的自定义页边距，以及改回纵向后的可打印尺寸。Chromium 在打印对话框中从纵向首页跳至横向 Legal 末页，再返回首页；仅导出末页后，PDF 页框为 1008 × 612 点，页眉、正文和页脚均可提取。该 esbuild 构建首次打开工作簿时渲染超时，同一构建复跑通过。[分页预览回归](../../../apps/sheets/tests/page-break-preview.test.ts) [成品回归](../../../apps/web/test/native-sheets/entry.test.mjs)

分页预览的页码水印按工作表保存的打印顺序和起始页码排列。组件回归用手动分页符划出两行三列共六页，逐页核对水印文字和单元格位置。起始页码设为 8 时，横向优先的第 9 页位于第一页右侧，纵向优先时位于第一页下方。两个用例均在旧实现上失败，修复后通过。[分页预览回归](../../../apps/sheets/tests/page-break-preview.test.ts)

工作表分页预览按打印引擎的算法计算适应页高的缩放比例，排除隐藏行列，并在适应页数模式下忽略手动分页符。用五个高行复验，限一页高时只显示一页，限两页高时第四行另起一页，高度不限时显示三页。再隐藏第二、四行，高度不限时剩余内容分两页。[分页预览回归](../../../apps/sheets/tests/page-break-preview.test.ts)

Chromium 打开一张设为一页高、起始页码为 8 的工作表，表内含五个 160 点高的行和一个手动分页符。从“视图”进入分页预览后，网格只有“Page 8”水印。打印对话框显示一页，从打印内容生成的 PDF 也是一页，提取出五行正文和页脚“Printed page 8”。返回普通视图后水印消失，原 XLSX 的修订和字节保持一致。本次使用 esbuild 构建的编辑器。复验期间出现过启动超时和 Chromium 页面崩溃；最终用例在采集打印内容后先关闭编辑器页面，再生成 PDF，全流程通过。[网格、打印与 PDF 回归](../../../apps/web/test/native-sheets/entry.test.mjs)

### PowerPoint 自定义放映的页序

在自定义放映的顺序列表中，用户可重复添加同一页，移动或移除其中一次出现。Chromium 从两页文稿编排“第一页、第二页、第一页”，保存重开后逐次播放，再从放映缩略图跳回第一页的首次出现。[浏览器回归](../../../apps/web/test/native-slides/image-export.test.mjs)

右键打开“查看所有幻灯片”或按 G，焦点落在当前播放位置。同一页在放映中出现多次时，Tab 可从最后一个缩略图回到第一个，Enter 跳转，Esc 取消选择。定时放映在缩略图打开期间停留在当前页，关闭后恢复自动翻页。[放映键盘与定时回归](../../../apps/web/test/native-slides/image-export.test.mjs)

定时放映时按 B 切到黑屏，或在观众窗口按 W 切到白屏，即使超过当前页的停留时间，普通放映与演讲者视图仍停在原页。恢复画面后按该页的停留时间重新计时，再自动翻页。[黑白屏与双窗口定时回归](../../../apps/web/test/native-slides/image-export.test.mjs)

在定时循环放映的末页打开右键菜单，等待超过该页设定的停留时间，页码仍停在末页。选择“下一页”后回到首页。Chromium 同时核对了缩略图关闭后恢复定时翻页。[定时循环放映回归](../../../apps/web/test/native-slides/image-export.test.mjs)

导入包含两张幻灯片的 PPTX，其中自定义放映按第二页、第一页播放，XML 注释另记了一条旧页序。Chromium 验证放映列表只显示两项，新增另一组放映并调整幻灯片顺序后，保存的文件仍保留原注释，重开后新放映仍指向选定的幻灯片。引擎测试另覆盖删除注释所指的幻灯片后保存与重开。[浏览器回归](../../../apps/web/test/native-slides/image-export.test.mjs) [原生文件回归](../../../packages/pptx-engine/tests/custom-shows.test.ts)

### PowerPoint 演讲者视图中的备注草稿

在演讲者视图中播放第一页的出现动画、切成黑屏，再点“使用幻灯片放映”。Chromium 验证普通放映保持黑屏，恢复画面后仍可看到已显示的形状，按前进键直接进入第二页。动画播放器测试还核对了淡入进行到一半时的透明度和已经触发的媒体命令。[双窗口回归](../../../apps/web/test/native-slides/image-export.test.mjs) [动画恢复测试](../../../apps/slides/tests/audience-view.test.ts)

观众窗口可按 End 跳至末页，或输入文稿页码再按 Enter 跳页。输入页码时按 Esc 会清空输入；白屏时按前进键会先恢复原页。Chromium 双窗口回归核对了演讲者页码、观众画面和退出放映。[双窗口快捷键回归](../../../apps/web/test/native-slides/image-export.test.mjs)

修改本页备注后，若备注写入返回 503，演讲者视图仍显示刚输入的讲稿。退出放映后，备注编辑框保留同一份草稿。[浏览器回归](../../../apps/web/test/native-slides/image-export.test.mjs)

### PowerPoint 放映前提交标题草稿

Chromium 编辑第一页标题，模拟文字写入返回 503，再点击“从头开始”。旧构建关闭了编辑框。修复后草稿仍可编辑，按 F5 重试可进入放映。退出后保存，从 PPTX 的第一页读回修改后的标题。单元测试另覆盖表格编辑期间启动普通放映、演示者视图、排练、录制和自定义放映。[浏览器回归](../../../apps/web/test/native-slides/image-export.test.mjs) [放映入口测试](../../../apps/slides/tests/show-actions.test.ts)

### PowerPoint 母版与版式的编辑目标

普通幻灯片的文字写入返回 503 时，点击“幻灯片母版”后仍能看到草稿。重试写入成功后，若在母版加载期间重新打开标题并继续输入，迟到的母版响应会保留新的编辑框。再次进入母版并退出后，保存的 PPTX 包含完整标题。[进入母版与草稿回归](../../../apps/web/test/native-slides/image-export.test.mjs)

母版文字写入成功后，退出时读取普通幻灯片返回 503。旧构建再次关闭母版时没有重发读取请求。修复后重试读取成功，返回的两张幻灯片均包含继承的母版文字，保存的 PPTX 也保留了修改。[关闭母版重试回归](../../../apps/web/test/native-slides/image-export.test.mjs)

Chromium 在版式读取期间点回母版，随后插入文本框。保存后的 PPTX 中，新增文字位于母版，版式中未出现该文字。第一次关闭母版时模拟文字写入返回 503，编辑框保留草稿，重试后成功保存。[母版切换与保存回归](../../../apps/web/test/native-slides/image-export.test.mjs)

### PowerPoint 编辑响应延迟时的文字保存

在同一文本框中按 F2 提交并继续输入。Chromium 延迟返回第一次提交的幻灯片读取响应，旧构建在响应到达时关闭编辑框。修复后的构建允许在响应到达前后继续输入，保存的 PPTX 包含三次输入的完整文字。[文本编辑回归](../../../apps/web/test/native-slides/image-export.test.mjs)

Chromium 在表格最后一个单元格输入文字并按 Tab，延迟单元格编辑响应，再双击另一文本框并输入文字。旧构建同时显示两个编辑框。修复后，单元格只提交一次，文本框保持可编辑。读取保存后的 PPTX，表格仍为一行，单元格和文本框均包含新增文字。[表格切换与保存回归](../../../apps/web/test/native-slides/image-export.test.mjs)

### PowerPoint 竖排文字的 PDF 超链接

在同一演示文稿中双击两个文本框并连续编辑，延迟第一次编辑的幻灯片读取响应。旧构建在响应到达时关闭了第二个编辑框。修复后，第二个框保持焦点并可继续输入。保存后从 PPTX 读回两处修改，重新打开并导出 PDF 后，两处修改均可提取，顺时针与逆时针文字的原链接仍指向各自的网址。[连续编辑及重开回归](../../../apps/web/test/native-slides/image-export.test.mjs)

Chromium 打开含顺时针和逆时针竖排超链接的 PPTX，从文件菜单下载 PDF。修复前，顺时针文字可以选中，但对应链接未覆盖文字。修复后的 Vite 生产构建中，PDF 解析器能提取两个方向的文字，并在每个词靠近两端的位置找到指向正确网址的链接注释。放映点击另通过单元测试验证，点击竖排文字会跟随文字链接，点击同一形状的空白处会跟随形状链接。[PDF 下载回归](../../../apps/web/test/native-slides/image-export.test.mjs) [放映点击回归](../../../apps/slides/tests/show-link-hit-test.test.ts)

### Excel 候选 `4b16a2041` 的生产构建复验

从同一提交构建 Excel 前端和 Node 网关，使用 Chromium 151.0.7922.34、PostgreSQL 16.16 与 Node 26.14.0。前端使用仓库默认的 Vite 生产配置，产物的 `.vite/manifest.json` SHA-256 为 `798de64b63d06fdb697336d2574372941014dd2eab67c29f35e2e699afd965b1`。在 3.8 GiB 内存的宿主上，构建进程使用 `NODE_OPTIONS="--max-old-space-size=2220 --max-semi-space-size=4"`、`MALLOC_ARENA_MAX=2`、`MALLOC_TRIM_THRESHOLD_=32768`、`GOMEMLIMIT=180MiB` 和 `GOMAXPROCS=1`。

| 操作 | 保存与重开结果 |
| --- | --- |
| 拆分共享公式，再次编辑 | 第二次保存并重开后，B2 为 `=A2+3`、值为 23，B3 为 `=A3*2`、值为 84。两次修订均收到对应的实时通知。 |
| 选择性粘贴并转置 | 计算中断后重试成功。重新打开工作簿，转置后的值、目标单元格格式和选择性粘贴加法的结果均与保存前一致。 |
| 填充含中文工作表名和定义名称的公式 | 保存包内含 `汇总!A2+库存A1` 与 `汇总!A3+库存A1`，重开后对应结果仍为 27 和 37。 |
| 添加单元格批注 | 下载包中的旧批注保留富文本、显示尺寸和可见性设置。重开后 A2 原批注和 A3 新批注均可读。 |

这四项 Chromium 用例在默认生产产物上全部通过，另用同一提交的 ESNext 非压缩产物独立复验了同一组操作。[Excel 浏览器回归](../../../apps/web/test/native-sheets/entry.test.mjs)

### 候选 `88a0f87bd` 的定向复验

本次使用 Chromium 151.0.7922.34、PostgreSQL 16.16 和 Node 26.14.0。Word、PowerPoint 和 PDF 编辑器均从该提交构建。PDF 从已有工作区外壳进入，测试使用模拟模型响应，编辑工作进程加载当前 TypeScript 源码。

| 格式 | 保存与重开结果 |
| --- | --- |
| Word | 从文件菜单下载保存的 DOCX，核对一级标题样式、批注作者和正文锚点。重开后标题和批注可见，原修订保持原字节。[标题与批注](../../../apps/web/test/native-docs/roundtrip.test.mjs) |
| Excel | 本地重新构建编辑器时内存耗尽。使用已有编辑器产物及本次构建的 Node 网关，拆分共享公式组后保存，再次编辑并重开，B2 为 `=A2+3`、值为 23，B3 为 `=A3*2`、值为 84。该结果只覆盖这组产物。[共享公式](../../../apps/web/test/native-sheets/entry.test.mjs) |
| PowerPoint | 核对下载的 PPTX 中的母版文本、页面尺寸和替换图片，重开后读取图表、超链接和淡入动画，再另存带备注的副本。原修订字节一致。[原生对象与副本](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) |
| PDF | 对带旋转、斜切或剪裁的图像执行翻转和裁剪，添加文字后保存。下载数据中两张图的坐标与宽度符合裁剪量，旧文字和新增文字均可提取，重开后显示新增文字。[仿射图片编辑](../../../apps/web/test/local-browser/pdf-affine-image-drafts.test.mjs) |

在产品提交 `f96848ed9` 上，使用已有的 Web 编辑器构建、Chromium 151.0.7922.34 和 PostgreSQL 16.16 复验了以下保存流程。

| 格式 | 保存与重开的观察结果 |
| --- | --- |
| Word | 模拟模型分段写入正文。生成中触发自动保存时原修订字节保持一致，接受完整正文并手动保存后，在 DOCX 包和重开的编辑器中均能读到最终段落。[写作与保存](../../../apps/web/test/native-docs/writer-draft-save.test.mjs) |
| Excel | Node 引擎保存被拆开的共享公式。重开后单独把 B2 改为 `=A2+3`，第二次保存并重开得到 23，B3 仍为 `=A3*2`，结果为 84。第二个 XLSX 包内的两条公式与数值缓存也相符，原修订与首次保存修订均保持原字节。初次复验时 HTTPS 夹具未转发 WebSocket 升级，握手返回 404。[共享公式重开与再编辑](../../../apps/web/test/native-sheets/entry.test.mjs) |
| PowerPoint | 通过功能区插入公式、图表、表格和文本框。保存包中的四个对象位置与桌面坐标对应，重开后从原生对象读回的位置和宽度与保存值相差不超过一个像素。[对象插入与坐标](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) |
| PDF | 旋转后添加墨迹、改书签并移除表单控件。重开后用书签跳转，再将页面转回并保存，墨迹路径保持一致，原修订与首次保存修订的字节均可核对。[旋转与保存](../../../apps/web/test/local-browser/native-pdf-open.test.mjs) |

补上 HTTPS 测试服务器的升级请求转发后，Chromium 打开上述工作簿时从实时网关收到初始修订。两次保存均收到与数据库新修订一致的 `file-event`，中途刷新页面后，新连接报告第一次保存的修订。独立 TLS 集成用例也验证了断线重连后的修订授权。[Excel 浏览器回归](../../../apps/web/test/native-sheets/entry.test.mjs) [TLS 重连回归](../../../apps/web/test/local-integration/realtime-tls.test.mjs)

### 旋转后的 PDF 墨迹、书签和表单

Chromium 将第一页顺时针旋转 90 度，然后画线、改书签名并移除表单控件。读取保存修订的原生墨迹坐标，并按页面旋转和缩放换算，起点和终点在两个坐标轴上的偏差均小于 2 个 CSS 像素。重开后从第二页点击改名后的书签返回第一页，再逆时针旋转并保存。读回第二个修订，两页均为零度，墨迹路径坐标保持一致，已移除的控件仍不存在。原件和首次保存修订的字节均保持一致。[PDF 保存与重开回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

### PowerPoint 刷新和读取取消时的草稿

Chromium 在原生工作进程启动期间刷新页面，演示文稿重新进入就绪状态。服务层另行验证，同一编辑会话的两个打开请求共用一个进程，取消排队的打开请求后可以再次打开。[浏览器刷新回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

在真实 PPTX 工作进程中修改第一页标题，然后在备注已读出、服务端尚未返回时取消请求。旧实现随后导出保存时返回 409。修复后，请求仍报告取消，原编辑者可以提交新修订。关闭工作进程并从保存修订重开后，标题与修改后的文字一致。[草稿保存回归](../../../apps/web/test/native-slides/service.test.mjs)

在 Chromium 的两个页面中，第一页修改演讲者备注，第二页在旧页面的备注读取尚未返回时接管编辑。旧构建的草稿下载返回 409。修复后，旧页面可以下载 PPTX；重新导入并在第三个页面打开，备注包含未保存的修改。接管页面起初显示原备注。接通实时网关后，接管页面又写入不同的备注并保存。其收到的通知修订号与数据库一致，旧页面显示有新版本且草稿已保留。此时下载旧草稿并重新导入，仍可读回接管前的修改；刷新接管页面则读到新备注，原修订与导入时的文件逐字节一致。[接管与草稿下载回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

下载并核对草稿后，旧页面可选择「重新打开最新版本」。Chromium 中取消该操作，草稿恢复按钮仍可用，手动刷新仍会触发浏览器的未保存提示。再次点击并确认后，只出现一次确认，重开页面提供接管者最新保存修订的下载链接。[重开与取消回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

### PowerPoint 助手交付的图表重开

Chromium 中取消第一个 Codex 任务，再将第二个任务交付的报告、表格和图表插入第一页。保存后，PPTX 媒体部件的 SHA-256 与交付记录中的 PNG 摘要一致。重开时，第一页的图片对象仍引用同一份 PNG，正文和原生表格中的计算结果 27 也能读回。此用例运行 Codex 0.169.0 和 Matplotlib，模型响应用固定夹具生成。[图表保存与重开回归](../../../apps/web/test/native-slides/analysis-live.test.mjs)

PowerPoint 助手在发送前会先为本轮编辑打开撤销批次。Chromium 让该请求首次返回 HTTP 503，旧构建清空输入且未显示错误。修复后，同一故障在消息中显示错误，输入框恢复原文，模型尚未收到请求。重试后实际 Codex 任务可以取消，下一次交付的报告、表格和图表可插入、保存和重开。组件测试还核对了等待期间另写的新草稿会保留。远端旧候选曾在模型收到首次请求前超时，其报告未记录撤销批次的响应，无法据此确定原因。[助手运行回归](../../../apps/slides/tests/ai-panel-run-lifecycle.test.ts) [远端失败运行](https://github.com/ClassesOver/DyOffice/actions/runs/47199675426)

在撤销批次请求等待响应时点击「停止」，旧实现会在响应到达后继续启动模型。Chromium 复验时暂缓该请求，点击停止后再放行，界面显示「已停止」，输入框恢复原文，模型请求数为零。使用同一草稿重试后，可以取消实际 Codex 任务并完成下一次图表交付。组件回归还覆盖准备期间开启新会话后旧请求失败的情况。[PowerPoint 生命周期回归](../../../apps/slides/tests/ai-panel-run-lifecycle.test.ts) [Chromium 及 Codex 回归](../../../apps/web/test/native-slides/analysis-live.test.mjs)

### 共享助手在整理长对话时停止

在等待文件对话历史时点击「停止」，本轮不会发起摘要请求。若摘要已经开始，停止后可以立即发送下一条消息，助手仍以完整的原始历史生成摘要。核心回归和 Web 面板组件回归使用模拟模型传输，覆盖只收到部分摘要以及旧请求延迟结束的情况。[核心回归](../../../packages/agent-core/tests/compaction-reset.test.ts) [Web 面板回归](../../../apps/web/test/shell/shared-editor-assistant.test.ts)

### Word 外链图片另存为

Chromium 打开带有外部图片关系的 DOCX，从图片右键菜单选择“图片另存为”。修复前下载得到 `image.png`。修复后，测试中的工作区媒体接口返回原始 GIF，下载文件名为 `image.gif`，内容与源文件逐字节相同。[Word 图片浏览器回归](../../../apps/web/test/native-docs/image-media.test.mjs)

### Word 粘贴网页图文时的图片尺寸

Chromium 将文字和三张外链图片一起粘贴到文档，测试媒体接口提供原图。3×2 像素的 PNG 在网页中仅声明高度 20 像素，旧版保存为 3×20，修复后为 30×20。仅指定宽度的 JPEG 保存为 40×30，同时指定宽高的 GIF 保存为 24×12。三张图在 DOCX 绘图节点中的尺寸与重开后的显示尺寸一致，内嵌图片与源文件逐字节相同。[网页图文粘贴回归](../../../apps/web/test/native-docs/image-media.test.mjs)

另用行内 CSS 指定同组三张图片的显示尺寸。PNG 的高度为 15 磅，JPEG 的宽度为半英寸且高度为 `auto`，GIF 指定宽高像素。后两张图带有与样式冲突的 HTML 尺寸属性。保存并重开后，三张图的尺寸分别为 30×20、48×36 和 24×12 像素。[行内 CSS 图片尺寸回归](../../../apps/web/test/native-docs/image-media.test.mjs)

### Word 助手在发送前停止

Chromium 在读取私有技能正文时暂缓 HTTP 响应。点击「停止」后，在放行响应之前，输入框已恢复原文，停止按钮已消失。取消的请求未调用上游模型。随后发送时，已恢复的技能随消息到达 Provider Gateway，下一轮普通消息也成功结算。此回归使用模拟上游模型。组件测试另覆盖等待长文档加载时立即重试，以及保留用户在等待期间另写的草稿。[浏览器回归](../../../apps/web/test/native-docs/assistant.test.mjs) [Word 面板回归](../../../apps/docs/tests/ai-panel-collapse.test.ts)

### Excel 助手在读取技能时停止

Chromium 在技能正文请求仍挂起时点击「停止」。若用户已另写问题，输入框保留新文字；若输入框为空，则恢复原草稿（含首尾空格）和已选技能。两次取消均未调用模拟上游模型。直接重试后，网关收到当前用户的技能指令并完成一次结算。此用例使用录制的工作簿读取结果，核对了原修订的 XLSX 字节。[Excel 助手浏览器回归](../../../apps/web/test/native-sheets/save-download-roundtrip.test.mjs)

### PDF 跨窗口新对话与未发送草稿

Chromium 在同一对话重开后核对了排队发送的零字节附件名称和大小，以及助手消息中引用的页码与选区文字。开启新对话并发送摘要请求后再重开，当前摘要回复可见，之前的附件和选区消息已清除。[PDF 助手回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

扫描 PDF 的自动 OCR 请求挂起时，图像导出的失败提示曾与识别进度占用同一位置。修复后，Chromium 核对了两条提示的屏幕范围互不相交，关闭导出提示后识别进度仍可见。模拟第二页磁盘写满后，原有文件完整，重试成功写入 PNG 和 JPEG，成品的尺寸和颜色均通过核验。[PDF 文件夹导出回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

在两个独立登录的 Chromium 窗口中打开同一 PDF，分别使用 1440 和 390 像素宽的视口。窄窗口输入草稿后，宽窗口新建对话。窄窗口清空旧消息并保留原草稿，模型请求数仍为两次。用户随后发送保留的草稿，模型请求包含新会话的上一条回答。刷新后两个窗口都只显示新会话的四条消息。此用例使用真实 PostgreSQL 和模拟模型。[跨窗口浏览器回归](../../../apps/web/test/local-browser/file-assistant-thread.test.mjs)

### PDF 预编译 worker 的保存与重开

Chromium 打开一份带彩色背景和英文正文的 2048 × 2048 扫描页时，原实现提交的 PNG 超过 OCR 请求上限，服务器返回 HTTP 413。Web 现在按实际编码长度判断是否要缩小识别位图。使用真实 Tesseract 复验，OCR 返回 200，保存的 PDF 可提取 “quick brown fox”，PDFium 渲染的整页像素与原件一致。[彩色扫描页浏览器回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

从 `1c9cfed8d` 重建 PDF 前端及编辑 worker，确认启动器选择 `dist-pdf-worker/pdf-edit-worker.mjs`。Chromium 和 PostgreSQL 下的四项复验通过：逐页保存 PNG/JPEG 并重试写入失败的页；同时保存旋转、墨迹、书签和表单控件删除；修改文字字体后重开并检查字体；对中英文扫描页运行 Tesseract，保存后验证文字可提取、四页渲染像素逐页一致。OCR 场景的助手使用模拟模型。[浏览器回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

OCR 保存后的四页 PDF 在 Chromium 中可搜索中文标题，但早期导出的 Excel 第三张工作表为空。PDF 编辑器现在给新保存的 OCR 文字添加标记。对于少于 20 个字符的扫描页，转换器在整页底图之上只有已标记的隐藏文字时恢复单元格文本，并将近白色 OCR 文字转换为可读的黑色。未标记的短隐藏层继续按原规则处理。回归用真实 Tesseract 识别中英文，保存并重开 PDF 后从工具栏下载 XLSX，逐页核对两页中文标题、英文识别结果和原生文本页，同时比对源 PDF 保存前后的页面像素。[浏览器 OCR 与导出](../../../apps/web/test/local-browser/native-pdf-open.test.mjs) [标记及混合隐藏层回归](../../../apps/web/test/pdf-office-convert.test.mjs)

首次运行时，中文表单字段因缺少覆盖“张三”的字体返回 `PDF_TEXT_FONT_UNAVAILABLE`。安装 Web CI 所用的 `fonts-noto-cjk` 后，原用例在预编译 worker 中保存成功，重开读回字段值。表单、图片、文字、旋转及混合编辑等服务端定向用例共 42 项通过。[子进程表单回归](../../../apps/web/test/pdf-form-fields-isolated.test.mjs) [混合编辑回归](../../../apps/web/test/pdf-apply-ops-isolated.test.mjs)

### 首次保存时按所在文件夹分配标题

在根目录已有同名文件时，将待命名的 PPTX、DOCX 和 XLSX 分别移动到子文件夹并保存。三种格式均能在子文件夹中使用“季度 汇报”作为文件名，第二份同标题文件才加上 `-2`。测试按第二份文件的已保存修订读回并核对字节，同时检查旧修订、手动命名的文件和普通导入文件不会触发自动改名。[首次保存命名回归](../../../apps/web/test/local-integration/office-auto-name.test.mjs)

Chromium 中在空白 Word 文档首段输入含文字方向控制符 U+2066 和表情的标题，按 Ctrl+S 后，文件名将控制符替换为空格，并完整保留第 40 个字符 📊。按已保存修订读取 `word/document.xml`，确认正文仍有表情及其后的文字。工作区服务另用同一标题验证了 DOCX、XLSX 和 PPTX。[Word 首次保存](../../../apps/web/test/native-docs/roundtrip.test.mjs) [三格式命名](../../../apps/web/test/local-integration/office-auto-name.test.mjs)

空白 PDF 在提交首个带标题的修订时也按当前文件夹命名。将两份已准备保存的 PDF 移入同一子文件夹并并发提交，得到 `Project Review.pdf` 和 `Project Review-2.pdf`，重发提交仍返回各自原来的修订。另在 Chromium 的首页新建 PDF，插入标题后检查标签页显示带编号的实际文件名，并在后续自动保存后读取页面旋转角度。[PDF 修订测试](../../../apps/web/test/local-integration/pdf-auto-name.test.mjs) [浏览器回归](../../../apps/web/test/local-browser/native-pdf-create-document.test.mjs)

### Word 和 PDF 助手创建同名文档及恢复回执

在已有 `Recovered report.DOCX` 的工作区创建同名 Word 文档，服务器发布模板后丢弃首次响应。Web 用原上传 ID 再次确认，随后写入正文。文件列表和保存回执均为 `Recovered report-2.docx`，原文件修订不变。下载后检查 `word/document.xml`，并在 Word 编辑器中重开核对正文。另用 90 个表情字符作为 PDF 标题，在已有同名文件的情况下连续丢弃两次发布响应，确认“个人文件”中只新增一份带 `-2` 后缀的 PDF，成品字节与输入一致。[创建与重开回归](../../../apps/web/test/native-docs/create-document.test.mjs)

在 PDF 助手中使用模拟模型生成独立报告，源文件为 `Report pdf.PDF`。工具返回工作区实际保存的名称 `Report pdf-2.pdf`、文件 ID 和修订。读取成品确认包含报告正文及附件摘录，源文件字节与修订保持一致。[PDF 助手回归](../../../apps/web/test/local-browser/native-pdf-create-document.test.mjs)

### 同一候选的编辑、下载与界面主题复验

四个编辑器均由产品提交 `fe0eb2889` 重新构建。环境为 Node.js 26.14.0、Chromium 151.0.7922.34 和 PostgreSQL 16.16，依赖锁文件 SHA-256 为 `2469b420f23d06a8b37f2948bb93426f5d0349b006a9470a531e038cfaa67361`。共核对 22 个定向场景，按实际执行的子场景计数，同一场景复跑只计一次。PDF 助手使用模拟模型。

| 格式 | 已核对的成品及操作 |
| --- | --- |
| Word | 段落、表格、样式和批注保存重开，保留无关部件。浅色、深色界面导出的 DOCX 均保存红色页面背景 `FF0000`。另验证保存期间继续输入、标签页接管、回执丢失、离线重连和取消下载后重试。[Word 回归](../../../apps/web/test/native-docs/roundtrip.test.mjs) |
| Excel | Node 引擎和由同一源码构建的 Rust 1.93.1 引擎分别在浅色、深色界面下通过，Rust 可执行文件 SHA-256 为 `7700ae9e3551e671c28984ae8aa3f65ac3386362a6d03a64c0087108fc0d6416`。两种主题的下载文件与服务器修订字节相同，重开后 `A2=21.25`、`B2=A2*2` 且结果为 `42.5`，图表数据和颜色 `4472C4`、绘图部件及历史原件均经过核对。[Excel 回归](../../../apps/web/test/native-sheets/entry.test.mjs) |
| PowerPoint | 核对可编辑形状、链接、动画、图表、另存副本及回执确认。两种主题下检查形状填充色、重新编辑和 PNG/JPEG 导出。综合用例首次在另存副本时显示失败，同一构建的两次独立复跑均通过，首次失败原因尚未定位。[保存与重开](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [主题与导出](../../../apps/web/test/native-slides/image-export.test.mjs) |
| PDF | 普通页面和旋转裁切页面各用同一份原始字节在两种主题下添加表单勾选。保存下载并重开后，两种主题的逐页 PDFium 像素哈希一致，未编辑页与原件一致。另验证页序调整后的表单、文字与图片编辑、保存回执恢复。[PDF 回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs) |

### Excel 助手生成同名工作簿

桌面端生成 XLSX 时依次选用可用文件名。Web 通过实际创建接口并发生成两份同名工作簿，在已有 `销售_明细.XLSX` 的工作区得到 `销售_明细-2.xlsx` 和 `销售_明细-3.xlsx`。按各自返回的修订下载并用工作簿引擎重开，工作表均为“汇总”，B2 分别保留各自请求的数值 42 和 75，原文件字节保持一致。连续创建两份名为 `İSTANBUL` 的工作簿，第二份得到 `İSTANBUL-2.xlsx`。CSV 的前 32 个名称已被占用时得到 `地区_收入-33.csv`。另验证了全点号标题的默认名称、超长表情标题的 UTF-8 字节限制，以及工作区返回的实际名称传回助手。[创建与重开](../../../apps/web/test/local-integration/files.test.mjs) [助手接口](../../../apps/web/test/native-sheets/bridge.test.mjs)

Chromium 通过已登录的工作区生成 XLSX，在服务端写入完成后丢弃响应。“个人文件”自动出现新文件，用户点击即可打开，表格编辑器读到 B2 为 42，全程只发出一次创建请求。再次主动生成同名工作簿后，助手接口返回带 `-2.xlsx` 的实际名称，新标签页 B2 为 75。同一场景验证了 CSV 创建响应丢失后的文件列表刷新、文件数量和 UTF-8 BOM 字节。[生成文件的工作区恢复回归](../../../apps/web/test/local-browser/sheets-generated-workbook.test.mjs)

### 扫描 PDF 直接转为可编辑的 Word 副本

在工作区直接转换含英文扫描页的 PDF，Chromium 在生成的 Word 段落中找到 “quick brown fox”，追加 “OCR verified”，保存后重开仍能读回修改。源 PDF 的修订和字节保持一致。Web 使用本机 Tesseract 识别扫描页，并沿用 PC 转换器对字符数量、文字覆盖率、置信度和纸面颜色的判断。单次转换的识别时间预算为 8 秒。移除可执行程序搜索路径后，用同一张扫描页复验，DOCX 中保留了页面图片。[工作区编辑与重开](../../../apps/web/test/local-browser/workspace-print.test.mjs) [隔离转换测试](../../../apps/web/test/pdf-office-convert.test.mjs)

对包含中英文扫描页的同一份 PDF，旧版 Word 导出将中文标题写为「扫描 文件 识别 测试」。Web 的 OCR 解析现与 PC PDF 搜索层共用词间距规则。隔离转换实测，Word、Markdown 和 HTML 均可按连续的「扫描文件识别测试」匹配，英文句中的词间空格仍在。混排用例另核对了中文与拉丁文本的边界以及韩语词间的空格。Chromium 从 PDF 中按连续中文查找，保存搜索文字层后，四页渲染像素与原件逐页一致。[PDF 搜索与保存](../../../apps/web/test/local-browser/native-pdf-open.test.mjs) [中英扫描件导出](../../../apps/web/test/pdf-office-convert.test.mjs) [混排回归](../../../apps/web/test/unit/pdf-ocr.test.mjs)

扫描页转 Word 时，Tesseract 行置信度取该行保留词的平均分。用同一张扫描页和受控的三个词评分调用 Web 转换入口，96、30、30 分得到 52% 的行置信度，DOCX 保留页面图片。30、96、96 分得到 74%，DOCX 内可读到对应正文。回归另核对低于词级门槛的词不参与平均。[词级评分回归](../../../apps/web/test/unit/pdf-ocr.test.mjs)

### PDF 转 Office 时保留阿拉伯语和希伯来语的阅读方向

在 Linux 上，PDFium 读出的阿拉伯语原句为 `رقم 25 هنا`，旧转换器将它拆成两个段落，先输出 `25 هنا`。修复后，Web 转换 worker 写出的 Word 段落、Excel 单元格和 PowerPoint 段落都保留完整原句和数字顺序。原先按系统字体路径跳过的七项用例也已实际运行，覆盖中文续行、中英混排、日文、韩文词间空格、阿拉伯语和希伯来语。夹具按字符覆盖范围选择字体并嵌入子集，以区分源 PDF 的字符映射与转换结果。[三格式导出](../../../apps/web/test/pdf-office-convert.test.mjs) [多语种转换](../../../packages/pdf2docx/tests/integration.test.ts)

希伯来语测试页包含 `סכום 25 כאן`。Chromium 在转换后的第三张工作表把 A1 加粗并保存，XLSX 成品引用的单元格样式包含 `readingOrder="2"`。重新打开工作簿并切换到第三张表后，A1 仍为原文、靠右且加粗。重开的 PowerPoint 幻灯片中，该段落靠右、基准方向从右向左，两个希伯来语词按 RTL 排列，中间数字仍显示为 25。表格专项另验证居中的阿拉伯语合并单元格保留阅读方向与换行，同表数值单元格保留数字格式。[浏览器保存与重开](../../../apps/web/test/local-browser/workspace-print.test.mjs) [XLSX 样式回归](../../../packages/pdf2docx/tests/rebuild-xlsx.test.ts)

Web 将含阿拉伯语和波斯语数字的 PDF 转为 Excel 时，工作表把 `١٬٢٣٤٫٥٠` 写为数值 `1234.5`，把 `۴۵٫۳٪` 写为数值 `0.453`，编号 `٠٠٧` 保留为原文。转换包测试另核对百分比样式、错误分组和长编号。[Web 转换测试](../../../apps/web/test/pdf-office-convert.test.mjs) [单元格分类测试](../../../packages/pdf2docx/tests/rebuild-xlsx.test.ts)

PDF 中带千位分隔符的数值和金额按原文的小数位数生成 Excel 显示格式。Chromium 在工作区转换含 `$0.0050` 的 PDF，首次打开 Excel 副本和编辑其他单元格后保存重开，A2 的原始数值均为 `0.005`，显示值均为 `$0.0050`。[转换与重开](../../../apps/web/test/local-browser/workspace-print.test.mjs)

用同一份含 `12.50 €` 和 `$0.0050` 的 PDF 分别调用 PC 本地 Excel 转换入口与 Web 隔离 worker，两份 XLSX 的第一张工作表和样式 XML 逐字节一致。欧元金额存储为数值 `12.5`，格式保留两位小数、间隔和后置货币符号。[PC 转换入口](../../../apps/shell/src/main/pdf2xlsx-local.ts) [格式回归](../../../packages/pdf2docx/tests/rebuild-xlsx.test.ts)

### PDF 转为 Office 副本后的编辑与重开

Chromium 在指定文件夹中生成 DOCX、XLSX 和 PPTX 副本，分别在 Word 追加正文、在 Excel 的 D4 写入 517、在 PowerPoint 添加演讲者备注。逐份按 Ctrl+S 后，测试从新修订的 OOXML 中核对编辑内容，再关闭工作区并在新页面打开三份文件，读回相同结果。PPTX 的原 PDF 页面以图片保留，三份副本的初始修订和源 PDF 的历史字节均通过比对。此定向用例使用 PostgreSQL 和服务端默认限额。[工作区转换回归](../../../apps/web/test/local-browser/workspace-print.test.mjs)

测试 PDF 的第二页包含一个横跨两列的表格单元格。转换后，在 Word 表格内追加文字，在 Excel 的第二张工作表修改 B3，在 PowerPoint 第二张幻灯片双击合并单元格并替换原文。保存后的 DOCX 和 PPTX 仍记录两列跨度，XLSX 的合并范围仍为 B3:C3。关闭工作区并重新打开三个副本后，分别读回修改后的表格文字。PowerPoint 同时保留了第一页旋转后的页面图片。[三格式表格编辑回归](../../../apps/web/test/local-browser/workspace-print.test.mjs)

此前在默认限额下，Word 重开时读取正文返回 HTTP 429。浏览器在此之前已完成 274 次会话校验。现在每个客户端 IP 的会话校验与常规 API 分别计数，各自默认每分钟 600 次。集成测试将两类限额均设为 2，按两种顺序分别用尽配额，确认各自第三次请求返回 429，匿名校验仍返回 401。[限额集成回归](../../../apps/web/test/local-integration/files.test.mjs)

### PDF 保存和副本的上传回执

使用真实 PostgreSQL 与 MinIO 写入旋转后的 PDF，再分别替换服务返回的上传编号、SHA-256、字节数。每次准备保存均返回 503，临时上传被取消，当前修订、修订数量、提交回执、事件数量和预留空间均保持原值。随后用正确回执重试，只提交一个修订，重开后页面旋转 90 度，历史原件逐字节一致。[PDF 对象存储保存回归](../../../apps/web/test/local-integration/pdf-save-s3.test.mjs)

拆分、提取页面、调整版式及涂黑副本共用相同的回执校验。拆分第二份输出时模拟摘要不符，验证前两笔上传均被取消。Chromium 另复验了手动保存后的自动保存、旋转与绘图及书签的组合保存，以及编辑文字并重开后的嵌入字体。[拆分回归](../../../apps/web/test/unit/pdf-split-service.test.mjs) [浏览器保存回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

### PowerPoint 独立运行包中的桌面字体

原生会话打成 CommonJS 后，使用 Calibri 的文本曾在排版时触发 `Invalid URL`，导致演示文稿无法打开。独立包现内嵌与桌面端相同的四种 Carlito GO 字体。Node.js 24.23.0 的构建验收核对了字体字节摘要、四种字形的换行和上升高度，以及编辑、导出和重开。同一份源码通过 Chromium 编辑器和下载 PDF 的 Calibri 排版复验。使用 PostgreSQL 16 与 MinIO 的 PowerPoint 保存专项 12 项通过，覆盖重开、租约接管、回执丢失、重复提交及数据库回滚。[独立包](../../../apps/web/test/runtime-artifacts/pptx-candidate.test.mjs) [排版与重开](../../../apps/web/test/runtime-artifacts/pptx-candidate-ipc.test.mjs) [浏览器与 PDF](../../../apps/web/test/native-slides/image-export.test.mjs)

### 历史版本恢复与并发保存

F11 在 PostgreSQL 上通过版本恢复 HTTP 接口复验。选定历史版本并准备恢复后，原件又提交了一次编辑。提交旧恢复和按旧基线重新准备都返回 409，当前修订仍含后续编辑。按新基线重新准备并提交后，历史中只增加一个恢复版本，其父版本是最新编辑，内容与选定的历史原件逐字节一致。[版本提交回归](../../../apps/web/test/local-integration/revision-commit.test.mjs)

另复现了准备恢复期间的租约接管。原实现拒绝旧请求后仍预留 4,224 字节。修复后，服务端取消未开始写入的恢复上传，原件与当前修订保持完整。在限制为一个活动上传的测试账户中，接管的编辑器可以立即重新发起恢复并提交。空 CSV 的历史恢复也通过复验。[恢复服务](../../../apps/web/server/src/modules/revisions/service.ts) [空 CSV 回归](../../../apps/web/test/local-integration/files.test.mjs)

### PowerPoint 另存副本失败后的恢复

在同一产品构建上，Chromium 模拟副本内容上传返回 503。编辑器成功删除临时上传，工作区只保留原文件，草稿备注仍可读取。继续修改备注并再次另存后，工作区只有一份新副本，解包 PPTX 可读到最新备注，原件的修订号和字节保持一致。打印后另存的综合用例已增加失败时的请求阶段与 HTTP 状态记录，便于区分导出、上传和确认环节。此前综合用例的间歇失败原因仍待定位。[另存与恢复用例](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

从“个人文件”打开演示文稿，修改演讲者备注并另存为 `Board review.pptx`。Chromium 验证了原稿标签仍被选中时，工作区文件列表已出现副本。从列表重开副本可读到修改后的备注，下载的 PPTX 备注部件也含有同一文字。原稿的修订和字节保持一致。[工作区另存与重开回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

另测副本上传期间继续编辑的情形。Chromium 在备注框输入第一版，按 Ctrl+Shift+S 另存，挂起副本内容上传，再在原备注框输入第二版并按 Ctrl+S。释放上传后，观察到副本完成请求先于原件提交。解包两份 PPTX 并分别在 Web 编辑器重开，副本只含第一版，原件的新修订只含第二版，历史原件字节保持一致。[保存排队与重开回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

### Word 和 Excel 另存副本的确认与重开

在“个人文件”打开 DOCX，编辑正文并另存。Chromium 验证了原稿标签仍被选中时，文件列表已出现副本。点开副本可以读到刚输入的文字，原稿仍指向原修订。另在上传 DOCX 后模拟返回错误的 SHA-256 摘要，工作区仍只有原文件。重试后，解包副本可读到编辑后的正文和原有的自定义 XML 部件。[Word 另存与重开回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

在 CSV 草稿中修改单元格，另存到指定文件夹。测试在服务器完成保存后丢弃回执，随后分别在完成请求和修订读取中返回错误的摘要。三次完成请求使用同一上传地址。取得与本地草稿匹配的发布回执后，最后一次确认只需重读修订。目标文件夹中只有一个副本，下载的 CSV 包含修改后的单元格。随后另存为 XLSX，原稿标签仍被选中时，文件列表已显示工作簿副本。[CSV 与 XLSX 工作区回归](../../../apps/web/test/local-browser/workspace-print.test.mjs)

副本回执丢失时，关闭加密 Word 草稿或工作区中的 CSV 标签页会提示先确认副本。Chromium 验证了关闭尝试后仍可确认原上传。Word 确认完成后再次关闭，会按原稿仍有未保存编辑的状态询问是否保存；CSV 的原稿标签也保留选中。[Word 关闭与确认](../../../apps/web/test/native-docs/roundtrip.test.mjs) [CSV 工作区关闭与确认](../../../apps/web/test/local-browser/workspace-print.test.mjs)

加密 DOCX 和 XLSX 在服务器生成副本密文。Chromium 中模拟 DOCX 发布回执丢失、重试回执摘要错误，以及 XLSX 首次发布回执字节数错误，两种格式都能确认原上传，并用原密码打开包含草稿修改的副本。服务端另从存储读回 DOCX、XLSX 和 XLSM，核对准备上传时返回的摘要和大小。XLSM 解密后保留原宏部件。[Word 浏览器回归](../../../apps/web/test/native-docs/roundtrip.test.mjs) [Excel 浏览器回归](../../../apps/web/test/native-sheets/entry.test.mjs) [DOCX 存储核验](../../../apps/web/test/local-integration/files-protected-workbook.test.mjs) [XLSX 与 XLSM 存储核验](../../../apps/web/test/native-sheets/save-service.test.mjs)

### 其他定向复验

在提交 `b1496f9a6` 上，表格通过类型检查和 Vite 正式构建。Chromium 加载正式产物，从数据选项卡合并本地及工作区共五个文件，保存 XLSX 后重新读取新增的 11 张工作表。结果保留选定顺序、标签颜色、冻结的首行和前 27 列、关闭的网格线及隐藏行列的尺寸。ODS 和 OTS 通过 WASI 读取，导入的公式保留缓存值。两份工作区源文件的修订和字节均保持一致。[工作簿合并回归](../../../apps/web/test/local-browser/sheets-attachment-merge.test.mjs)

在提交 `b1496f9a6` 上，Chromium 使用 Node 22.23.5 和 Vite 正式构建的 PowerPoint 编辑器导出 PDF。旋转形状及其文字的链接区域落在预期坐标，点击后对应正确的可见目标页。用例还验证了导出失败后的重试下载。[旋转形状与文字链接回归](../../../apps/web/test/native-slides/image-export.test.mjs)

逐页导出图片时，定向测试为两页输出分别提供一张和三张图片。PowerPoint ZIP 在下载前报告数量不符，文件夹写入报告已保存页数，超出页数的图片没有写入。Chromium 另验证 PowerPoint 与 PDF 在第二页写入失败后可重试，得到完整的 PNG 和 JPEG。[数量异常回归](../../../apps/web/test/unit/page-image-count.test.mjs) [PowerPoint 导出](../../../apps/web/test/native-slides/image-export.test.mjs) [PDF 导出](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

从 `CON.Portfolio.pptx` 导出 PNG 或 JPEG，ZIP 与逐页图片名称使用 `_CON.Portfolio` 前缀。Chromium 在模拟文件夹选择器返回的浏览器目录中核对两个可见页的颜色及尺寸，并逐字节比较 ZIP 内图片与直接写入的文件。第二页写入失败时原有文件可读，重试后两页均完整。[图片导出回归](../../../apps/web/test/native-slides/image-export.test.mjs)

CSV 导出先清理前导句点，再按 UTF-8 字节数保留文件名和扩展名。Chromium 以包含 82 个汉字和一个表情的名称将 CSV 下载到磁盘，另通过模拟的文件选择器将 `CON.history.CSV` 写入浏览器文件系统，实际文件名为 `_CON.history.csv`。两条路径的内容均与活动工作表的预期字节一致。[CSV 下载与另存回归](../../../apps/web/test/local-browser/sheets-csv-export.test.mjs)

Chromium 将工作区的 `销售.xlsx` 改名后，从“本月数据”工作表导出 `销售修订.csv`，再用自选名称导出。两次下载的 UTF-8 字节一致，包含计算后的数值、引号及单元格内换行。重新导入 CSV 后可编辑并保存，源 XLSX 的修订和字节保持一致。[活动工作表 CSV 回归](../../../apps/web/test/local-browser/sheets-csv-export.test.mjs)

PowerPoint 第二个标签页接管编辑后，第一个标签页可下载带有未保存备注的 PPTX 草稿。Chromium 按包含 80 个汉字、一个表情及 `-draft.pptx` 后缀的 255 字节文件名写入磁盘并读取备注 XML，同时核对接管会话的备注、原件修订及原件字节。[双标签页草稿恢复](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

Word 的本地恢复草稿按 UTF-8 字节为 `-unsaved-draft.docx` 预留空间。Chromium 在加密文档的保存回执丢失后下载草稿。源文件名以 Windows 保留名 `CON.` 开头。浏览器建议的恢复文件名以 `_CON.` 开头，保留 75 个汉字和一个表情，连同后缀共 253 个 UTF-8 字节。测试用该名称写入磁盘，再用原密码解密，读回服务器修订中尚未包含的正文。[加密草稿回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

Word 工作区标签页改名后，“另存为”建议当前名称。Chromium 将 `Revised minutes.docx` 导出为 `Revised minutes.html` 并核对未保存的正文，再以自选名称保存 DOCX。副本的 `word/document.xml` 和工作区重开后的编辑器均包含该正文，原件保持原修订。[Word 副本与重开回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

PowerPoint 工作区标签页改名后，“另存为”使用新名称。Chromium 另取文件名保存带备注的副本，在工作区重开并核对备注，同时确认原件修订和字节保持一致。同一构建通过功能区尺寸、链接、动画、图表及下载重开综合用例。[副本与下载重开](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

Chromium 比较一页原件与两页对照 PDF，第 1 页差异可跳转，第 2 页的文字差异可读。交换新旧后，第 2 页的增删方向随之更新，跳转仍禁用。[页数不同的 PDF 比较](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

PDF 比较在读取工作区文件期间也可交换新旧方向。Chromium 暂停文件响应并交换方向，恢复读取后显示删除一行，再次交换显示新增一行。比较面板采用选中文件的最新名称，内容请求锁定到已确认的修订，比较期间没有发出写入请求。[工作区 PDF 比较回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

PDF 标签页改名后，从“PDF Converter”导出的 PNG 和 JPG 压缩包使用新名称，包内图片保留新名称和页码。Chromium 在包含中文及 emoji 的长文件名下核对了两种格式的三个图片文件名、旋转后尺寸和页面颜色。[逐页图片导出回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

Chromium 在工作区将 PDF 标签页改名为 `Revised report.pdf` 后，“另存为”使用新名称。未编辑的副本与原件字节一致，带页面旋转的副本在上传回执丢失后仍可确认。加密副本也随标签页改名：`Review draft.pdf` 建议保存为 `Review draft-protected.pdf`。[另存为回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs) [加密副本回归](../../../apps/web/test/local-browser/pdf-protected-copy.test.mjs)

Chromium 将 Excel 标签页中的 `Ledger.CSV` 和 `Ledger.XLSM` 改名后，下载分别得到 `Revised ledger.CSV` 和 `Macro ledger.XLSM`，内容与已保存修订逐字节一致。“另存副本”分别建议 `Revised ledger.xlsx` 和 `Macro ledger.xlsm`，保存的 XLSM 副本保留原 VBA 部件。[标签页改名与副本回归](../../../apps/web/test/local-browser/workspace-print.test.mjs)

Chromium 从 Excel 标签页的“下载已保存文件”取得 CSV 和 XLSM。修改 CSV 后、保存前，下载仍保留原分隔符与 `007`；保存并刷新后，下载内容与新修订逐字节一致。XLSM 下载保留大写扩展名，字节与含修改后单元格和原 VBA 部件的保存修订一致。[两种格式的下载回归](../../../apps/web/test/local-browser/workspace-print.test.mjs)

未启用原生 PDF 编辑器的工作区会提示从首页文件菜单下载原件。Chromium 从“个人文件”下载 PDF，核对请求携带保存修订、下载文件名与原始字节一致，工作区没有新增 PDF 页签。引用修订已过期时，入口先报告引用失效。[下载成品回归](../../../apps/web/test/local-browser/workspace-print.test.mjs) [引用版本回归](../../../apps/web/test/shell/workspace-entry-navigation.test.ts)

Word 只读预览保留 DOCX 中正文与注音的关联。Chromium 实测“银行”的拼音“yín háng”位于汉字上方，并保留中文语言标记。组件回归还核对了“東京”的两段日文读音和注音中的隐藏文字。[注音布局回归](../../../apps/web/test/local-browser/workspace-print.test.mjs)

Word 只读预览按正文文字的直接格式显示上下标。Chromium 打开含 H₂O 和 cm³ 的 DOCX，核对数字 2 位于下标、数字 3 位于上标，并测量两者的垂直位置。同一文件里的作废报价显示单删除线，上标数字 3 保留双删除线，修订中已删除的旧估算不会出现在正文。Chromium 检查实际文字装饰，组件回归覆盖 Transitional、Strict 和显式关闭删除线。Word 只读预览也保留表格跨行、跨列关系。Chromium 从 DOCX 打开跨两行两列的 Q4 total 单元格，核对 HTML 跨度，并测量从右向左排列表格时，Q4 total 位于右侧，左侧 Budget 和 الفعلي 两行仍对齐。英文和阿拉伯文单元格分别按各自文字方向显示。对于显式从右向左的段落，Chromium 核对了以数字开头的“2026 إجمالي”采用从右向左的方向，起始对齐落在右侧。组件回归另覆盖旧式横向合并、行首尾空列、修订内的行及嵌套表格。[浏览器布局回归](../../../apps/web/test/local-browser/workspace-print.test.mjs) [表格结构回归](../../../apps/web/test/shell/document-preview-retry.test.ts)

未启用原生 Word 编辑器时，Chromium 打开带修订和表格的 DOCX，预览中可见新增段落及单元格文字，已删除的旧值未出现。下载链接指向所打开的修订，原件字节一致。组件回归另覆盖两种 OOXML 命名空间、自定义正文部件路径、移入和移出文字、直接隐藏的文字及已删除表格行。[工作区浏览器回归](../../../apps/web/test/local-browser/workspace-print.test.mjs) [正文与修订用例](../../../apps/web/test/shell/document-preview-retry.test.ts)

Excel 只读预览可打开同时包含图表工作表和普通工作表的 XLSX。Chromium 在下载重试后按工作簿顺序读到图表系列 Revenue 在 2026 / Q1 和 2026 / Q2 的缓存金额 `$12.50`、`$7.50`，以及普通表的 AA100。分组类别轴按缓存索引匹配明细标签与最近的组起点。组件回归核对 Strict 格式的图表标题、跨年份的季度、顺序打乱的类别与缺失值。百分比显示为 `12.50%`，数据点可覆盖系列缓存格式，两种日期系统下的闰日均显示为 `2024-02-29`。该回归还验证外部图表关系不会触发下载。[工作区预览](../../../apps/web/test/local-browser/workspace-print.test.mjs) [图表缓存用例](../../../apps/web/test/shell/document-preview-retry.test.ts)

Excel 只读预览和 Web 编辑器按工作表读取普通视图的缩放比例。样本以页面布局视图保存，该视图为 75%，普通视图为 130%。Chromium 在公式和值两种显示模式下测得预览表格均按 130% 显示。组件回归另覆盖分页预览、缺省值、无效值及 10% 至 400% 的范围。[预览缩放实测](../../../apps/web/test/local-browser/workspace-print.test.mjs) [普通视图回归](../../../apps/web/test/shell/document-preview-retry.test.ts)

Excel 只读预览按可见列的原始位置读取工作表默认列宽和自定义列宽，以预览字体的数字宽度换算。样本隐藏 G 至 Z 列，A 和 AA 列分别设为 18 和 36 个字符宽。在从右向左排列且缩放为 130% 的工作表中，Chromium 测得 AA 与 A 的宽度比为 2（容差 0.02），公式和值两种模式均通过。[列宽实测](../../../apps/web/test/local-browser/workspace-print.test.mjs)

Excel 只读预览按工作簿顺序展示可见工作表，省略隐藏行列，保留原单元格坐标。Chromium 验证下载重试后标记为 `veryHidden` 的工作表、第 99 行和 G 至 Z 列均未显示，AA100 仍显示 27。在同一张从右向左的工作表上，Chromium 测得 A 列位于 AA 列右侧，AC100 的布尔文本仍按从左向右显示。关闭网格线后，AA100 的边框消失，行列标题仍可见。组件回归也验证了反向组合，即保留网格线并隐藏行列标题。相同的 B2 单元格在公式视图中显示 `=A2*2`，在值视图中显示文件保存的缓存值 `999`。组件回归另覆盖从隐藏行推导共享公式、绝对引用和无缓存公式。组件回归覆盖普通隐藏工作表、隐式行列坐标，以及前 200 行和列都隐藏时的 GS201。[工作区只读预览](../../../apps/web/test/local-browser/workspace-print.test.mjs) [可见范围与坐标](../../../apps/web/test/shell/document-preview-retry.test.ts)

Chromium 在浅色和深色主题下打开两页 PPTX，其中第二页使用单引号和布尔值 `show = 'false'` 标记隐藏。放映计数均为 `1 / 1`，下载的 PNG 和 JPEG 压缩包均只含第一页。引擎回归同时核对取消隐藏和重复设置时的 XML 属性。[浏览器放映与图片导出](../../../apps/web/test/native-slides/image-export.test.mjs) [引擎可见性测试](../../../packages/pptx-engine/tests/hidden-slide.test.ts)

Chromium 打开含粗体文字和手动换行的 PPTX，确认标题仍在同一段内换行，下载链接与原件字节对应同一修订。组件回归覆盖 Transitional 和 Strict 两种格式中的文字字段、空段落和表格单元格文字。[工作区只读预览回归](../../../apps/web/test/local-browser/workspace-print.test.mjs) [段落回归](../../../apps/web/test/shell/document-preview-retry.test.ts)

在未启用原生 Excel 编辑器的工作区中，打开第 3 行之后直接跳到第 100 行的工作簿。Chromium 模拟首次下载返回 503，重试后在第 100 行、AA 列读到 27，下载链接指向打开的修订，原件字节核对一致。另测知识库引用在重试前过期的情形：界面提示重新检索，未请求新修订内容，也未提供新修订的下载链接。[工作区只读预览回归](../../../apps/web/test/local-browser/workspace-print.test.mjs) [单元格坐标和引用回归](../../../apps/web/test/shell/document-preview-retry.test.ts)

Chromium 核对同一只读工作表的日期、百分比和自定义单位格式，分别显示 `1/1/2024`、`12.50%` 和 `1234.57 kg`。公式使用文件保存的缓存值。组件回归另测六位补零编号、两种日期系统、36 小时累计时长，以及通过工作簿关系定位的样式表。[只读工作区回归](../../../apps/web/test/local-browser/workspace-print.test.mjs) [数字格式回归](../../../apps/web/test/shell/document-preview-retry.test.ts)

同一工作簿的 AB100 包含两段富文本和拼音注音。Chromium 核对只读预览显示“北京 市”，保留第二段的前导空格，合并区域 AC100:AE102 显示布尔值 `TRUE`。即使工作表未显式存储第 101、102 行，浏览器仍显示至第 102 行和 AE 列，单元格横跨三列、纵跨三行。组件回归另核对跨隐藏行列的二维合并及相邻数值位置。组件回归对 Transitional 和 Strict 工作簿分别核对共享字符串索引、内联富文本、带转义换行的公式缓存及真假值。[预览回归](../../../apps/web/test/shell/document-preview-retry.test.ts) [浏览器读回](../../../apps/web/test/local-browser/workspace-print.test.mjs)

Chromium 在英文工作区打开 `pinned.pdf`，模拟编辑器入口第一次返回 503。错误提示显示文件名和英文重试按钮，点击后同一标签页成功打开 PDF。组件测试另行核对：编辑器启动前收到有效错误响应可以关闭；编辑器启动后重试需先通过其关闭检查；引用版本失效时提示重新检索。[工作区重试回归](../../../apps/web/test/local-browser/workspace-print.test.mjs) [加载状态回归](../../../apps/web/test/shell/document-loading.test.ts) [关闭检查回归](../../../apps/web/test/shell/document-frame.test.ts)

在英文工作区关闭已旋转页面的 PDF，提示显示当前文件名和英文保存选项。取消关闭后继续保存，读回工作区修订可见页面已旋转。固定标签页移到独立窗口、再移回工作区时，也按对应文件确认保存。组件测试核对中英文提示，也验证标签页更名后提示会使用新名称。[PDF 保存回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs) [标签页移动回归](../../../apps/web/test/local-browser/workspace-print.test.mjs) [关闭提示用例](../../../apps/web/test/shell/editor-close-lifecycle.test.ts)

Word 和 PowerPoint 的“重新生成”沿用上一条问题的技能和附件。Chromium 先发送带文件和技能的问题，再为下一条草稿选择另一项技能。点击重新生成后，模拟模型收到原问题和原技能正文，消息显示原附件名称，输入框内的草稿及其技能保留，文件修订号保持一致。[Word 和 PowerPoint 重新生成回归](../../../apps/web/test/local-browser/office-new-chat.test.mjs)

PDF 助手的失败消息可在用户另写草稿时重试。Chromium 中选中 “Selected text” 并提问，模拟连接失败后改选其他文字，再输入另一条问题。点击原消息的 Retry 后，模型请求和消息引用仍使用原选区，另一条问题留在输入框，PDF 修订号和原件字节保持一致。失败原因显示在对应问题旁。组件测试让两个不同问题先后失败，再重试第一条，第二条的问题、失败原因和草稿仍保留。另覆盖首次失败前已开始编辑、连续两次失败和原消息没有选区的情况。[PDF 浏览器回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs) [助手组件回归](../../../apps/web/test/shell/shared-editor-assistant.test.ts)

PDF 助手正在回复时也能为排队消息添加附件。Chromium 在第一条请求等待期间粘贴两个文本文件，按 Enter 排队，再输入下一条草稿。模拟模型调用网页实际提供的 `read_attachment`，按索引读到第二个文件的正文；下一条草稿保留，刷新后仍能查看排队消息所附空文件的名称和大小。[PDF 浏览器回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

Word、Excel 和 PowerPoint 助手处理上一条消息时，用户可附上文件和技能，按 Enter 将问题排队，再为下一条草稿选择另一项技能。Chromium 使用模拟模型响应检查三种编辑器：排队请求只包含入队时所选的技能正文，消息显示原附件名，输入框保留下一条草稿及其技能。Excel 另用 Node 工作簿引擎验证入队后从 A2:B3 改选 A1:B2，排队请求和消息引用均保留 A2:B3。[三格式排队消息回归](../../../apps/web/test/local-browser/office-new-chat.test.mjs)

Excel 助手发送失败后，点击失败消息的“重试”会沿用原消息的选区。Chromium 分别在选中 A2:B3 和无范围引用时发送消息，模拟连接失败，再改选 A1:B2 并重试。两次重试的模型请求分别保留 A2:B3 和无范围引用。另用带附件和技能的排队消息模拟失败，核对重试请求包含原问题、原选区和原技能正文，消息显示原附件和技能，下一条草稿及其所选技能保留。文件修订号保持一致。[Excel 选区重试回归](../../../apps/web/test/local-browser/office-new-chat.test.mjs)

Word、Excel 和 PowerPoint 的文件聊天记录可恢复发送消息时的选区。Chromium 分别选中 Word 正文、Excel 的 A2:B3 和幻灯片上的圆角矩形，发送消息后逐项核对服务器记录，以及刷新前后用户消息上的引用。Word 保留选区标签和文字摘录，Excel 与 PowerPoint 保留范围或对象标签。三个文件的修订号均保持一致。[三格式聊天记录回归](../../../apps/web/test/local-browser/office-new-chat.test.mjs)

PowerPoint 演示者视图按 PPTX 保存的页面时长翻页，观众窗口同步。Chromium 用两份三页文稿核对：启用计时的文稿在第二页仍有点击动画时按时进入第三页，并在末页计时结束后显示放映结束；手动返回第一页后保持停留。关闭计时的文稿在普通放映和演示者视图中均等待手动操作，原有页面时长和文件修订均保留。[定时放映与观众窗口回归](../../../apps/web/test/native-slides/image-export.test.mjs)

PowerPoint 演示者视图和观众窗口按 PPTX 的旁白标记隐藏录音图标。Chromium 将录制旁白和名为 Narration 的普通音频保存到同一页，重开后从观众窗口翻到该页。两边均只显示普通音频的按钮；演示者预览静音，观众窗口的旁白播放时间实际递增。回到上一页后，音频元素移除。共享渲染测试还检查了平滑切换的起始页与目标页。[双窗口播放回归](../../../apps/web/test/native-slides/image-export.test.mjs) [平滑切换回归](../../../apps/slides/tests/audience-view.test.ts)

PowerPoint 网页版从缩略图间隙的右键菜单新建幻灯片时，选中插入位置的新页。Chromium 在单页文稿的第一页之前插入，撤销、重做后又在两页之间和末尾插入。保存的 PPTX 经独立原生会话与网页重开核对，原页文字仍在第三页，其余三页为空白。另以只有自定义标题版式和空白版式的文稿复验摘要缩放：摘要页排在最前，缩略图指向第 2、4 页，原分节标识、名称和成员以及历史原件均保留。[缩略图右键与自定义版式复验](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

PowerPoint 放映按页读取形状链接和文字链接。Chromium 延迟摘要页的文字链接响应时，点击放映背景仍停留在第一页；放行本页响应并继续延迟第二页响应后，第一页即可展示，首次点击摘要缩略图跳到第四页。另复验了旋转形状的点击范围、入场动画前后的链接可用性和定时翻页。[摘要缩放与延迟读取](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [放映交互回归](../../../apps/web/test/native-slides/image-export.test.mjs)

PowerPoint 网页版在只有空白版式的文稿中插入摘要缩放，会把“标题和内容”版式写入 PPTX。Chromium 选择原第 1、3 页，复验一次撤销和重做后保存。重开后的摘要页位于最前，原三页顺序保留，摘要分节及两个目标分节的成员正确；两张缩略图链接到新的第 2、4 页，放映中点击第二张可到达第 4 页。工作区保留的原件按字节核对一致。独立原生会话验证了预演和失败事务均保持原版式，成功更换版式并插页时，两页共用同一个版式部件。[摘要缩放浏览器回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [版式事务回归](../../../apps/web/test/native-slides/session-host.test.mjs)

在 PowerPoint 网页版插入两张幻灯片缩放缩略图后，Chromium 复验了一次撤销和重做，再保存并重开。按 1280×720 画布换算，PPTX 中两张缩略图均为 320×180，左上角分别为 (472, 262) 和 (488, 278)，与 PC 默认布局一致。缩略图图像、对象名和链接与各自目标页匹配。在放映模式点击重叠处，跳到上层缩略图指向的第三页。历史原件经字节比对一致。节缩放与摘要缩放另有布局测试，覆盖 960 像素预览下的缩略图位置和大小。[浏览器保存与放映回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [缩放布局回归](../../../apps/slides/tests/insert-defaults.test.ts)

PowerPoint 网页版通过“插入”添加的幻灯片编号和日期会写成 PPTX 动态字段。Chromium 插入这两个字段和白色填充、橙色轮廓的艺术字，将艺术字改为 Headline，再复制整页、保存并重开。两页 XML 均包含带标识符的 `slidenum`、`datetime1` 字段和日期缓存，重开的两张幻灯片分别显示 1 和 2。艺术字在编辑框中显示橙色轮廓，保存的文字填充为 `FFFFFF`，轮廓为 `ED7D31`、1.5 磅。工作区原修订经字节核对。[功能区插入与复制回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [原生会话校验](../../../apps/web/test/native-slides/session-host.test.mjs)

PowerPoint 网页版按桌面插入坐标保存对象。Chromium 在宽屏幻灯片上通过“插入”功能区添加公式、簇状柱形图、两行三列表格和拖绘文本框。保存包中公式框为居中的 1 英寸方框，图表和表格的宽度均约为页面的三分之二，表格顶部位于页高的 10.5%。文本框从页宽 20%、页高 70% 处起笔，拖至页宽 55%。核对 PPTX 中的坐标与尺寸后重开，四个对象的位置和宽度均与成品记录一致。另在 4∶3 和 16∶9 页面验证了缩小预览后的公式和图表默认布局。[浏览器保存与重开](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [默认插入尺寸](../../../apps/slides/tests/insert-defaults.test.ts)

网页与 PC 共用 PowerPoint 文本自动适应的回写逻辑。Chromium 在画布上将右对齐、不换行的标题改为 “Net sales”，文本框宽高随内容缩小，保存的右边缘坐标与原文件精确一致，重开后的边界与保存前相同。原生会话另验证了九行标题自动增高、固定文本框写入缩字比例，以及编辑后在同批移动页面、撤销和重做。另一页的 XML 与历史原件均经核对。PC 主进程用例复验了右对齐标题缩短后的右边缘、保存和撤销。[桌面编辑回归](../../../apps/slides/tests/slide-lifecycle-dirty.test.ts) [画布编辑与保存重开回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [自动适应事务回归](../../../apps/web/test/native-slides/session-host.test.mjs)

在 Web PowerPoint 的“段落”面板连续增减缩进，文本框保持选中，画布立即切换列表级别对应的项目符号、字号和左边距。Chromium 验证了从一级圆点切到二级短横线、保存重开、在文本编辑框内按 Shift+Tab 回到一级，成品 XML 继续从列表样式继承边距。原生会话还覆盖组合内的文本、同批移页、撤销和重做，单独设置字号的文字保留原值。PC 主进程用同一选区连续调整两次并撤销。[浏览器缩进回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [组合文本回归](../../../apps/web/test/native-slides/session-host.test.mjs) [PC 选区回归](../../../apps/slides/tests/slide-lifecycle-dirty.test.ts)

PowerPoint 网页版在文本框中使用“开始 → 段落 → 图片”时，可以将本地图片用作当前段落的项目符号。Chromium 在三段正文的中间一段选择超过 256 KiB 的 4∶1 PNG，换成 1∶4 窄图，再换回宽图。窄图沿用段落悬挂缩进，宽图为首行正文留出完整图宽。宽图即时预览和重开后的编辑框分别与幻灯片画布布局相比，图宽、图高及首行占位的差值均小于 0.1 像素。保存后按该段的图片关系读取 PPTX 媒体部件，逐字节核对了原图。重开后修改该段文字并再次保存、重开，图片仍随该段显示，两侧均为普通段落。工作区原 PPTX 修订的字节也已核对。[浏览器选择图片与保存重开](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [媒体校验与成品检查](../../../apps/web/test/native-slides/session-host.test.mjs)

PowerPoint 文本框编辑时可用“开始 → 段落”分别设置各段的项目符号。Chromium 在三段正文中依次给前两段选择空心圆和对勾。保存的 PPTX 将第一段记录为 Courier New 的 `o`、第二段记录为 Wingdings 的 `ü`，第三段保持普通正文。重开后核对了排版使用的字体、对应的符号编码和原修订的字节。横排和竖排的专项回归还验证了符号可单独使用 Courier New 和 75% 字号。[浏览器保存与重开](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [文本布局](../../../packages/pptx-render/tests/text-layout.test.ts)

PowerPoint 文本框通过“开始”菜单或 Ctrl+V 粘贴网页列表时，可保留项目符号、编号和嵌套层级。Chromium 用起始编号为 3 的大写字母列表复验两种入口。在列表前粘贴网页二级标题和块引用后，保存的 PPTX 中两段文字各自独立，标题仍为粗体且字号大于 20 磅的正文。其后的三个列表段落中，首尾为大写字母自动编号，中间的子项为一级缩进的项目符号。重开时外层显示 C、D，随后修改子项并再次保存、重开，另外两项的文字保留。原 PPTX 修订的字节已核对。[浏览器保存与重开](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [文本段落提取](../../../apps/slides/tests/edit-fidelity.test.ts) [编号字段校验](../../../apps/web/test/native-slides/session-host.test.mjs)

PowerPoint 文本框从剪贴板接收 HTML 表格时，每行保存为一个段落，列之间用制表符分隔。Chromium 通过“开始”菜单和 Ctrl+V 粘贴含两层合并表头的 HTML 表格，并从保存的 PPTX 核对列位置。第一行“Quarters”横跨两列，“Total”保留在第四列；“Region”纵跨两行，第二行的“Q1”保留在第二列。数据行中间的空单元格和末列斜体数字也能读回。[表格粘贴与保存](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

PowerPoint 文本框通过右键菜单粘贴旧式 HTML 字体时，保留字体、字号和颜色。Chromium 用同一段文字分别执行 Ctrl+V 和右键粘贴，检查两种方式都显示 24 像素的蓝色 Courier New 粗体。保存后的 PPTX 将该文字记录为 18 磅、颜色 `1268A3`，相邻文字的斜体和超链接也保留。重开后复核字体、颜色和字号，并核对工作区原修订的字节。[浏览器粘贴、保存与重开](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

Excel 网页版可分别刷新工作簿中的外链。Chromium 在 Node 读取、Rust 计算的混合部署中，用同一份 XLSX 引用正常、密码保护和缺失样式部件的三个来源。点击“更新值”后，仅引用正常来源的 `G3` 从 84 更新为 37，引用受保护来源的 `I3` 保留 96，同时引用正常和损坏来源的 `J3` 保留 109。保存后核对了公式、缓存和外链目标，重开后三格仍显示 37、96 和 109。Rust 回归还验证了替换损坏来源后可重新计算混合公式。服务端按源修订检查保护状态，跳过加密文件的内容读取，普通和加密目标工作簿均复验了访问控制。[浏览器保存与重开](../../../apps/web/test/local-browser/sheets-external-links.test.mjs) [计算引擎回归](../../../apps/sheets/native/xlsx-engine/src/external_links.rs) [源修订读取与访问控制](../../../apps/web/test/native-sheets/service.test.mjs)

Excel 网页版导出当前工作表时可选择“下载 CSV”或“另存为 CSV…”。Chromium 用真实文件句柄代替系统选择窗口，将未保存的数值 `21.25` 和公式结果 `42.5` 写入选定的 CSV。取消选择和模拟磁盘写满后，已有 CSV 的内容均保留。重试成功后，文件包含 UTF-8 BOM，全部字节与下载版本一致；源工作簿的修订和字节也已核对。[CSV 写入与失败重试回归](../../../apps/web/test/native-sheets/save-download-roundtrip.test.mjs)

PDF 网页版可从“PDF 转换器”把 PNG 或 JPEG 逐页写入所选文件夹，沿用桌面端的页码命名，例如 `Quarterly-p2.png`。Chromium 用真实目录句柄代替系统选择窗口。取消时，待保存的旋转仍在草稿中；确认后，第一页按旋转后的尺寸导出。第二页模拟磁盘写满时显示文件名和已完成的页数，原有文件内容保留。重试后，两种格式的页尺寸和颜色均已核对。无目录选择器时，另以含 A0 页的 PDF 验证 ZIP 下载。[PDF 文件夹与 ZIP 导出回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

Word 网页版可从“文件”或“转换”菜单将每页 PNG 保存到所选文件夹。Chromium 自动化用真实浏览器目录句柄代替系统选择窗口。带未保存文字的纵向页和带内嵌字体及图片的横向页分别导出为 1632 × 2112 和 2112 × 1632 像素，与 ZIP 中的对应页逐字节一致。第二页模拟磁盘写满时，状态栏显示已保存 1 / 2、失败文件名和原因，已有第二页文件保留。重试写出两页，也验证了取消选择和无目录选择器时的 ZIP 下载。[Word 页图导出回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

PowerPoint 网页版可以将可见幻灯片按顺序写入所选文件夹，每次写完一页再渲染下一页。Chromium 用真实目录句柄代替系统选择窗口，将含红、绿、蓝三页的演示文稿分别导出 PNG 和 JPEG；隐藏的绿色页未写出，红色和蓝色两页的文件名、两倍分辨率和像素均已核对。模拟第二页写入失败时显示已完成 1 / 2，原有第二页文件保留，重试后两页均可读取。原工作区修订和 ZIP 下载另作复验。[文件夹写入、失败重试及 ZIP 下载](../../../apps/web/test/native-slides/image-export.test.mjs)

PowerPoint 的 MP4 导出对话框可在支持文件选择器的浏览器中“另存为”，编码时分块写入用户选定的文件。Chromium 自动化用真实浏览器文件句柄替代系统选择窗口，导出并播放 720p 视频。取消覆盖后，已有 MP4 的 SHA-256 一致。另一次导出追加 MP4 空闲空间块，持续写到 129 MiB 后回写块头，文件大小、块长度和播放时长均已核对。普通浏览器下载仍有 128 MiB 内存上限。[浏览器视频保存与播放回归](../../../apps/web/test/native-slides/image-export.test.mjs) [分块写入与取消回归](../../../apps/web/test/shell/slides-browser-video.test.ts)

Excel 网页版通过“页面布局 → 打印区域 → 设置打印区域”保存整行和整列。Chromium 在同一工作簿中先选 B 列、再选第 1 行，分别验证了“打印选定区域”、保存后的工作簿定义名称（`$B:$B` 和 `$1:$1`），以及重新打开后的活动工作表预览。两次预览均排除了位于 A8 的区域外标记，初始修订的字节与导入时一致。[浏览器保存与重开回归](../../../apps/web/test/native-sheets/entry.test.mjs) [混合选区回归](../../../apps/sheets/tests/print-workbook-readiness.test.ts)

Excel 网页版按 XLSX 保存的顺序打印整列、整行和单元格区域。Chromium 导入一份指定 `B:B`、第 4 行和 `E6` 的工作簿，打印预览和生成的三页 PDF 均按页核对了文本。交叉单元格 `B4` 出现在前两页，区域外的 `A1` 在三页中都没有出现。打印后复核了源 XLSX 的修订和字节。[浏览器打印与 PDF 回归](../../../apps/web/test/native-sheets/entry.test.mjs) [打印范围与分页回归](../../../apps/sheets/tests/print-settings.test.ts)

PowerPoint 从名称超过 180 个字符、末尾为 `.pdf.pptx` 的文稿直接导出 PDF 时，下载名保留两段 `.pdf`。Chromium 读取直接导出和可搜索打印生成的两份 PDF，核对了包含中文、emoji 和 `&` 的完整文档标题、可选文字与可见页之间的链接。工作区另存副本使用选定的长名称，首次保存回执丢失后确认原上传，重开的 PDF 标题仍与副本名一致，原 PPTX 历史修订逐字节保留。[浏览器导出和打印回归](../../../apps/web/test/native-slides/image-export.test.mjs) [工作区另存与重开](../../../apps/web/test/local-browser/workspace-print.test.mjs) [桌面导出标题回归](../../../apps/slides/tests/pdf-export.test.ts)

PDF 页图沿用桌面端的原页码，例如第 12 页为 `报告-p12.jpg`。桌面回归按第 12、7 页的顺序写入并读回了各自的文件。Chromium 将一份文件名长 255 个 UTF-8 字节的三页 PDF 旋转后分别导出 PNG 和 JPG，两个 ZIP 及包内六张图片均按实际文件名写入磁盘。核对了旋转后的 A0 页尺寸、第二页颜色和超大页输出尺寸，并逐字节检查了历史 PDF。`comparison.v2..pdf` 导出的第一页保留了原名末尾的点，文件名为 `comparison.v2.-p1.png`。[桌面导出回归](../../../apps/pdf/tests/export-images.test.ts) [浏览器下载与重开回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

Word 从工作区 XLSX 合并两条同名收件人记录。姓名由富文本片段 `L` 和 `ee` 组成，另带日文注音 `リー`。Chromium 下载的 ZIP 中有 `Lee.docx` 和 `Lee-2.docx`，两份正文均含姓名和各自的收件人代码，未混入注音。组件用带前缀和默认命名空间的工作表另行核对了中文姓名、空白行、保留的空格及扩展节点。[Word 邮件合并成品](../../../apps/web/test/native-docs/roundtrip.test.mjs) [收件人名单读取](../../../packages/xlsx-gateway/tests/read-sheet-rows.test.ts)

同一名单使用 1904 日期系统，日期列通过带命名空间前缀的单元格样式指定日期格式。两个序列值分别为 `43889` 和 `43890`。Chromium 从 Web Word 下载合并结果，再保存到工作区。逐份解包核对两组 DOCX，收件人代码分别对应 `2024-02-29` 和 `2024-03-01`。名单的工时列采用累计小时格式 `[h]:mm:ss`，在下载与工作区的信件中分别读到 `36:00:00` 和 `54:00:00`。预约列只显示时刻，其数值含有完整天数；两种输出中分别读到 `18:00:00` 和 `00:00:00`，未带出日期 `1904-01-02`。另用本地工作簿生成信件，1904 日期系统的序列值 `0.5` 在正文中为 `1904-01-01 12:00:00`；1900 日期系统的 `60.5` 保留 Excel 兼容的虚构闰日 `1900-02-29 12:00:00`。读取回归另测带命名空间前缀的工作簿属性，并确认注释和扩展节点中的日期设置不会改变结果。[邮件合并成品](../../../apps/web/test/native-docs/roundtrip.test.mjs) [日期系统回归](../../../packages/xlsx-gateway/tests/read-sheet-rows.test.ts)

Chromium 从本地 XLSX 生成并下载合并信件。使用内置日期时间格式 77 和 1904 日期系统时，信件正文为 `1904-01-01 12:00:00`。只显示分秒的内置格式 45 使用数值 `45930.75`，信件写入时刻 `18:00:00`。修复前，读取器分别返回原始序列值和带日期的时间。网关用例还覆盖其他区域内置日期格式、分秒格式及普通数值对照。[邮件合并成品](../../../apps/web/test/native-docs/roundtrip.test.mjs) [工作簿格式回归](../../../packages/xlsx-gateway/tests/read-sheet-rows.test.ts)

Word 邮件合并中，第一封信封已保存但回执丢失，确认原上传后第二封的内容上传又返回 503。Chromium 显示两份文档中已保存一份。此时修改模板并继续，目标文件夹只新增第二封，两封的收件人代码和正文均来自原批次。另一次按收件人分别保存时，在相同的中断位置停止，已完成的第一份保留，随后可用修改后的模板生成标签。[浏览器邮件合并回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

Word 邮件合并将两条同名收件人记录保存到已有 `lEe.docx` 的工作区文件夹时，Chromium 生成了 `Lee-2.docx` 和 `Lee-3.docx`。根目录已有的 `Lee-3.docx` 不占用目标文件夹的编号。首次保存回执丢失后，重试确认了原上传，已有文档的修订和字节均保留。逐份读取 DOCX 核对了两条收件人代码。下载 ZIP 使用包内编号，两条记录分别保存在 `Lee.docx` 和 `Lee-2.docx`。另用以 `CON.` 开头、包含中文和表情的模板名导出，按浏览器建议的 254 字节文件名将 ZIP 写入磁盘。解包后，两个同名收件人的 `_NUL.team.docx` 和 `_NUL.team-2.docx` 分别含有各自的收件人代码。另一组收件人姓名分别使用预组字符和组合重音表示 José，已有一份姓名自带 -2。ZIP 为后一封同名信选择 -3，按 NFC 文件名逐一解包后可读回五封信各自的收件人代码。[浏览器邮件合并回归](../../../apps/web/test/native-docs/roundtrip.test.mjs) [桌面端文件命名回归](../../../apps/docs/tests/merge-output.test.ts)

Word「另存为」可保留包含中文和 emoji 的长文件名。Chromium 从未保存的草稿导出 HTML、纯 Markdown 和 PDF，核对了下载名称、PDF 标题元数据和导出正文。带图 Markdown 分别按 ZIP 文件名、正文文件名和图片目录的 UTF-8 长度预留后缀；在磁盘上解压后，正文内的相对链接可读回与原图逐字节一致的 GIF。工作区原修订及其内容保持一致。[浏览器下载与解压回归](../../../apps/web/test/native-docs/roundtrip.test.mjs) [Markdown 媒体与命名回归](../../../apps/web/test/unit/docs-markdown-export.test.mjs)

PPTX 正文使用全角名称 `ＭＳ Ｐゴシック`、内嵌字体声明使用 `MS Pゴシック` 时，Web 按桌面规则匹配字体。Chromium 中样本文字的排版宽度与内嵌字形实测宽度 129.6 像素相差不到 1 像素。放映窗口加载同一字体，PDF 保留可提取文字，修改备注后保存仍保留原始全角名称和字体字节。另一份文件给这两个名称分别嵌入不同字体，下载的 PDF 第一页使用 Liberation Serif，第二页使用 Liberation Mono。[桌面与 Web 度量](../../../apps/slides/tests/system-fonts.test.ts) [浏览器保存、放映与 PDF 回归](../../../apps/web/test/native-slides/image-export.test.mjs)

两页 PPTX 共用同一份内嵌字体时，Chromium 在第一页输入字体缺少的字符并保存。第二页仍能用原字体排版，重开后的文字宽度一致。随后在第二页输入粗斜体符号 `‖`，该符号只有内嵌粗体字形支持。再次保存、重开后，两份字体数据均逐字节保留。下载的 PDF 中，正文使用 Liberation Mono，符号使用 Liberation Serif Bold，历史 PPTX 原件逐字节一致。[浏览器与 PDF 回归](../../../apps/web/test/native-slides/image-export.test.mjs) [关系及字体子集回归](../../../packages/pptx-engine/tests/embedded-fonts.test.ts)

PPTX 内嵌 Liberation Sans 时，18 磅文字 `AVATAR To Wa` 启用字距调整后，桌面版和 Web 的测量宽度均为 162.26 像素，关闭后均为 173.37 像素。Chromium 在 167 像素宽的文本框中分别显示一行和两行，直接下载的 PDF 保留可提取文字及对应换行。修改备注、保存并重开后，换行和内嵌字体字节均保留，历史原件逐字节一致。[桌面度量对照](../../../apps/slides/tests/system-fonts.test.ts) [浏览器与 PDF 回归](../../../apps/web/test/native-slides/image-export.test.mjs)

Chromium 在纯 Node 部署中将 XLSX 外链改为工作区内同名 XLSM 文件的指定修订。取消选择时没有新增修订，确认换源后 G3 的外部公式与缓存值 84 均保留。混合部署中，输入密码打开工作簿后可将 G3 刷新为 37。解密新修订后核对了公式与缓存，再次输入密码重开仍显示 37，原修订的密文逐字节一致。服务测试另验证了刷新期间重新锁定工作簿会拒绝返回计算结果。[浏览器保存与重开](../../../apps/web/test/local-browser/sheets-external-links.test.mjs) [解锁与权限回归](../../../apps/web/test/native-sheets/service.test.mjs)

未嵌入 Calibri 的 PPTX 使用桌面版随附的 Carlito 字体排版。原生测试核对了四种样式在桌面和 Web 的字宽、字距调整和行高。Chromium 的四页样本中，窄字母在 82 像素宽的文本框内保持一行，宽字母在 254 像素宽的文本框内分成两行。下载的 PDF 保留相同的行数、可搜索文字和每页对应的 Carlito 字体子集。编辑后保存的文本仍声明 Calibri，历史原件逐字节一致。[桌面与 Web 度量对照](../../../apps/slides/tests/system-fonts.test.ts) [浏览器和 PDF 回归](../../../apps/web/test/native-slides/image-export.test.mjs)

PPTX 仅嵌入粗体字形时，Web 与桌面端共用字形选择顺序。Chromium 分别打开仅含常规和仅含粗体的样本，核对常规文字的排版宽度与内嵌字形的浏览器实测宽度，差值均小于 1 像素。直接导出的 PDF 可提取样本文字，字体资源中包含相应的 Liberation Mono 子集。保存备注后重开仍能加载内嵌字体，历史原件逐字节一致。[内嵌字体与 PDF 回归](../../../apps/web/test/native-slides/image-export.test.mjs)

Chromium 在文本框和表格单元格的写入尚未完成时，从文件菜单导出 PPTX 的 PNG 和 PDF。下载的 PNG 与编辑完成后再次导出的图像逐像素一致，PDF 中可提取刚输入的标题和单元格文字。另验证了写入返回 503 时视频导出停止、单元格草稿保留，随后成功导出 PDF。源文件历史修订的字节保持一致。[画布编辑与导出成品回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

Chromium 在 PowerPoint 文本框和表格单元格中输入新文字后直接按 Ctrl+P。延迟写入时，工作区和文件菜单的打印命令均等到编辑成功才打开预览，同一次修改只写入一次。逐像素核对了预览、实际打印图像和重开预览的结果。文本写入返回 503 时草稿保留，重试后可打印；工作区原修订字节保持一致。[画布编辑与打印回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

Chromium 验证了整页幻灯片和讲义打印：备注服务返回 503 时仍可预览两张幻灯片并按每页两张生成讲义，备注读取尚未完成时也可切回讲义。重新选择备注页后可读取恢复的备注。在正在编辑的备注框内按 Ctrl+P，即使备注写入尚未完成，当前页的预览和实际打印内容均包含草稿文字；工作区原修订字节保持一致。[PowerPoint 打印布局与草稿回归](../../../apps/web/test/native-slides/image-export.test.mjs)

PowerPoint 中单独选取已命名的文本框，通过右键菜单“另存为图片”可使用对象名。Chromium 将名称为 `CON.` 加 100 个“图”的文本框导出为透明 PNG，建议名为 `_CON.` 加 82 个“图”和 `.png`。用该名称写入磁盘后验证了文件像素的透明度。另从文件菜单导出 MP4，含 Windows 保留名前缀和 200 个拉丁字母的演示文稿名在下载时加上保护前缀，字母完整保留，视频可播放。[导出成品回归](../../../apps/web/test/native-slides/image-export.test.mjs)

Chromium 在备注的粗体超链接中间按 Enter，保存并重开，再用 Backspace 合并两段。两个修订中的文字片段均指向原链接，PPTX 的链接关系部件逐字节一致，原修订和拆段修订可独立读回。拆段或并段后继续输入、再一次性保存时，也核对了新文字的粗体、链接目标及历史修订。引擎另验证了同时拆分并修改多个备注段落时的段落对齐、日期字段和原有软换行。[备注键盘与保存回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [备注 XML 回归](../../../packages/pptx-engine/tests/speaker-notes.test.ts)

Chromium 在演讲者备注中修改粗体文字并保存。逐字节比对 PPTX 备注部件，只有该处文字发生变化，软换行和下一行的斜体均保留。历史修订仍可读回原件，刷新页面后可见新文字。引擎回归另覆盖同页段落的插入、删除、对齐、列表样式和日期字段。[浏览器保存与重开](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [备注部件回归](../../../packages/pptx-engine/tests/speaker-notes.test.ts)

Chromium 在带粗体的演讲者备注中剪切一个词，再撤销到原文。保存按钮恢复禁用，切换幻灯片没有发送备注写入请求。只修改第二页并保存后，下载的 PPTX 保留了第一页备注部件的原始字节，重开可读到第二页的新备注。另验证了写入期间改回原文、首读延迟时主动清空，以及保存后收到较早的读取结果，最终写入均保留了最后一次编辑。[备注撤销和读写时序回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

Chromium 从 Web PowerPoint 的“开始”功能区复制、剪切和替换了文本框中的一个词，验证撤销及保存重开后仍只有原文本框。编辑表格单元格时切换到“开始”，文字选区得以保留；退出文字编辑后可复制和粘贴整张可编辑表格，一次撤销恢复原表。另从缩略图中选中第 2、4 页，复制、剪切和粘贴后核对页序、撤销重做及保存重开的结果。全选幻灯片时可复制，剪切按钮禁用。[功能区剪贴板浏览器回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

Chromium 在 Web PowerPoint 文本框内通过右键菜单复制和剪切选中的文字，核对了系统剪贴板，并用一次撤销恢复剪切内容。粘贴含粗体、斜体和超链接的文字后，下载的 PPTX 保留了对应的文本格式与链接关系，历史原件字节未变，重开可继续编辑。另验证了纯文本粘贴及撤销、移动光标后丢弃延迟返回的粘贴，以及浏览器拒绝读取剪贴板时给出键盘快捷键提示。[文本剪贴板浏览器回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

在 Web PowerPoint 的“编辑顶点”模式下，Chromium 拖动绿色矩形的顶点，确认松手前轮廓已移开并露出白色背景。按 Esc 恢复原轮廓，再次拖动并松手只产生一次编辑。撤销、重做和保存重开后的像素符合预期，PPTX 中的起点坐标与松手时提交的坐标一致。拖动导入曲线的单个贝塞尔控制点时，端点和另一控制点保持原位。撤销会恢复原路径；重做、保存并重新打开 PPTX 后，读回的完整曲线路径与重做后相同，原修订字节也保持一致。渲染测试还核对了三维形状在拖动时与提交后的轮廓和光照。[浏览器顶点与控制点回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [三维路径渲染回归](../../../packages/pptx-render/tests/build-slide.test.ts)

在 Web PowerPoint 中拖动圆角矩形的黄色调整手柄，Chromium 在松开鼠标前取样，确认边角已经从绿色变为白色。按 Escape 后边角恢复原色，撤销与重做记录保留。松开鼠标只提交一次形状调整；撤销、重做、保存和重开后，像素及 PPTX 的圆角参数均与预期相符。渲染层还对比了圆角矩形、三角形和圆弧在平面和三维光照下的预览与成品。[浏览器手柄回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [预设几何渲染回归](../../../packages/pptx-render/tests/build-slide.test.ts)

Chromium 在两节各 100 页的 PowerPoint 中，选中除第 1、101 页以外的 198 页，拖到最前面。活动页从原第 200 页移至第 198 页，选区保持连续；第一节变为 199 页，第二节保留原第 101 页。一次撤销恢复原页序和分节，重做后保存。独立原生会话和 Web 重开均核对了全部 200 页及分节归属，历史修订的原件字节保持一致。[跨分节拖动浏览器回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

在 200 页的 Web PowerPoint 演示文稿中，全选缩略图后按 Delete 保留第 1 页，一次撤销恢复全部 200 页。通过缩略图菜单删除非连续选中的 197 页后，原第 1、9、200 页保留，原第 200 页成为当前页。Chromium 验证了撤销、重做、保存后 PPTX 内的三个幻灯片部件、重开后的标题顺序及原修订字节。[多页删除浏览器回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

在 Web PowerPoint 中选中第 2、5、7 页并复制，副本按原顺序落在第 8–10 页，三页均被选中，第 8 页成为当前页。Chromium 还验证了一次复制全部 100 页，超过 200 页上限的下一次复制被拒绝后，仍可一步撤销、重做上一次复制。服务端返回的副本标识与最终页码逐一对应。按返回的标识修改第 150 页的备注后，保存重开可读回新备注，原第 50 页的备注仍为空。全部 200 个标题及历史原件字节均经核对。同一事务内复制又删除的页面只保留操作记录，返回的新增页和变更页列表均为空。[复制事务回归](../../../apps/web/test/native-slides/service.test.mjs) [多页复制浏览器回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

在 200 页的 Web PowerPoint 中，Chromium 用缩略图菜单隐藏第 1、3 页，撤销并重做，然后一次隐藏前 199 页，再取消隐藏第 1、3 页。保存后逐页核对 PPTX 的隐藏属性与标题，重开核对缩略图及页序；历史修订的原件字节保持一致。[多页隐藏浏览器回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

PowerPoint 的查找替换面板使用原生引擎返回的替换次数和受影响页码。Chromium 在两页上区分大小写替换三处，撤销后只替换当前匹配，再关闭大小写匹配替换剩余三处。用例核对了面板计数、单次替换的目标页、保存后的两页 XML、重开后的文字及历史修订原件。[查找替换浏览器回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

在 Web PowerPoint 功能区全选同一页上的 205 个文本对象和一张图片，点击加粗、右对齐。Chromium 核对全部 205 个对象的字重和水平位置，每个命令都能一步撤销、重做。保存后的 PPTX 中，这些对象均含粗体与右对齐属性；第二页 XML 和历史原件字节保持一致，重开仍能读回全部粗体。相同格式的整页选区沿用 256 KiB 请求上限。[多选格式浏览器回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

四个原生 Web 编辑器的显式文件下载使用 `download=1`，让请求在传输槽位繁忙时短暂排队。预览和编辑器后台读取沿用现有并发限制。签名样本验收会从文件菜单下载指定修订，并与保存原件逐字节比对。[传输队列集成测试](../../../apps/web/test/local-integration/files.test.mjs) [OOXML 签名原件](../../../apps/web/test/local-browser/native-office-signature.test.mjs) [PDF 签名原件](../../../apps/web/test/local-browser/native-pdf-protection.test.mjs)

候选 `731e5a8d` 的原生 Web 编辑器按 F01–F04 定向复验。DOCX 下载字节和修订相同，重开保留段落、表格、样式和批注锚点。XLSX 浅色、深色两条路径均保留原公式、日期、百分比与单位，下载成品含 `B2=A2*2` 的缓存 `42.5`、原生图表数据和原有绘图部件。XLSX 首轮浅色用例在画布已出现但工作簿还未就绪时检查过早，调整为等待明确的就绪事件后，两条路径均通过。PPTX 下载和重开保留可编辑形状、颜色、链接、动画及图表。PDF 定向复验检查页旋转、重排后的表单、原文编辑与批注、原件字节，以及丢失保存响应后恢复同一修订。 组合用例的末段图片保存与重开曾触及 120 秒总限，调整总时限后在 132.1 秒通过。四格式定向用例合计 9 项通过。[DOCX](../../../apps/web/test/native-docs/roundtrip.test.mjs) [XLSX](../../../apps/web/test/native-sheets/entry.test.mjs) [PPTX](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [PDF](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

本轮在 Chromium 中跨 DOCX 复制图片。源 GIF 只有 1 × 1 像素，在 Word 中设置为 144 × 72 像素、居中、右侧四周型环绕。系统剪贴板同时读出 PNG 位图与携带原始 GIF 的 HTML。粘贴到另一份有正文的 DOCX 后，保存包中的 GIF 与源文件逐字节一致，原生解析和 Web 重开均读回相同尺寸、对齐和环绕方式。浏览器拒绝写入剪贴板时，剪切保留源图片。源文件和目标文件的历史修订均经字节核对。[Word 跨文档复制回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

同一工作树的四格式 Chromium 定向复验通过 6 项。Word 覆盖上述图片复制，Excel 分别通过 Node 和 Rust 读取器保存、重开混合日期筛选，PowerPoint 保存并重开接近 5 MiB 的 BMP。PDF 一项核对旋转、墨迹、书签及表单控件删除，另一项在调整页序后保存、重开并再次编辑表单填字。[Excel 用例](../../../apps/web/test/local-browser/workspace-print.test.mjs) [PowerPoint 用例](../../../apps/web/test/native-slides/image-export.test.mjs) [PDF 用例](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

Word 的“文件”和“转换”菜单均可从当前分页预览逐页导出 PNG。桌面端写入选定文件夹，Web 端下载一个 ZIP，沿用桌面端的图片命名和 192 dpi 输出尺寸。Chromium 混合纸张用例从一份未保存的草稿导出纵向和横向两页，核对了 1632 × 2112、2112 × 1632 像素、临时正文、内嵌字体的实际字宽、文字颜色和图片尺寸。深色界面打开同一文件的只读修订再次导出，第一页空白，第二页 PNG 与浅色界面的成品逐字节一致。模拟第二页编码失败时没有下载，重试后取得完整 ZIP。两种入口均未生成文件修订。[Word 图片导出和混合纸张 PDF 回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

Word 和 PowerPoint 的逐页图片沿用同一套文件命名规则。Chromium 从文件名恰好为 255 个 UTF-8 字节的中文 DOCX 导出 PNG，实际解压到磁盘后可读回图片，压缩包和图片名称均保留完整 emoji，原修订保持一致。桌面端的落盘测试写入了两个名称各 255 字节的相邻页，模拟目标被占用后分别读回两份恢复副本，重试成功后副本清除。[Word 下载和解压回归](../../../apps/web/test/native-docs/roundtrip.test.mjs) [桌面写入与恢复回归](../../../packages/electron-utils/tests/atomic-write.test.ts)

PowerPoint 逐页导出图片时，Web ZIP 内的文件和桌面端写入的图片共用命名规则，按最长页码和扩展名预留空间。Chromium 从文件名恰好为 255 个 UTF-8 字节、含中文和 emoji 的两页 PPTX 分别下载 PNG 和 JPEG 压缩包。两个 ZIP 均成功解压到磁盘，四张图片保留了完整的 emoji、页码和扩展名，源文件修订相同。桌面路径测试另覆盖第 1000 页。[浏览器下载与解压回归](../../../apps/web/test/native-slides/image-export.test.mjs) [桌面图片命名回归](../../../apps/slides/tests/export-images.test.ts)

PowerPoint 导出 PNG、JPEG、PDF 和 MP4 时会等待可见页的图片。Chromium 验证了两页各有不同背景图片、第二页隐藏的 PPTX。可见页图片解码失败时，PNG、普通 PDF 和可搜索 PDF 的文件菜单均显示失败。等待图片期间可取消 MP4。重试后从下载的 PNG 和普通 PDF 中读取到第一页的原始背景色。打印预览默认跳过隐藏页，选中“打印隐藏幻灯片”后会等待第二页图片，切换回可见页则可立即打印。两页预览准备好后，第二页像素与源图一致。原 PPTX 的修订和字节均已核对。[PowerPoint 导出与打印回归](../../../apps/web/test/native-slides/image-export.test.mjs) [图片加载回归](../../../apps/slides/tests/image-loader.test.ts)

用 8×8 的绿色 GIF 作为拉伸背景时，旧版直接导出的 PDF 在页内取样得到黑色。改为在 PDF 中直接绘制整页背景图后，下载 PDF 和浏览器打印 PDF 的背景采样均为源图的 RGBA `(24, 172, 86, 255)`，直接导出的 PDF 仍可提取标题文字。另在打印文档中损坏已嵌入的图片，Chromium 显示解码失败并停止打印，重试后恢复正确颜色。原 PPTX 的修订和字节保持一致。[图片解码、背景与打印回归](../../../apps/web/test/native-slides/image-export.test.mjs)

PowerPoint 导出 MP4 会保留可见页的排练计时。Chromium 从同一份未保存的 4:3 草稿播放下载的 960 × 720 视频，先核对默认单页时长 1 秒，再把可见页计时设为 1.8 秒、隐藏页设为 9 秒。第一次读取计时返回 503 后，旧版只导出 1 秒；修复后编码前重新读取，视频时长与 1.8 秒相差小于 0.08 秒。持续返回 503 时显示导出失败且没有下载。仅隐藏页保留计时时，录制计时选项禁用。操作结束后核对了源 PPTX 修订和原件字节。[MP4 成品播放与失败重试](../../../apps/web/test/native-slides/image-export.test.mjs)

PowerPoint 直接下载 PDF 和保存 PDF 到工作区共用桌面 SVG 页面。Chromium 从两份成品中都提取到原生标题文字。从剪贴板粘贴的新文本也能直接导出并搜索，原演示文稿保持原修订。下载版和浏览器打印版的样本标题宽度及基线坐标相差均小于 2 磅。另一个双页样本中，旋转 30° 的中文标题可搜索，矩形保留矢量路径。第二页的阴影形状使用局部位图，标题仍可选择。嵌入字体样本的 PDF 包含源文稿的 Liberation Mono 字体子集。GIF 背景的像素由 PDFium 独立渲染核对。工作区用例验证了指定文件夹、保存回执重试、PDF 重开和原 PPTX 修订。[直接下载成品](../../../apps/web/test/native-slides/image-export.test.mjs) [工作区保存与重开](../../../apps/web/test/local-browser/workspace-print.test.mjs)

同一份三页 PPTX 的直接下载版和 Chromium 打印版都保留了旋转形状的链接位置。第一页的 3 × 2 英寸矩形旋转 90° 并水平翻转后，外链的点击区域为 2 × 3 英寸，四条边与预期位置的差值均小于 2 磅。形状中的“Open appendix”可选择，两个单词上的链接都指向原文稿第三页。中间的隐藏页没有导出，两个 PDF 的实际目标均为第二页“Visible appendix”。源 PPTX 修订及字节经核对。[两种 PDF 成品](../../../apps/web/test/native-slides/image-export.test.mjs) [嵌套组与文字点击区域](../../../apps/slides/tests/export-links.test.ts)

Web 导出 PDF 时会在同一幻灯片修订上重试一次暂时失败的链接读取。Chromium 分别让形状链接和文字链接请求首次返回 503，然后核对直接下载和打印两份 PDF 的外链、点击区域、跨页目标及源 PPTX 字节。持续返回 503 时，两种入口均提示无法读取幻灯片超链接，未产生下载或打开打印窗口。保存到工作区时，同样的故障没有发起上传，目标文件夹仍为空。解除故障后成功保存并重开了指定文件夹中的 PDF。[下载及打印成品](../../../apps/web/test/native-slides/image-export.test.mjs) [工作区保存](../../../apps/web/test/local-browser/workspace-print.test.mjs) [读取重试与编辑顺序](../../../apps/web/test/native-slides/bridge.test.mjs)

同一份 PPTX 的 Times New Roman 粗斜体、Courier New 斜体和 Arial 粗体分别直接导出和打印为 PDF。直接下载版的三段文字均可选择，分别嵌入 Liberation Serif 粗斜体、Liberation Mono 斜体和 Liberation Sans 粗体。与 Chromium 打印版逐段对照，文字宽度和基线起点的差值均小于 2 磅。[下载与打印成品对照](../../../apps/web/test/native-slides/image-export.test.mjs)

直接导出时，如果找不到可嵌入的字形，Web 会用编辑器画布绘制该对象，并在同一位置保留可选择、可搜索的文字层。Chromium 阻断中文替代字体后，同页另一个文本框和矢量矩形仍保留。与有字体的 PDF 相比，中文标题仍旋转 30°，文字起点和宽度的差值都小于 1 磅。PDFium 渲染的标题笔画像素与编辑器导出的 PNG 重合超过 90%。带阴影和倒影的形状只提取出一份原文，其中的希伯来文字方向和 👩‍⚕️ 的完整 Unicode 序列均已核对。工作区保存后重开的 PDF 同样能提取缺字体的“审阅意见”。整页 SVG 无法转换时，仍使用整页图片回退。[缺字与效果成品](../../../apps/web/test/native-slides/image-export.test.mjs) [工作区 PDF 重开](../../../apps/web/test/local-browser/workspace-print.test.mjs)

PDF 涂黑副本沿用桌面“另存为”的操作，在 Web 中可选择工作区文件夹和文件名。Chromium 分别从敏感信息候选和手动画框发起涂黑，取消保存位置后保留勾选状态和手动画框。253 字节的中文源文件名在建议副本名中保留完整的“-涂黑副本.pdf”后缀。重新保存后，在指定文件夹核对了两份命名副本。两个入口分别模拟保存回执丢失，重试均打开同一份副本。原 PDF 的修订及字节保持一致，成品中已删除选定邮箱，未选邮箱和正文仍可提取。PostgreSQL 集成用例验证指定其他账号的文件夹返回 404。[浏览器成品回归](../../../apps/web/test/local-browser/pdf-redactions.test.mjs) [工作区权限与修订校验](../../../apps/web/test/local-integration/pdf-redactions.test.mjs)

PDF 涂黑审查已在中文和英文工作区分别复验。两种语言都覆盖无匹配时禁用保存、旋转文字无法定位时提示页码、按页标注候选、永久删除确认，以及回执丢失后确认同一副本。通过独立文本提取核对所选邮箱已从副本删除，保留的邮箱和原件可读。[双语 Chromium 回归](../../../apps/web/test/local-browser/pdf-redactions.test.mjs)

## 四格式 AI 工具验收

Chromium 在同时打开的 Word、Excel、PowerPoint 和 PDF 中核对助手侧栏位置、字号与显示偏好，并在独立打开的 PDF 中复验双向同步。Excel 用例在实际工作表上拖选三组单元格，逐次读取选区地址并核对「询问 AI」按钮。新文档另行验证助手自动展开和记住收起状态。消息恢复用例使用模拟模型响应，覆盖四个编辑器在限流后保留草稿、附件和技能，以及流式超时后保留正在输入的下一条消息。[四格式助手浏览器回归](../../../apps/web/test/local-browser/office-dock-unified.test.mjs)

PowerPoint 助手的批量编辑回执包含移动后的页码、对象标识及原生引擎报告的字号变化。Chromium 用模拟模型执行两轮编辑：先将标题从 18 磅改为 12 磅并移到第 2 页，再按回执定位标题并恢复到 18 磅。用例核对了保存后的标题和字号、重开后的页序、另一页的 XML 和历史原件。编辑脚本经同一原生服务验证，返回的字号提示也标明对应对象。[浏览器回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs) [编辑脚本和批量回执回归](../../../apps/web/test/native-slides/routes.test.mjs)

PowerPoint 网页版的编辑脚本会把原生引擎的拒绝原因返回给助手。Chromium 验证了两种情况：目标已不存在时，回执列出可用对象；脚本先改标题、再给连接线写文字时，引擎回滚整批操作，回执说明连接线无法容纳文字。模拟模型据此只重试标题修改。保存后的标题正确，连接线 XML 与历史修订原件均与编辑前一致。[脚本失败与重试回归](../../../apps/web/test/native-slides/size-roundtrip.test.mjs)

逐工具验收以格式和工具名为单位，保留注册、执行与成品证据。首轮核对涵盖 130 个格式与工具组合、9 个共享工具和桌面 MCP 清单的 Web 对照。[逐工具验收表](office-ai-tool-coverage.md)

定向 Chromium 批次复用 `29415fca` 的原生编辑器产物及更新后的 XLSX 构建和 PowerPoint Worker，四种格式实际注册的 129 个工具组合均返回过成功结果。PDF 旋转通过原生 `apply_ops.rotatePages` 执行。Web 合同和逐工具门禁要求实际注册的工具。成品门禁覆盖 85 项效果，包括 PDF 正文、表单、批注、图片、页面副本及另建文件。PDF 另有 10 项工具返回内容与导航断言，合计覆盖 Web 合同中的 48 个 PDF 工具。XLSX 的 19 个工具同样有成品或结果断言，包括保存的批操作公式和重开的三张原生图片。PPTX 的 20 个工具同样有成品或结果断言，包括确认问卷选择、保存并复用样式、验证生成与重做、核对原生图片和图表。DOCX 的 42 个工具及 9 个共享工具也要求效果证据。四格式和共享工具共核对 56 项结果效果。PPTX 浏览器补测覆盖附件读取、搜索、图片生成与分析、指南和幻灯片脚本，脚本的标题修改、图表值和类型已核对保存后的 XML，问卷选项已进入两页规划和生成流程。DOCX 补测核对下载成品中的连续分节、A5 横向页面、原生页眉和自定义段落样式，并验证批注线程的回复、解决、删除及指定修订的接受与拒绝。另核对应用样式、原生图表、浮动文本框、水印、长文写作、段落替换、选区替换和新建 DOCX。Word 和 PowerPoint 均将 Coding 交付的 PNG 原样写入成品，并保存图像哈希和冻结数据来源。PowerPoint 通过同一个原生事务写入图片和来源文本，按实际幻灯片比例定位。原生进程验证 PNG 和 JPEG 能否在限定像素范围内解码，拒绝损坏图片和空来源说明。通用批操作会引导助手使用已验证的分析图交付入口。9 个共享工具已通过浏览器执行，工作区 5 个数据工具已验证授权与效果。冻结结果写入验证了 Word、Excel 和 PowerPoint 三种原生文件的准确数据、显式保存和重开。[逐工具结果](office-ai-tool-coverage.md)

`1b71dc9f` 的完整 GitHub Web 门禁通过。Chromium 有 87 项通过、0 项失败、7 项按配置跳过，并通过当次运行的 129 个格式工具组合和 9 个共享工具覆盖门禁。本机全量复跑未能确认 PDF 助手另建文档的保存回执，停止该批次后单独重跑通过，核对原 PDF 字节和修订保持一致，分别生成的 PDF 与 DOCX 具有独立的保存回执，且成品包含指定正文。[GitHub 工具覆盖门禁](https://github.com/ClassesOver/DyOffice/actions/runs/45023136921/job/137210216827) [PDF 新建用例](../../../apps/web/test/local-browser/native-pdf-create-document.test.mjs)

`29415fca` 的 CI 本地集成阶段报出 3 项失败，源于事务崩溃夹具缺少文件服务、元数据并发夹具缺少签名状态、PPTX 签名夹具缺少测试环境。补齐夹具后，在独立 PostgreSQL 上复跑 10 项全部通过，覆盖事务回滚、读取竞态及三格式签名文件原件保护。[原 CI 失败](https://github.com/ClassesOver/DyOffice/actions/runs/45009917486/job/137169747167)

同一固定候选的本机全量 Chromium 跑批共 92 项，82 项通过，3 项失败，7 项按配置跳过。失败项为签名原件下载、PDF 分页副本和 XLSX 单表 CSV 导出。三个旧用例均有定向通过记录，最新全量门禁继续复验。[定向结果](office-ai-tool-coverage.md)

`8346afff` 的 GitHub 门禁有 4 个作业通过，Chromium 步骤共 92 项，84 项通过、1 项失败、7 项跳过。PPTX 使用已保存样式追加单页的步骤在 CI 超时，同一产品构建的定向用例通过。[GitHub Chromium 结果](https://github.com/ClassesOver/DyOffice/actions/runs/45013710258/job/137181389779)

`288f039f` 的完整 Web 门禁通过，Chromium 共 93 项，86 项通过、0 项失败、7 项按配置跳过。同步目标分支后的 `69d80ee9` 完成四格式原生构建，PPTX 原生门禁通过。上游的数据容量迁移保留为 0046，签名保护迁移顺延到 0047。新建与重复运行迁移的集成用例通过。[完整 Web 门禁](https://github.com/ClassesOver/DyOffice/actions/runs/45017342201) [合并后 PPTX 门禁](https://github.com/ClassesOver/DyOffice/actions/runs/45019573006) [合并后 Web 门禁](https://github.com/ClassesOver/DyOffice/actions/runs/45019573071)

`dec77c2d` 的工具清单检查匹配 159 项定义。按四个 GenOffice 编辑器的静态定义核对 Web 策略，DOCX、XLSX、PPTX、PDF 的 Web 允许名单分别为 42、19、20、49 个名称，包含 Web 专用和条件注册的工具。原编辑器定义里唯一被排除的是 DOCX 通用桌面命令 `run_cli`。当前轮实际向模型提供的工具继续按格式、编辑器能力、附件和配置收窄。模型调用未提供的工具会被拒绝。服务端、传输、后台阅读与交接合同共 105 项通过。[GenOffice 工具清单](../inventory/agent-tools.md) [模型工具传输与策略](../../../apps/web/test/unit/assistant-client.test.mjs) [浏览器实际工具注册](../../../apps/web/test/local-browser/office-tool-inventory.test.mjs)

| 格式 | 已通过的代表性浏览器场景，使用测试模型响应 |
| --- | --- |
| DOCX | 原助手机制读取当前附件、插入生成或附加图片，刷新后只恢复一次原 Harness 对话 |
| XLSX | 查找未加载网格中的单元格，合并 XLS、预览截断的 XLSX 和 CSV，保存后重开所有工作表，历史委派交付写回工作簿。用 `propose_operations` 写入 `B2=SUM(A2:A3)`，保存文件保留公式和值 `42`，新会话重开后仍可读取公式及结果 |
| PPTX | 助手生成可编辑演示文稿并重做单页，原生备注交接可保存和追问，刷新时只恢复一次原委派 |
| PDF | 原生助手搜索和改写文本、读写便笺及回复，真实保存回执和原生重开。外接 Harness 适配器和宿主 Codex CLI 0.169.0 分别跑通，计算结果同时写入原文和现有便笺 |

上表的浏览器依据是 `89df7aa6` 的用例结果、`15a0ed5e` 的 Chromium 复跑和在 `dec77c2d` 构建上运行的新增 XLSX 公式断言。真实模型的中文指令四格式写回属于 A14。`gpt-6-sol` 已在四种格式各完成一项代表性原生写入、保存和重开，当前证据覆盖下述单次通过的用例及 PPTX 首轮失败。[A14 验收矩阵](../acceptance-matrix.md) [GitHub 四格式浏览器验证](https://github.com/ClassesOver/DyOffice/actions/runs/45005639852/job/137156502751)

固定候选 `89df7aa6` 的真实 PDF 用例通过，耗时约 39 秒。`gpt-6-sol` 通过自定义 Chat Completions 接口接收中文任务，读取原文的两笔数值，委派宿主 Codex CLI 0.169.0 实际运行代码生成 `total.json`。模型从返回文件取得 `42`，调用 `edit_text` 和 `edit_note` 修改现有原文和便笺。保存与重开后两处内容均正确。测试记录一次委派，并核对同一保存回执和历史原件。[真实 PDF 工具成品用例](../../../apps/web/test/local-browser/native-pdf-harness.test.mjs)

同一候选和模型的 DOCX、XLSX 中文端到端用例均通过。模型委派真实 Codex 计算 `143 + 298`，DOCX 写入一段 `Verified total: 441`，XLSX 将 `441` 写入指定工作表的 H2。检查通过项包括实际工具结果、成品包、历史原件和重开后的内容。两个用例分别耗时约 34 秒和 52 秒。[DOCX 与 XLSX 成品用例](../../../apps/web/test/local-browser/native-word-sheets-codex.test.mjs)

PPTX 在 `89df7aa6` 的英文首轮成功生成、保存并重开两页，第二页重做请求后的标题保持原值，整个用例按失败记录。`9922e244` 重建原生 PPTX 后，中文定向用例通过，耗时约 118 秒。生成的两页含指定标题与周一、周五的正文，包内保留可编辑文本，两个页面均无图片。重做时真实模型调用 `read_slide` 和 `regenerate_slide`，第二页保存并重开后含新标题和发布清单。第一页 XML 字节一致，两个历史版本保留原样。该次生成过程中模型调用了一次澄清工具，测试跳过澄清后继续。[PPTX 成品用例](../../../apps/web/test/local-browser/native-slides-generate.test.mjs)

固定候选 `29415fca` 从源码归档独立构建后，使用同一 `gpt-6-sol` 配置串行运行四格式真实模型用例，4 项通过，0 项失败或跳过。DOCX、XLSX、PPTX、PDF 分别耗时 33.0、54.2、112.9、50.9 秒。PPTX 的追踪确认重做请求已发出，两次历史批次均正常开启和关闭，第一页保持原样；生成阶段仍需跳过一次澄清。这组结果覆盖同一候选的成品效果。后续 XLSX 预加载修复的浏览器构建已独立通过相同的真实模型与宿主 Codex 用例，保存重开 H2 为 441。初次复跑因宿主 CLI 路径配置触发 ENOENT，直接使用与基线相同的宿主二进制后通过。

合并目标分支后的 `69d80ee9` 重新构建四个原生编辑器并使用相同真实模型复跑，四格式 4 项通过，0 项失败或跳过。Word 与 Excel 保存重开核对 441，PDF 原文和现有便笺均核对为 42，PowerPoint 生成可编辑页面，重做第二页后第一页 XML 与重做前一致。

候选 `731e5a8d` 又通过 4 个使用 `gpt-6-sol` 的中文 A14 代表任务。保存重开后，DOCX 正文及 XLSX 的 H2 均核对为 441，PDF 原文与现有便笺均为 42。PPTX 按问卷生成两页，重做第 2 页时保留第 1 页原 XML，再用已保存模板追加一页，原两页字节一致。四个用例分别耗时 62.8、125.6、115.6、245.9 秒。[候选复验记录](https://github.com/ClassesOver/DyOffice/pull/203)

在 `1b71dc9f` 补测了真实模型的只读任务。Excel 中文指令找到了尚未加载到网格的 `AZ25001`，核对模型回复、`find_cells` 返回值和原生查找坐标。Word 读到了收藏文件原文，但回答的链接对部分文件名进行了不同层数的百分号转义，首次复跑失败。仅修复点击路径后的复跑发现，回答校验要求模型重答，随后模型省略了引用。回答校验与点击现共用收藏目录的路径匹配。Chromium 回归重现原链接，确认模型响应保留引用、点击用原始版本路径重新授权，且打开的文件含有来源原文。[Excel 查找用例](../../../apps/web/test/local-browser/sheets-find-cells.test.mjs) [Word 引用用例](../../../apps/web/test/local-browser/word-knowledge.test.mjs)

在 `ee9d364a` 的 Word 构建上运行三次同一只读任务，首次未能定位最终引用，后两次均在完整回答中找到可点击引用。两次点击均以收藏目录的原始版本路径重新授权，并打开有该次随机记录编号的原件。浏览器断言核对实际链接、版本与原文，允许模型自行选择链接文字。随后一次真实模型复验读到正确记录编号，但生成的引用仍有错误的文件名转义，纠正请求超时，该次按失败记录。[Word 真实模型用例](../../../apps/web/test/local-browser/word-knowledge.test.mjs)

Word 的 D05 浏览器回归核对同版本引用以只读方式打开保存原文，并在工作区元数据请求与原生编辑器读取之间实际提交新修订。编辑器提示引用版本失效，未请求新版本的文件内容。显式普通打开成功读取新版本，再点旧引用仍提示失效，历史原件字节一致。标签页回归覆盖已打开编辑器的版本证明、过期标签页恢复和被后续导航取代的引用。PowerPoint 桥接回归覆盖接管前版本已被更新时释放租约、取消重载。[Word 浏览器回归](../../../apps/web/test/local-browser/word-knowledge.test.mjs) [标签页回归](../../../apps/web/test/shell/document-tabs.test.ts) [PowerPoint 桥接回归](../../../apps/web/test/native-slides/bridge.test.mjs)

Web Word 知识库把文件名保留为来源标签，模型收到的引用路径只包含文件和修订 ID。点击仍通过当前收藏目录映射回服务端授权路径。单元回归覆盖同修订改名、更新后旧引用失效，以及拒绝目录外路径和伪造搜索结果。脚本化 Chromium 核对上下文和搜索结果给出的引用，以及点击后的原件和版本失效行为。同一构建使用 `gpt-6-sol` 连续运行三次，分别耗时 25.7、22.9、20.1 秒，三次都用搜索和读取工具核对了独有记录编号，返回精确链接并打开了含该编号的只读原件。[浏览器回归](../../../apps/web/test/local-browser/word-knowledge.test.mjs) [知识库桥接回归](../../../apps/web/test/unit/docs-knowledge.test.mjs)

以 `aa213156` 的原生构建补测跨格式知识库引用。脚本化 Chromium 和真实模型均从已收藏的 XLSX、PPTX 和 PDF 读取原文，返回独有记录编号和版本链接。首轮真实模型跟踪记录包含一次搜索和三次成功读取。`gpt-6-sol` 连续三轮通过原生复开，补上逐条编号与引用配对断言后，脚本和真实模型各复跑一次通过。点击后在各自原生编辑器的 A1 单元格、首张幻灯片文字和 PDF 文本层核对编号，并确认文件修订及字节与保存原件一致。取消收藏 PDF 后再次点击，重新授权返回 404，来源编辑器未打开。[跨格式引用回归](../../../apps/web/test/local-browser/office-knowledge-cross-format.test.mjs)

使用 `4f0ad52c` 的四种原生编辑器和同一真实模型复验写回。首轮 PDF、PPTX 和 XLSX 通过，Word 在委派执行阶段报 `ENOENT` 并失败。同一产品构建单独重跑 Word 通过，首次错误的具体缺失路径未记录。Excel 保存重开后 H2 为 441，Word 重跑后正文为 441，PDF 原文和现有便笺均为 42，PPTX 第二页重做后第一页 XML 字节一致。[Word 与 Excel 写回](../../../apps/web/test/local-browser/native-word-sheets-codex.test.mjs) [PowerPoint 写回](../../../apps/web/test/local-browser/native-slides-generate.test.mjs) [PDF 写回](../../../apps/web/test/local-browser/native-pdf-harness.test.mjs)

Web 按工作区文件 ID 保存生成演示文稿时使用的主题和样式说明。Chromium 使用模拟模型生成两页，保存并刷新后再将样式另存为模板，核对主题、样式说明和封面底色 `#FFF8E7`。再次刷新后重做第二页，核对模型请求包含原样式说明、保存的第二页保持奶油色底色，且第一页的 XML 逐字节相同。最后用该模板追加第三页。PostgreSQL 集成用例验证文件改名、移入回收站和恢复后样式仍可读取，更新样式不会增加 PPTX 修订号，其他用户和已失去租约的编辑器均无法覆盖样式。[浏览器生成与复用](../../../apps/web/test/local-browser/native-slides-generate.test.mjs) [文件归属与租约](../../../apps/web/test/local-integration/user-skills.test.mjs)

在 `64e72d80` 的原生 PPTX 构建上，`gpt-6-sol` 发起两道问卷并接收选择，调用 `plan_deck` 返回两页规划，随后生成两页可编辑幻灯片。保存的 OOXML 中，第一页包含所选受众 `Field reviewers` 和周一收件，第二页包含所选交付物 `Release checklist` 和周五发布。保存重开后只重做第二页为 `Cobalt Review`，再次保存时第一页 XML 与前一修订字节一致。跟踪记录显示问卷、规划、生成和单页重做均返回成功。`14bb60ab` 的 GitHub 脚本化问卷偶发等待选项超时，本机复跑通过。现有测试在再次失败时记录 AI HTTP 状态、模拟网关请求数和面板错误。[原生 PPTX 浏览器用例](../../../apps/web/test/local-browser/native-slides-generate.test.mjs) [问卷失败记录](https://github.com/ClassesOver/DyOffice/actions/runs/45029115717)

`a4d293fb` 的完整 Web 门禁通过。Chromium 95 项中 88 项通过、0 项失败、7 项按配置跳过。Word 跨格式引用回归通过，日志记录了 DOCX 42、XLSX 19、PPTX 20、PDF 48 个工具的成功执行，以及 PDF 旋转兼容映射和 9 个共享工具。[Web CI](https://github.com/ClassesOver/DyOffice/actions/runs/45032255128)

含 Excel 外链刷新预览的 `93886e22` 同样通过完整 Web 门禁。Chromium 88 项通过、0 项失败、7 项按配置跳过，129 个实际注册格式工具和 9 个共享工具均有执行成功记录。默认 Node/WASI 候选 `09fbdd32` 在本机完整执行了 `npm run build:saas`，产出四格式编辑器、工作区和外链刷新 WASI 产物。[Web CI](https://github.com/ClassesOver/DyOffice/actions/runs/45033160887)

在 `09fbdd32` 构建上，`gpt-6-sol` 使用 `save_style_template` 持久化 `Orchid Desk Template`，存储记录包含样式指令和封面原生背景色 `#F5E6D3`。重开后，模型调用 `list_style_templates` 找到该模板，再使用 `generate_deck` 追加一页。新增页设计请求收到了已保存的样式指令和封面版式。保存的第三页含可编辑标题 `Violet Handoff`、交接清单文字和相同的原生背景色。原两页 XML 与上一修订字节一致，浏览器重开读回第三页标题。脚本化用例也补齐了新增页保存与复开断言。脚本与真实模型各通过一项。[PPTX 成品回归](../../../apps/web/test/local-browser/native-slides-generate.test.mjs)

`ab278a76` 的远端 Chromium 曾在 PDF GIF 用例等待首轮助手回复时超时。在 `09fbdd32` 的原生构建上，连续两次定向复跑均通过图片搜索、生成、写入及保存成品断言。远端首轮超时未复现，原因仍待确认。[失败记录](https://github.com/ClassesOver/DyOffice/actions/runs/45034843040) [PDF 图片回归](../../../apps/web/test/local-browser/pdf-media.test.mjs)

后续复现了带数据授权的委派在缺少 `harness-data.mjs` 时于 `realpath` 报 `ENOENT`。当前 SaaS 构建会生成该文件，本机完成了带此步骤的全量构建。缺件时界面收到明确失败，服务端日志保留专用错误码，路径不进入客户端响应。实际安装的 Codex 通过了普通执行和受授权数据邮箱测试，独立 Harness 的 PostgreSQL 集成核对了一次源查询、冻结结果和持久交付回执。真实模型曾在普通算术请求中提交 `dataInputs`，因此工具定义明确了普通文本文件与已提交分析产物两种交付方式。使用新版定义复跑 Word 和 Excel，两项均省略该字段，返回代码执行产生的 `total.json`，保存重开后在 Word 正文和 Excel H2 读回 441。[Harness 回归](../../../apps/web/test/unit/coding-harness.test.mjs) [数据交付回归](../../../apps/web/test/local-integration/harness-data-flow.test.mjs)

`4f0ad52c` 的 CI 有两项相关回归失败。Word 宿主用例仍期待旧引用格式，已更新并通过 17 项宿主定向检查。PDF 深色界面勾选在收到助手回复前超时，定向复跑通过并核对下载原件、勾选位置、相邻页像素及重开。本次保留该用例的响应与工具诊断。另有 `a982cdea` 的外部执行器取消用例未观测到预期的进程消失。夹具改为原子发布 PID，并在短时限内核实进程退出及任务的未知结果状态，PostgreSQL 定向复跑通过。[Word 与 PDF 的 CI](https://github.com/ClassesOver/DyOffice/actions/runs/45027900231) [取消用例的 CI](https://github.com/ClassesOver/DyOffice/actions/runs/45027212874)

`9922e244` 上补测了 XLSX 的中文数据分析任务。`gpt-6-sol` 从临时 PostgreSQL 的合成订单计算 2026 年 1 至 6 月实付金额，并调用 `insert_data_result`。6 个月的标签和数值均与数据库真值一致，7 项断言全部通过。该次试验耗时 14.7 秒，调用工具 5 次，输入 9,655 tokens，输出 328 tokens。评估将表格交给内存文档目标，浏览器保存和重开由独立用例覆盖。[真实模型数据分析评估](../../../tools/dyoffice/analysis-eval/README.md)

同一提交的 DOCX 渠道汇总评估通过 6 项断言。模型调用 `insert_data_result`，三个渠道的订单量、金额和来源标记符合真值，耗时 18.1 秒，调用工具 7 次。评估接收表格的目标为内存文档。[真实模型数据分析评估](../../../tools/dyoffice/analysis-eval/README.md)

`29415fca` 的跨表排名追问评估通过全部 7 项断言。模型先按实付金额对商品类别排名，再按用户追问增加华南条件并保留已付款口径。两轮排名与 PostgreSQL 真值一致，首轮金额逐项正确。该次试验耗时 35.1 秒，调用工具 10 次，工具错误与网关重试均为 0。[跨表排名评估用例](../../../tools/dyoffice/analysis-eval/scenarios.ts)

`15a0ed5e` 的 CI 在 Chromium 步骤通过后，有两项数据源服务端回归失败。合入基线 `7663567e` 后，在 `29415fca` 的真实 PostgreSQL 上定向复跑，两项均通过。覆盖管理员批准和撤销数据源、只读 SQL 与超时、结果限额及凭据隔离。[数据源集成回归](../../../apps/web/test/local-integration/data-sources.test.mjs) [旧候选 CI](https://github.com/ClassesOver/DyOffice/actions/runs/45005639852/job/137156502751)

本机通过锁文件安装依赖，使用 Node `22.23.5`、Playwright Chromium `151.0.7922.34`、隔离 PostgreSQL 夹具及主机 OCR，不使用 Docker。本轮确认助手工具清单的 159 个定义与分类一致，兼容输入基线 84 个文件无漂移。四格式后台读取和回答等基础测试 23 项通过，跳过的真实 OCR 项在安装 Tesseract 及 `eng`、`chi_sim` 数据后单独复跑，OCR 套件 3 项通过。

固定候选 `d90ea092` 的上传校验 9 项全部通过，覆盖上游四格式样本、文件签名和内部类型校验、损坏归档及解析限额。另用 GenOffice 桌面端的 Agile 加密函数生成真实的打开密码 XLSX 对照件。同一工作簿的普通字节通过 Web 上传校验，加密字节在校验层返回 400，输入哈希保持一致，桌面加密模块解密后恢复完全相同的工作簿字节。该候选尚未接入加密工作簿打开与密码轮换。[上传校验用例](../../../apps/web/test/storage/validation.test.mjs)

在 `d8392ce2` 的上传校验上，对浏览器验收包的 DOCX、XLSX、PPTX 成品分别重跑了打开密码对照。三个普通成品均获正确识别。用原 GenOffice Agile 加密模块生成的三个真实打开密码副本均返回 400，输入 SHA-256 保持一致，解密回来的字节与对应成品完全相同。该结果记录三种 OOXML 打开密码文件的当前 Web 上传限制。

基于 `5647d1ea` 重建 XLSX 和工作区后，Chromium 与 PostgreSQL 定向复验通过 3 项打开密码流程。从工作区打开本地加密文件，错误密码不会发布文件，输入正确密码后直接进入工作表，导入修订的密文字节与本地原件一致。同一工作簿连续保存两次，两个成品均保持加密，重开后可读回编辑。密码轮换期间丢失提交响应后，编辑器用同一提交参数恢复回执并继续保存。新密码可解密并重开最新成品，旧密码被拒绝，历史原件保持原字节。[XLSX 浏览器用例](../../../apps/web/test/native-sheets/entry.test.mjs)

`375bcbd0` 的 XLSX“另存为”复验通过普通和加密工作簿。用原密码重开加密副本后读回源标签页中的未保存单元格。源标签页保持可编辑，源文件的修订和字节保持不变。服务端拒绝缺少有效解锁凭据的复制请求，副本通过独立上传回执发布。[XLSX 浏览器用例](../../../apps/web/test/native-sheets/entry.test.mjs) [保存服务用例](../../../apps/web/test/native-sheets/save-service.test.mjs)

F14 的 OOXML 包签名存在保存缺口。在 `e5719120` 上使用 Apache POI 的三个签名样本，分别核对 DOCX 正文、XLSX 工作表和 PPTX 幻灯片的签名摘要。原始部件摘要与签名包清单一致，清单摘要也与 `SignedInfo` 一致，样本自带的公钥可验证 `SignatureValue`。修改被签名的部件并保留签名声明后，三个部件摘要均失配，保存服务仍会接受并切为当前修订。三个历史原件的下载字节保持一致。[Microsoft OPC 签名说明](https://learn.microsoft.com/en-us/previous-versions/windows/desktop/opc/digital-signatures-overview) [Apache POI 原始签名样本](https://github.com/apache/poi/tree/c94ee8ad9096bdb8cf8e5e59d8d12432e950dbf3/test-data/xmldsign)

修复后，服务端识别三种 OOXML 包的签名声明。使用上述真实样本复跑，三个样本的修改上传准备均返回 423，当前修订和下载原件的字节保持一致。PostgreSQL 回归另验证十进制和十六进制 XML 字符引用。迁移前 DOCX 的 5 次并发打开只读取并校验一次原件，旧草稿提交被拒绝。同一所有者的两个登录会话可只读浏览同一 PPTX 并翻页，跨账户翻页返回 404，错误修订返回 409。OOXML 保护依据是包签名声明，签名人信任和证书验证仍待独立验收。[修订保护回归](../../../apps/web/test/local-integration/revision-commit.test.mjs) [签名样本](../../../apps/web/test/fixtures/signed-office/README.md)

`ffab0789` 的首轮浏览器回归发现 BrowserHost 的公开字段清单丢弃了签名保护标记，DOCX 因而显示成编辑租约冲突。`dec77c2d` 将布尔值 `true` 传递给三种 OOXML 编辑器。38 项 BrowserHost 与文件传输测试通过。新构建的 DOCX、XLSX、PPTX 通过同一真实签名样本 Chromium 用例，验证只读提示、禁用保存、下载原件字节一致和修订保留。[BrowserHost 合约回归](../../../apps/web/test/unit/host-contract.test.mjs) [真实签名样本浏览器回归](../../../apps/web/test/local-browser/native-office-signature.test.mjs)

后续修复默认 Node 工作簿执行路径的保护元数据。实际 Node 与 Rust 对照覆盖已有文稿的结构锁、有密码的工作表、允许的格式操作、工作表可编辑区域、锁定单元格及继承的公式隐藏标记。原生读取三项、网关工作表保护十一项均通过。此项覆盖 OOXML 编辑保护。[Node 与 Rust 对照用例](../../../apps/web/test/native-sheets/read.test.mjs)

Chromium 使用隔离 Node 执行路径打开同一工作表中的四类单元格。旧编辑器能修改带密码的允许编辑区域，复用的原生防护现仅豁免无需解锁的区域。新构建中默认锁定格和需密码的区域均拒绝写入，单元格样式明确解锁的单元格和无密码编辑区域可保存。下载与对应新修订字节相同，保护标签和历史原件保持原样，重开后四个数值符合预期。工作表保护单测 8 项及 Web Sheets 类型检查通过。`5647d1ea` 的同一 Chromium 用例复跑通过。[Chromium 保存重开用例](../../../apps/web/test/native-sheets/entry.test.mjs)

Excel 打印预览和 PDF 导出会先接收当前单元格的输入，再重算公式。Chromium 在 B120 把 8 改为 37.25，直接从文件菜单打开打印，整表预览显示 37.25 和依赖公式的结果 74.5。切换到“选定区域”后仅打印原选中的 B120。通过快捷键重新打开预览，将含第 120 行的那一页输出为具名 PDF，从浏览器打印内容生成的单页 PDF 中提取到两个新数值。源 XLSX 的修订和原件字节均已核对。桌面端回归另覆盖编辑被拒绝、计算超时和接收输入期间切换工作簿。[浏览器打印和 PDF 成品回归](../../../apps/web/test/native-sheets/entry.test.mjs) [桌面端导出回归](../../../apps/sheets/tests/export-formula-settle.test.ts)

Excel 读取共享公式时按数值识别组号。同一份 XLSX 中，两组公式分别使用带前导零、正号和 XML 字符引用的组号。桌面 Rust 读取器和 Web Node 读取器均读出六条公式；Web 的公式索引和精确查找也能定位从属单元格。Chromium 中将 A3 从 30 改为 42，再用常量覆盖 B1 的主公式，保存并重开后 B2 和 B3 仍为独立公式，结果分别为 40 和 84。保存包内的公式及历史原件字节均已核对。[读取、查找和保存](../../../apps/web/test/native-sheets/shared-formulas.test.mjs) [浏览器重开](../../../apps/web/test/native-sheets/entry.test.mjs)

含小写引用的共享公式 `a2*2` 向下展开时，Web 与桌面端均得到 `A3*2` 和 `A4*2`。Chromium 用小写主公式验证了编辑、保存和重开。结构编辑与公式平移的回归同时核对了混合大小写地址、字符串、表格列名和工作簿定义的名称。[工作簿回归](../../../apps/web/test/native-sheets/shared-formulas.test.mjs) [浏览器测试](../../../apps/web/test/native-sheets/entry.test.mjs) [公式平移](../../../apps/sheets/tests/shared-formula-materialize.test.ts)

在名为“汇总”的工作表中，Chromium 将 `汇总!a1+库存A1` 从 B1 填充到 B3。B2 和 B3 的引用各下移一行，定义名称“库存A1”保持原样，计算结果为 27 和 37。相同文件中 C 列的共享公式经桌面 Rust 读取器对照，与浏览器填充结果一致。浏览器另核对了保存包内公式、重开后的值和历史原件。[填充与重开](../../../apps/web/test/native-sheets/entry.test.mjs) [共享公式索引](../../../apps/sheets/tests/shared-formula-index.test.ts)

在另一张表上对“汇总”插入、删除行和列时，公式 `汇总!A3+库存A1` 的直接引用依次为 A4、A3、B3、A3，定义名称“库存A1”所指的单元格同步移动。旧版删除后台工作表的行后，屏幕上的公式仍指向 A4。修复后，四次操作每次都保存、重开并核对结果 37，桌面 Rust 读取器也读回对应的新公式。删除行或列后，用户仍停留在发起操作的标签页。历史修订与导入原件逐字节一致。[跨表行列操作](../../../apps/web/test/native-sheets/entry.test.mjs) [结构公式改写](../../../packages/xlsx-gateway/tests/formula-shift.test.ts)

Excel 在工作簿内选择“数值”并转置时，日期序号、百分比、带单位的小数、重算后的公式值和布尔值保留原始类型，富文本转为纯文本。Chromium 将一行粘贴到一列，核对六个目标单元格的值、类型和原有数字格式。对带格式的目标执行“加”后，富文本保持原样，数值按原始精度相加。两处结果和目标格式均通过 XLSX 保存重开复验，历史原件经字节比对一致。[工作簿内转置与加法回归](../../../apps/web/test/native-sheets/entry.test.mjs)

旧版 Chromium 门禁中，源公式 `C1*2` 应为 0.25，转置结果却为空。现在工作簿内的转置数值和算术粘贴会等待公式结果写入。浏览器测试延迟计算回执，再模拟一次失败，确认目标单元格仍为空。用户可在同一对话框重试，粘贴后的 0.25、目标格式和保存重开结果均已核对。[原 CI 失败](https://github.com/ClassesOver/DyOffice/actions/runs/46941270374/job/143676153843) [转置回归](../../../apps/web/test/native-sheets/entry.test.mjs)

Excel 的“选择性粘贴”使用打开对话框时读取的外部文本。在 Chromium 中从功能区复制两行两列，将系统剪贴板中的纯文本交给对话框，再改写剪贴板，粘贴结果仍保留原来的单元格边界、引号、制表符和末尾换行。另一次粘贴核对了两个仅含空格的单元格。保存并重开 XLSX 后，两处结果均一致，历史版本与导入文件逐字节相同。[剪贴板和保存重开回归](../../../apps/web/test/native-sheets/entry.test.mjs)

Excel 导出 CSV 时保留文本字段的手工换行。Chromium 从两张工作表中导出“本月数据”，逐字节核对单行富文本、包含引号的两行文字、末尾换行和 CHAR(10) 公式的结果。重新导入下载的 CSV 后，四个字段均与源单元格一致。随后只将数量从 42 改为 73 并原名保存，新修订仅该数值变化，CSV 历史版本和源 XLSX 原件经字节比对一致。[浏览器导出、重开与保存回归](../../../apps/web/test/local-browser/sheets-csv-export.test.mjs) [CSV 字段回归](../../../apps/sheets/tests/csv-export.test.ts)

Excel 快速访问栏导出 CSV 时会先接收正在编辑的单元格，再计算依赖公式。Chromium 在 A2 输入 21.25 后直接点击导出。修复前下载的 A2、B2 仍是 12.5、25，修复后读回 21.25、42.5。模拟编辑器拒绝接收输入时，界面提示导出失败，未发起下载；再次点击即可从同一份草稿导出。源 XLSX 的修订和原件字节均已核对。[活动单元格和 CSV 下载回归](../../../apps/web/test/native-sheets/save-download-roundtrip.test.mjs)

Excel 文件菜单导出当前工作表为 CSV 时，可在确认框中修改下载文件名。中文 Chromium 用例从两张工作表中选择“本月数据”，将下载改名为“本月收入 🧾.csv”，逐字节核对 UTF-8 BOM、引号、逗号和公式结果 42。英文用例核对默认文件名、取消、仅填写扩展名时阻止下载，以及无公式数据改名后按回车下载。源工作簿修订及原件字节均已核对。另一次工作区回归通过原名保存 CSV 和另存 XLSX。[文件菜单成品](../../../apps/web/test/local-browser/sheets-csv-export.test.mjs) [英文下载与取消](../../../apps/web/test/native-sheets/save-download-roundtrip.test.mjs) [工作区保存](../../../apps/web/test/local-browser/workspace-print.test.mjs)

Web Excel 通过 Node 和 Rust 两种读取器分别复验了同一份工作表。A 列的筛选同时保留 2026 年 2 月、指定文本和空白，编辑器沿用原文件保存的可见行。修改 C2 为 `51` 并保存后，下载包中的筛选 XML 和隐藏行标记均保留，重开读到 `51`，可见记录与打开时一致，历史修订的字节也与原件一致。此类日期分组条件在 Web 中只读。[Chromium 保存与重开用例](../../../apps/web/test/local-browser/workspace-print.test.mjs) [Rust 工作表读取用例](../../../apps/sheets/native/xlsx-engine/src/tests.rs)

固定候选 `ab22f217` 的无 Docker 宿主隔离专项通过 5 项。真实 Node 工作簿网关在 systemd 隔离中完成解析与保存规划，原生 Rust 打开、保存并重开 XLSX。隔离检查核对动态非 root 身份、私有根目录、能力移除、控制进程凭据不继承及原生输出文件边界。用例见 [网关隔离](../../../apps/web/test/host-native/gateway.test.mjs)和 [Rust 进程隔离](../../../apps/web/test/host-native/process.test.mjs)。

在固定候选 `d90ea092` 上复跑完整的 Node 网关和 Rust 宿主隔离套件，11 项全部通过。除实际 XLSX 保存重开外，复验核对内核限制网络和进程数、CPU/内存/墙钟超限终止、取消清理，以及控制进程被终止后 systemd 回收对应任务。[网关隔离](../../../apps/web/test/host-native/gateway.test.mjs) [Rust 进程隔离](../../../apps/web/test/host-native/process.test.mjs)

同一候选的 DOCX 浏览器套件 12 项全部通过。覆盖段落与表格修改、下载、刷新、保留未编辑部件、保存期间继续编辑、租约接管、回执恢复及元数据保存。用例见 [DOCX 原生浏览器回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)。

固定候选 `d90ea092` 补测 F15 的 DOCX 保存与下载。Chromium 在浅色和深色 UI 下分别通过原生设计功能区设置相同页面背景色并保存。两次下载分别与该次提交的文件字节相同，包内 `w:background` 都是 `FF0000`，未修改的 Custom XML 保留，重开后页面背景色仍正确。两项用例均通过。[DOCX 原生浏览器回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

同一候选的 F01 样式及批注用例通过。通过原生功能区应用 `Heading1`、选中文字并提交批注。下载成品包含样式引用、批注范围起止、批注引用、对应的 `comments.xml`、部件关系及内容类型，历史原件保持原字节。重开后标题、批注和原文锚点可从原生界面读回。[DOCX 原生浏览器回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

固定候选 `d90ea092` 的 DOCX 核心套件扩展至 14 项后全通过，包含样式批注和明暗主题保存。初次跑批中的入口用例在 30 秒总时限达到后取消。该用例包括数据库准备、实际服务启动及两次无效配置启动；同一构建的单独复跑约 23 秒通过。将用例的总时限调整为 60 秒后，完整跑批和启动拒绝断言全部通过。[DOCX 原生浏览器回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

同一 DOCX 构建的 F14 修改密码浏览器用例通过。错误密码提示后可只读打开，键入被阻止，下载仍为原始字节且修订不变。输入正确密码后可编辑并保存新修订，写保护字段及历史原件保持不变。重开仍提示修改密码，只读查看时可读回授权修改。[DOCX 原生浏览器回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

基于 `99fc6d7e` 构建的 Word Chromium 定向复验通过打开密码设置、轮换、移除以及修改密码解锁。两个密码选项同时显示时，只填写修改密码即可保存带 `w:writeProtection` 的新修订，文件仍可直接按普通 DOCX 解包。加密导入后一次性打开回执也通过了独立 PostgreSQL 集成复验。[Word 浏览器用例](../../../apps/web/test/native-docs/roundtrip.test.mjs) [导入回执集成用例](../../../apps/web/test/local-integration/files-protected-workbook.test.mjs)

F12 使用 `d8392ce2` 的构建产物通过 Chromium 定向复验。断网时实际上传请求失败，当前页草稿保持未保存，服务端修订不变。恢复联网后手动保存成功，历史原件字节一致。下载响应发送头部后取消，重试取得同一修订的完整字节且没有重复提交。刷新后读回已保存正文。[DOCX 原生浏览器回归](../../../apps/web/test/native-docs/roundtrip.test.mjs)

该样本 `DyOffice-Word-样式批注-d90ea092.docx` 的 SHA-256 为 `e224c6359f2f522bf3b5f1e1e7637bec4a4d65149015830653813e94eb2fb649`。LibreOffice Writer 24.2.7.2 在隔离网络命名空间打开并另存为 DOCX。另存成品保留 `Heading1`、标题、批注文本和范围起止及引用。Web 下载原件哈希保持一致。

同一候选的 XLSX 主题用例两项通过。浅色和深色 UI 均经原生 Univer 编辑并用“保存并下载”提交，下载字节与对应修订一致。两份成品均保留 `B2` 公式 `A2*2`、重算缓存 `42.5`、Revenue 名称、图表数列和原填充色 `4472C4`，未修改的绘图和 Custom XML 部件也保持原样。刷新后原生工作簿读到已保存的 `A2=21.25`。[XLSX 原生浏览器回归](../../../apps/web/test/native-sheets/entry.test.mjs)

固定候选 `ab22f217` 的 DOCX 补跑验证了成品 OOXML、未编辑部件、租约接管和回执丢失恢复。延迟保存用例在补跑中收到 Chromium 对首个 HTTP 请求的 `ERR_ABORTED`，同时编辑器已确认该回执并保留后续草稿。同一构建的定向复验通过，检查第一版只包含保存时的快照，后续编辑保持未保存并提交为子修订。初次网络事件失败单独保留。

同一提交的 GitHub Actions 已完成 [DOCX 原生浏览器与原引擎回归](https://github.com/ClassesOver/DyOffice/actions/runs/44972164512/job/137054101707)、[XLSX 原生浏览器、隔离 Worker 与 gateway 回归](https://github.com/ClassesOver/DyOffice/actions/runs/44972164512/job/137054101587)和 [PPTX 原生会话与包重开回归](https://github.com/ClassesOver/DyOffice/actions/runs/44972164426/job/137054101419)。PPTX 该作业覆盖原生包操作；四格式 Chromium 共用作业随后失败，三个失败均来自同一个工具清单测试文件。无数据源分析的夹具仍把依赖数据源的 `insert_data_result` 计入预期。

当前工作分支补齐 PPTX 手动插入与替换图片。原功能区打开浏览器文件选择器，后续走既有受授权图片变更与原生 PPTX 保存链。桥接回归先因接口不可用失败，再通过；包含取消、只读、无效图片和选择期间文稿变更的边界。最终补丁通过桥接与 Chromium 共 43 项。浏览器验证选择图片、替换后保持原框、下载字节和重开原生图片对象。原图片布局 23 项回归、Web PPTX 类型检查和浏览器依赖边界扫描通过。手动 BMP 已接入同一功能区与原生保存链。Chromium 核对浏览器解码的尺寸和像素、下载包中的原始 BMP 字节，以及重开后的原生图片对象。图片头单元测试 9 项、Web PPTX 与服务器及 Worker 类型检查、Slides 构建和 Web 依赖边界检查通过。

PPTX 图片粘贴复验覆盖键盘和功能区入口。桥接用例核对 JPEG、GIF、BMP、TIFF、WebP 和配套文字的选择顺序。Chromium 禁用异步剪贴板读取后，通过系统粘贴 PNG，再用浏览器粘贴事件传入 WebP。4×3 PNG 和 8×6 WebP 粘贴后的图片框均为 32×24（以 1280 像素宽画布计），居于幻灯片中央；用“插入图片”选择同一张 PNG 时，图片框为 4×3。保存包中的 PNG 像素及重开后的三个图片框均经核对。另将三张小图和一段音频一起拖至画布宽、高各三分之一处，保存重开后各对象中心仍位于落点，三张图片的短边均为 24 像素。另用剪贴板读取替身向功能区提供 5,225,526 字节的 BMP，保存包中的 BMP 与输入逐字节相同。网页图片粘贴和跨标签页粘贴可编辑形状也通过复验。[桥接用例](../../../apps/web/test/native-slides/bridge.test.mjs) [Chromium 保存与重开用例](../../../apps/web/test/native-slides/image-export.test.mjs)

PDF 本机 Chromium 套件 6 项全部通过，覆盖真实 OCR 保存与像素核对、页序和表单、选区与导航、原文与功能区编辑、保存回执恢复及受保护结构只读。使用测试模型响应的场景不计入真实模型验收。

固定候选 `ab22f217` 使用宿主 Codex CLI `0.169.0` 的原生二进制跑通了 Office 模型桥的隔离命令执行，以及 Chromium 中的原生 PDF 原文与审阅便笺修改、显式保存和重开。测试使用合成模型响应。通过 pnpm 启动脚本定位 CLI 时，命令执行因沙箱找不到实际二进制而失败。复验通过 `PATH` 直接定位同版本原生二进制，保留原隔离规则。SaaS 可用 `DYOFFICE_CODEX_PATH` 指定该二进制。

固定候选共用测试中，首页新建空白 PDF 在默认 5 秒断言内仍处于渲染阶段。定向复验沿用该候选的构建产物，为首屏 `ready` 状态使用 20 秒等待，通过了模型连接失败后重试、原文保存和按首个标题命名的检查。

Web 工作区通过 `/native-pdf/` 打开 PDF。缺少原生编辑器资产时，工作区提示下载原件。工作区 PDF 预览和开发原型的 `/pdf.html` 已移除。原生编辑器使用现有 PDF 保存、查询和 OCR 服务。Chromium 原生 PDF 定向用例通过 15 项，覆盖工作区打开、OCR、助手委派、图片编辑、保存回执和重开。原型 HTTP 与浏览器用例分别验证旧入口返回 404、PDF 导入后显示原生编辑器提示。 助手富文本用例已迁入工作区的原生编辑器 iframe，通过 1440px 与 390px 两种视口、明暗主题下的表格和代码块滚动回归。 T12 工作区回归验证已打开的原生 PDF 随设置切换明暗主题，通过文件菜单两次下载，字节与原始文件一致。

PDF 渲染与 OCR 专项复验共 6 项通过。复验核对导出成品的文本及渲染结果、加密文件的渲染限制、旧查看入口返回 404、宿主 OCR 文本定位，以及输入像素上限与修订授权。旧预览的 `/pdfjs/` 字体和字符映射路由已移除。原生编辑器的渲染资源随构建发布在 `/native-pdf/assets/pdfjs/`，由现有会话验证保护。

固定候选 `d90ea092` 的 F15 原生 PDF 用例两项通过。在浅色和深色 UI 分别通过助手在第一页面的印刷方框中加入勾选标记，显式保存并用原生文件菜单下载。下载字节与提交修订一致，PDFium 栅格确认第一页发生变化，含蓝色矩形的未编辑页像素保持一致。重开后勾选标记仍可作为图片对象选中，历史原件字节保留。[PDF 原生浏览器回归](../../../apps/web/test/local-browser/native-pdf-open.test.mjs)

签名样本 `signed-approval.pdf` 由 GenOffice 对一页合成文档使用临时自签证书生成，SHA-256 为 `4536d37d0dbaa4e30f188f486f14e049f91f256851c047085ada1e15a66364db`。Poppler `pdfsig -nocert` 验证签名完整并覆盖整份文档。Chromium 通过原生编辑器打开并由助手读取内容，在原 GenOffice 签名面板显示“签名完整，但签名人不受信任”，同时禁用编辑和保存。签名查询通过现有 PDF 子进程校验固定版本的原始字节。PostgreSQL 集成复验覆盖摘要不匹配、过期版本、跨账户及管理员访问和 CSRF。签名文件的下载字节及修订保持一致。签名面板说明工作区服务器的 TLS 根证书来源与吊销检查限制。更多签名类型、证书签署及其他外部阅读器样本仍待验。

在合入上游后的候选上，补装 Web CI 使用的 `fonts-noto-cjk` 后，PDF 表单生成、图片插入与替换、混合待保存操作和表单单元测试合计 14 项通过。本机原先回退到 Unifont，Fontkit 在计算部分 CJK 字形外观时抛错。该复验使用主机字体与本机子进程。

Chromium 全量复跑中的两条 PDF 用例原先在 5 秒内读取预览或轮询数据库版本。定向诊断确认功能区翻转请求成功后，擦除预览及页面像素可以在该期限之后到达。定向复验等待实际预览响应与提交回执，两条均通过。复验仍核对翻转像素、表单和原始版本，以及导入页内容、保存回执和成品页数。

Poppler 24.02.0 独立复开了三条 Chromium 用例保存的成品。第 1 页可以提取替换后的正文，原句不再出现在文本层。栅格化核对三个翻转后的图像像素。导入页内容与原有页面可提取。经用户确认生成的脱敏副本无法提取选中的邮箱，保留了其他邮箱和公开文字。相关浏览器用例同时核对了保存回执与历史原件。

固定候选的 PDF 仿射图片用例在共用跑批中出现保存失败，定向复验未复现。加入诊断后又用同一产物连续复验三次，三次均通过。复验证明两处图片裁剪只产生一次上传准备和一次提交，保存后可重开。Poppler 可独立提取原文和新增文本，并识别两张图片及其透明蒙版。该用例新增了保存阶段的 HTTP 状态、错误码和编辑器状态诊断。首次保存失败的具体原因仍待定位。

XLSX 本机套件通过 8 项，需真实模型的 1 项按配置跳过。已验证原生编辑保存与重开、透视表刷新、全工作簿查找、名称、图表、批量撤销与租约接管。修正数据源能力预期后，四格式助手工具清单 3 项全部通过。启用真实 PostgreSQL 数据源的浏览器用例及插入工具单元测试共 8 项通过，覆盖启用和未启用数据源时的工具注册边界。此修复的远端共用 CI 尚未运行。

宿主 Rust 补跑通过了下载最新原生快照，以及回执释放后保存后续编辑再下载。结构保存用例在浏览器拦截并重放回执的跑批中曾超时。定向复验通过真实 HTTPS 连接暂缓首个已提交的回执，核对了等待期间直接编辑与工具写入被拒绝、释放后能够继续编辑、后续修订未重放结构操作，以及下载成品中的两个数值。

XLSX 委派交付历史恢复新增了后台公式重算回归。浏览器在用户确认写入后、下载交付物时触发 Univer 公式计算通知，旧版本会拒绝该次写入。新版保持选区、编辑日志、版本和租约校验，同时允许纯计算通知与派生结果完成。新版 Chromium 通过从历史写入 J10、保存、校验 XLSX 原始内容并刷新重开，编辑器定向测试 8 项、Web 类型检查和 XLSX 构建通过。

`d8392ce2` 的四格式委派回归在 XLSX 明确显示“插入结果未确认”，此时 J10 仍是活动选区。应用重新载入视口时会复用常规范围写入命令，已有编辑日志使用载入标记区分这些写入。插入授权现使用同一标记，并继续核对实际编辑、选区、修订和租约。定向测试先复现载入造成的拒绝，修复后 9 项全部通过。[XLSX 插入单测](../../../apps/sheets/tests/analysis-insert.test.ts)

Chromium 回归在交付物下载期间释放真实的工作表载入请求。旧制品拒绝写入，J10 仍是活动选区且没有报告内容。只替换载入判断的临时副本通过。随后使用 `npm --prefix apps/web run build:sheets` 正常构建当前产品源码，再用相同的浏览器用例复跑，1 项通过。报告写入 J10，保存并刷新重开后可读回，A601 的源数据和历史原件均保留。固定候选的四格式全量跑批另行记录。[XLSX 委派交付浏览器回归](../../../apps/web/test/local-browser/assistant-dsh-delegation.test.mjs)

XLSX 的大型多附件合并保留用户当前工作表，避免 Univer 在导入时同步排版长文本。Chromium 的测试模型用例同时合并 BIFF XLS、预览截断的 XLSX 和 CSV，核对当前标签、原始修订、下载文件尾行及所有工作表重开。真实模型用例按配置跳过。定向单元测试 8 项、Web 类型检查及构建通过，原生结构变更保存另行通过 Chromium 复跑。

XLSX 外链保真用例从 Web 编辑普通单元格后保存、下载并重开。成品保留未修改的外链公式及缓存、工作簿中的引用、外链工作表缓存和目标关系部件。独立比较确认原始修订保持原字节。测试中的外部源监听器收到 0 次请求。 Web 的“公式 → 外部链接”复用原面板和工作簿子进程。Chromium 通过了显示链接地址与缓存工作表名称、拒绝跨账户读取和拒绝客户端传入路径，以及保存重开后再次显示同一链接的场景。

从保存的 XLSX 刷新网页查询时，服务端从指定修订读取连接定义并按既有外网访问规则获取表格。Chromium 定向复验通过普通和已解锁工作簿的查询结果保存与重开，并核对连接定义和历史原件字节。PostgreSQL 集成复验确认借用其他会话的解锁凭据无法发起查询，刷新途中重新锁定时结果也无法返回。[工作簿查询用例](../../../apps/web/test/native-sheets/entry.test.mjs) [解锁授权用例](../../../apps/web/test/native-sheets/service.test.mjs)

断开外链复用工作簿保存与修订链。确认后使用已保存版本的公式缓存写入字面值，并以新版本重开网格。保存、编辑准入及面板定向单测共 51 项通过，包含只读面板仍显示外链信息。网关外链操作回归 8 项通过，覆盖保留其他外链及拒绝会留下悬空引用的断开操作。保存期间新完成的编辑仍留在当前会话中，待单独保存。

Chromium 专项通过 Web 功能区断开外链。确认前文件版本保持不变，确认后只生成一个修订。保存的 `G3` 由外链公式变为数值 `84`，对应关系和缓存部件从新版本移除，其他编辑在重开后仍存在。旧修订保持原字节，外部源监听器收到 0 次请求。真实 PostgreSQL 下，Node 子进程夹具以及 systemd 隔离的宿主 Rust 与工作簿网关分别通过同一用例。

外链列表读取失败现会显示明确提示。专项在断开后的第一次列表读取注入 HTTP 503，确认界面提示读取失败。重新打开面板时验证真实请求成功，才核对空列表。Node 子进程夹具和 systemd 宿主原生路径均通过，网格重开、单个新修订及成品公式缓存检查同时通过。

在 `64e72d80` 上以宿主 Rust 复跑 GenOffice CLI 的 8 项工作簿外链对照。刷新后 `[2]Sheet1!A1*2` 的缓存从 84 变成 20，公式保留，缺失源的缓存保留。断开其中一条外链后，对应公式变成字面值，剩余外链重新编号。桌面 MCP 适配层的 14 项用例也通过，其中外链测试使用模拟 CLI。Web 刷新与换源仍待实现，验收需要基于调用者可读取的工作区源文件，核对保存成品里的缓存、公式及修订。原始 OOXML 中的路径和 URL 在现有 Web 路径中只作为元数据显示。[桌面 CLI 对照](../../../packages/cli/tests/xlsx-links.test.ts) [MCP 适配层](../../../apps/shell/tests/mcp/sheets-tools.test.ts)

Web 新增外链刷新预览。调用传入目标保存修订，并按链接编号指定源文件 ID 和保存修订。服务端读取用户可访问的源工作簿，Rust 在宿主隔离进程中使用这些暂存字节计算。没有指定来源的链接保留旧缓存，原始包中的路径和 URL 不用于查找或请求。无 Docker 的 systemd 回归验证同一条公式在无绑定时返回缓存 84，指定来源后返回 25，公式文本一致。Rust 全部 328 项和宿主隔离套件全部 97 项通过。PostgreSQL HTTP 回归核对了跨账户、修订不匹配、传路径、重复编号和计算期间源文件进入回收站。预览不生成新修订，Web 编辑器保存、换源和 Node 工作簿执行路径仍待接入。[权限与修订回归](../../../apps/web/test/native-sheets/service.test.mjs) [宿主隔离回归](../../../apps/web/test/host-native/process.test.mjs)

Rust 路径的原生“公式 → 外部链接”已接入工作区换源和保存式刷新。换源保存指向所选工作簿当时修订的同站下载链接。后续 Web 刷新依据同一文件 ID 选取当前保存修订，向原生计算进程提交获授权的字节。Chromium 在无 Docker 的 systemd 宿主上验证换源生成一个修订，公式与缓存 84 保留，链接可下载正确源文件。刷新生成一个新修订，`G3` 的公式保持 `[1]Catalog!$A$1`，缓存变成 37，已授权下载接口返回该修订原字节，重开显示 37。断开后 37 保留为普通数值，原始外部地址收到 0 次请求。一轮紧接刷新点击工具栏下载时下载被取消，独立的修订下载接口验证通过。Node 路径的换源和刷新、桌面 MCP 工具的 Web 对应入口当时仍待验。[Chromium 成品回归](../../../apps/web/test/local-browser/sheets-external-links.test.mjs)

工具栏下载取消已通过占满两个共享传输名额复现。旧流程的下载返回 HTTP 503。修复后“保存并下载”使用已确认的修订进入原有有界等待队列。Chromium 在同样条件下收到 HTTP 200，下载字节与刷新后保存修订一致，下载未生成额外修订。后台读取在名额占满时仍返回 HTTP 503。真实 PostgreSQL 复验核对不同会话并发下的上传、下载和跨账户访问拒绝。夹具曾用同一凭据长时间暂停读取，后续请求在进入传输队列前触发了独立的 PostgreSQL 凭据锁超时。[Chromium 下载回归](../../../apps/web/test/local-browser/sheets-external-links.test.mjs) [传输与权限回归](../../../apps/web/test/local-integration/files.test.mjs)

混合模式使用 Node 打开、读取和保存，使用单独校验的 Rust 进程计算外链。原生 Chromium 用例在该模式完成换源、刷新、下载、重开和断开。签入的源修订与公式保留，`G3` 缓存从 84 变成 37，重开仍为 37，断开后保留 37 字面值。当时纯 Node 配置仅提供查看与断开。[混合模式构建和配置](t09-runtime.md) [三条运行路径的浏览器回归](../../../apps/web/test/local-browser/sheets-external-links.test.mjs)

默认 SaaS 构建已加入同一工作簿引擎的 WASI 产物。Node 在独立进程中执行，使用现有文件及时间限额。真实服务器在未配置原生可执行文件时自动启用该产物。Linux 无 Docker 的 Chromium 验证了换源、刷新存盘、传输繁忙时下载、重开和断开，`G3` 原公式保持，缓存由 84 更新为 37。另验证了跨平台子进程启动和刷新请求、服务端类型及 6 项 SaaS 入口合同。当时仅构建编辑器和 gateway 的 Node 部署提供列表与断开。[启动配置](t09-runtime.md) [Chromium 成品回归](../../../apps/web/test/local-browser/sheets-external-links.test.mjs)

PPTX 的 View → Slide Master 已接入原 GenOffice 母版与版式编辑，包括文字、形状、位置、填充和描边。原生会话回归 31 项通过，核对继承、事务历史、稳定对象 ID、原生重开和未修改包部件。服务端路由回归通过，检查当前文件租约、版本和编辑代数；Chromium 通过功能区进入母版，鼠标绘制文本框、输入、保存并在下载文件的真实母版 XML 中核对文字。Web 桥接及隔离子进程回归共 66 项通过，同时恢复了 GenOffice 对不完整主题只显示可用强调色的行为。生产隔离仍待验。

PPTX 文件菜单已支持 PNG/JPG 导出。Web 使用同一套 GenOffice 画布逐页渲染，下载保留原命名顺序的 ZIP。Chromium 验证两种图像格式、隐藏页排除、两倍渲染尺寸、ZIP 条目名和源文档版本及字节保持不变。原图片命名测试 5 项、PPTX 类型检查和 Web 依赖边界检查通过，新增用例已接入 Web CI。

固定候选 `d90ea092` 的 F15 PPTX 两项用例通过。浅色和深色 UI 导出的同格式可见页图片逐字节一致，隐藏页均被排除，导出没有生成文件修订。在两种主题下插入同一填充色的矩形，经原生链路保存并下载。下载成品的 OOXML 均包含真实矩形和色值 `A14173`，未编辑幻灯片、文稿主题及历史原件的字节保持一致。重开后两个矩形都可继续修改填充色。[PPTX 保存与图片导出回归](../../../apps/web/test/native-slides/image-export.test.mjs)

PPTX 的 F14 修改密码保护通过原生会话复验。对照候选 `d8392ce2` 会保留 `p:modifyVerifier` 字段并提交修改后的正文。修复后识别到验证器的演示文稿可渲染和浏览，原生编辑及保存请求返回 403，原件与修订保持一致。原生会话及保存专项 32 项全部通过。Chromium 三项通过，覆盖只读提示、保存按钮禁用、原件下载，以及普通 PPTX 图片导出和原生对象编辑保存。该候选的 Web 界面尚未接入修改密码解锁。[Microsoft PresentationML 修改保护说明](https://learn.microsoft.com/en-us/dotnet/api/documentformat.openxml.presentation.modificationverifier?view=openxml-3.0.1) [PPTX 原生保存与下载用例](../../../apps/web/test/native-slides/image-export.test.mjs)

在 Node `24.22.3` 上复跑制品、IPC 协议和启动边界，共 43 项通过。使用实际构建的 PPTX 子进程打开带修改密码的合成样本，严格校验后的大纲仅包含 `writeProtected: true`，编辑和导出均返回 `PPTX_WRITE_PROTECTED`。旧格式大纲仍能通过校验。制品清单保留 `runtimeApproved: false`。[PPTX 制品 IPC 用例](../../../apps/web/test/runtime-artifacts/pptx-candidate-ipc.test.mjs) [IPC 协议用例](../../../apps/web/test/sandbox/document-contract.test.mjs)

`99fc6d7e` 的 Chromium 定向复验通过 PPTX 修改密码流程。解锁前只能下载原件，下载字节和原修订未变。错误密码保持只读，正确密码允许修改备注并保存新修订。新修订保留原修改密码验证器，刷新后再次显示只读状态，备注可从原生编辑器读回。独立验证器测试也通过 ISO、PowerPoint 旧格式及不支持参数的拒绝用例。[PPTX 浏览器复验](../../../apps/web/test/native-slides/image-export.test.mjs) [修改密码验证器用例](../../../apps/web/test/native-slides/modify-password.test.mjs)

合入上游 `6e92710c` 后，PPTX 功能区可以选择 TIFF。Web 原生会话复用 GenOffice 解码器生成 PNG 预览，限制解码为 16,777,216 像素、单张 PNG 输出为 8 MiB。Chromium 通过功能区插入 TIFF，核对预览尺寸和像素、下载包中的 TIFF 原始字节和重开结果。同次 Chromium 复跑通过 TIFF 原生往返和 PNG/JPG 导出两项。PPTX 原生会话、解码和识别共 42 项，独立 PPTX CI 夹具本地运行 56 项，Web 桥接及测试子进程共 66 项全部通过。完整 SaaS 构建、服务端及 Web PPTX 类型检查也通过。

固定候选 `d90ea092` 的 `bridge`、`service` 与 `session-host` 套件共 74 项全部通过，覆盖保存身份、母版和原生对象、历史批次及撤销、范围检查、代数与会话限制。该组结果来自 Web 适配和测试宿主，正式执行后端另行验收。

运行时制品和执行边界专项在 Node `24.22.3` 上共 44 项全部通过。PPTX 测试验证模块构建、真实 IPC 保存重开、固定制品校验和篡改拒绝。非提升安装布局的测试夹具补齐了 `apps/slides` 的包清单，Node 使用字节已对照且只有一个硬链接的本机副本。PDF 制品与启动边界也通过。候选制品保持未授权状态。正式执行后端缺失时，生产本地入口在监听前拒绝启动。

旧候选的四格式 Chromium 共用套件运行了 109 项，通过 96 项、失败 6 项、跳过 7 项。失败集中在 XLSX 委派交付、附件合并以及 PDF 表单与图片编辑。新版 F01–F04 的原生 Web 保存和重开结果见 [四格式核心复验](#四格式核心保存与重开复验)。

开发过程中的 Chromium 共用诊断跑批结束，共 87 项，77 项通过、3 项失败、7 项按配置跳过。失败项为 PDF 助手富文本面板、图片预览及页面导入保存。三个场景均已在原生入口上定向复验通过。该次跑批期间工作树和构建产物有更新，单一候选提交的完整复跑仍待完成。

固定候选 `ab22f217` 的四编辑器助手用例在 XLSX 导航等待全页 `load` 时超时。定向复验沿用候选产物，导航等待文档响应提交，随后按各编辑器实际就绪状态验证面板、草稿、交互和连接失败恢复。四个编辑器均通过该用例。

四编辑器数据源用例也在等待 XLSX 全页 `load` 时超时。对同一产物按助手就绪状态复验后通过，覆盖真实 PostgreSQL 中的授权表读取、Python 使用已固定的查询结果生成 PNG、刷新后取得新数据，以及四个编辑器各自提供的数据源工具。

固定候选 `ab22f217` 的完整 Chromium 套件在无 Docker 的宿主环境结束，共 88 项，77 项通过、4 项失败、7 项按配置跳过。失败项为首页空白 PDF 首屏、四编辑器助手交互、四编辑器数据源分析和 PDF 仿射图片保存。四个场景的定向复验均通过，首次仿射图片保存失败尚未定位。跳过的内置 Codex 合成模型场景已单独通过，另 6 项依赖真实模型配置。该跑批早于 XLSX 断开外链和后续测试同步改动，不能作为更新候选的完整通过记录。

固定候选 `d90ea092` 从独立源码归档安装锁定依赖并完成 `npm run build:saas`。随后在无 Docker 的宿主环境串行执行 49 个 Chromium 测试文件，最终 88 项中 81 项通过、0 项失败、7 项跳过。上一候选四个失败场景在同一跑批内全部通过。本轮也通过了 XLSX 外链断开、原生 PDF 永久脱敏副本和 PPTX 画幅、编辑对象及母版保存重开。跳过项为 6 个需真实模型配置的用例和 1 个需显式启用本机 Codex 的用例。F15 和 Word 样式批注补测使用该候选的四格式构建产物。此后加入的 Node XLSX 保护修复单独取证。真实模型、正式执行环境另取证据。

固定候选 `d8392ce2` 从独立源码归档完成 SaaS 构建，随后串行运行 49 个 Chromium 测试文件。90 项中 82 项通过、1 项失败、7 项跳过。唯一失败是外部委派交付从历史记录写入 XLSX。`2c013293` 的修复通过正常构建的浏览器定向复验。包含新增回归的固定候选 `89df7aa6` 单独执行全量跑批。

`89df7aa6` 的浏览器跑批共 91 项，83 项通过、1 项失败、7 项跳过。XLSX 历史交付回归通过。原生 PDF 助手交接在追问后 15 秒仍处于 `answering`，该次用例失败。沿用同一候选构建产物，原版用例独立复跑通过。带诊断日志的定向复跑也通过，搜索、改写原文、添加便笺和回复四项工具均成功，追问发出 12.21 秒后收到已保存回执。[PDF 交接浏览器用例](../../../apps/web/test/local-browser/dsh-office-handoff.test.mjs)

PR 候选 `15a0ed5e` 的 GitHub Actions 成功执行了四格式 Chromium 步骤，包含原版 PDF 助手交接用例。这两次候选之间的改动涉及独立 Web 锁文件、验收记录和导航及服务端测试，PDF 助手交接代码与浏览器用例相同。`89df7aa6` 的本地跑批仍保留首次超时记录。[GitHub 四格式 Chromium 验证](https://github.com/ClassesOver/DyOffice/actions/runs/45005639852/job/137156502751)

候选 `d90ea092` 显式启用本机 Codex CLI `0.169.0` 后，跳过的原生 PDF 内置 Codex 用例单独复跑通过。固定模型驱动实际委派和计算，原生编辑器在一次显式保存中提交原文与已有批注的修改，重开后读回结果。此证据使用合成模型响应。[原生 PDF Codex 回归](../../../apps/web/test/local-browser/native-pdf-harness.test.mjs)

候选 `cb95ad42` 的 PostgreSQL 与 RustFS 保存门禁共 71 项全部通过。四格式的保存准备、不可变原件与回执重放分别验证。共用门禁覆盖同基线并发单一胜者、幂等键绑定、事务回滚、对象损坏、历史恢复为子修订、旧租约及撤销会话的拒绝，以及跨账户和配置管理员的 RLS 边界。该结果对应服务端和存储验证，四格式浏览器完整回归与桌面复开分别记录。

固定候选 `d90ea092` 的 PostgreSQL 与 RustFS 保存专项 58 项全部通过，含四格式实际成品存取以及版本提交、租约、回执、权限和历史恢复。XLSX 原生专项初次执行 114 项，112 项通过、1 项失败、1 项真实模型用例跳过。失败项使用的测试夹具缺少 Univer 当前工作表和同步插表接口。补齐夹具后，混合附件用例在同一构建上定向通过，覆盖原 XLS、XLSM、XLSX、CSV 和 TSV 的原始内容、保存重开及保持原工作表选中。

固定候选 `d8392ce2` 的 T09 原生专项串行运行 26 个测试文件，共 117 项，116 项通过，0 项失败，1 项需真实模型配置而跳过。通过项覆盖 Node 和原生 Rust 的 XLSX 工作流、编辑保护、两种主题下公式和图表保存、未提交编辑的下载及回执恢复、混合附件保存重开，以及原生执行边界的所有权和撤销检查。

文件导入和存储专项共 35 项全部通过，含真实 RustFS。四格式按包内结构识别并校验原始字节。伪扩展名、归档路径越界、超额解压、损坏结构及不支持的加密输入被拒绝。解析超时与并发达到上限后，健康文件仍可继续验证。Web 依赖边界扫描检查 1,556 个文件，未发现违规引用。

F16 的 T12 Chromium 用例在固定候选 `d8392ce2` 上通过，覆盖文件夹、收藏、最近打开、回收站恢复及切换账户后的隔离。另有 5 项 PostgreSQL 集成用例通过。把不同内容的两个 DOCX 改为同名并回收、恢复其中一个后，两个文件仍保持各自的原修订与字节。跨账户及配置管理员的重命名被拒绝，文件名中的路径分隔符和异格式扩展名也被拒绝。[工作区 Chromium 用例](../../../apps/web/test/local-browser/t12-workspace-settings.test.mjs) [文件与修订集成用例](../../../apps/web/test/local-integration/files.test.mjs) [工作区权限集成用例](../../../apps/web/test/local-integration/workspace.test.mjs)

对浏览器验收包中的成品补做了独立复开。LibreOffice 24.2.7.2 在隔离目录和断网进程中读取了 DOCX、XLSX 和 PPTX。Writer 渲染结果包含新增段落、原生表格文字和中文剪贴板内容。Calc 读取 `A2=21.25`、`B2=42.5` 和 `G3=84`。在合成控制副本中把 `A2` 改为 `22` 并保留旧公式缓存 `42.5`，强制重算后 `B2=44` 且 `G3=84`。Impress 渲染出三页 4:3 幻灯片，保留标题文字、Revenue 图表和母版文字。Poppler 独立读取 PDF 的原文、新增文本与两张裁剪图片。

三个 OOXML 样本也通过了 LibreOffice 另存。通过系统调用追踪定位了首次 Calc 失败，补齐隔离运行时的 `libsal_textenclo.so` 链接后，上游对照和验收样本均可另存为 XLSX。成品保留 `B2` 公式和值、`G3` 数值以及已断开外链的状态。Writer 另存保留段落与两行可编辑表格，另存产物省略了 Web 成品中的自定义 XML。Impress 另存保留三页 4:3 幻灯片、可编辑图表、文字与母版。三个 Web 成品的原字节均通过 SHA-256 对照。

## T19 外部 MCP 读取

`POST /api/v1/mcp/read-grants` 通过已登录会话和 CSRF 校验签发只读 Bearer 凭据。请求需提供 `fileId` 和 `revision`，响应提供 `id`、`token` 和 `expiresAt`。凭据绑定部署、签发会话和指定修订，数据库仅存储摘要。所有者可用 `DELETE /api/v1/mcp/read-grants/{id}` 撤销。部署前需要应用迁移 0048 并同步运行角色权限。

`/mcp` 的 `read_saved_document` 已验证从 DOCX、XLSX、PPTX 和 PDF 读取保存内容。跨账户及未授权修订被拒绝。XLSX 跳过隐藏的工作表、行和列。PPTX 跳过隐藏页和含隐藏形状的页面，并省略讲稿备注。DOCX 检出隐藏文字标记时拒绝读取。PDF 对裁剪、遮挡、透明图层或其他无法从文本层确认可见性的情况拒绝读取。隐藏内容测试覆盖这四种格式。[HTTP 集成测试](../../../apps/web/test/local-integration/mcp-http.test.mjs) [凭据集成测试](../../../apps/web/test/local-integration/mcp-read-grants.test.mjs)

现代 `2026-07-28` 和兼容 `2025-11-25` 已分别通过官方 TypeScript SDK 2.4.0 和 1.32.1 的读取及重连验证。T19 的编辑、保存、OAuth、隔离的开发测试入口及目标 Harness 完整流程仍待验收。

### MCP 原生 PDF 页面旋转

已登录的文档所有者可通过 `POST /api/v1/mcp/pdf-rotation-grants` 批准当前保存修订的 `fileId`、`revision`、`pages` 和 `degrees`。外部工具 `rotate_pdf_pages` 使用这一组参数在原生 PDF 子进程中执行，并通过 T06 保存链路发布一条新修订。回执与新修订在同一事务中提交。相同授权及参数重试时返回原回执，凭据可读取原修订和该操作生成的修订。应用迁移 0049 后需同步数据库运行角色权限。

本地测试下载并重新打开成品，核对目标页旋转、其他页角度和旧修订原始字节。测试还覆盖跨账户授权、参数越权、活跃编辑租约、同名幂等键冒充回执、并发重试以及提交前取消。现代请求断线和旧协议显式取消均在对象验证阶段触发回滚。官方 SDK 1.32.1 和 2.4.0 实测保存与重连取回回执。[PDF MCP 集成测试](../../../apps/web/test/local-integration/mcp-pdf-rotation.test.mjs)

Codex App Server 0.169.0 实际使用 `2025-06-18` 握手。服务端把协商版本固定到对应会话，每次请求继续校验 Bearer。通过 Codex 的 `mcpServer/tool/call` 实测授权旋转、保存、读取和客户端重启后恢复同一回执，下载成品复开确认旋转 90 度。付费模型驱动的 CLI 尝试未产生已完成的工具调用。[协议会话回归](../../../apps/web/test/local-integration/mcp-http.test.mjs)

### MCP 原生 XLSX 单元格写入

文档所有者通过 `POST /api/v1/mcp/xlsx-cell-grants` 批准指定保存修订的工作表 ID、零基行列和字面值。外部工具 `set_xlsx_cells` 支持数字、文本、布尔值和清空。服务端复用 XLSX 保存引擎及 T06 修订流程，提交保存文件和同一事务的回执。重复相同授权操作返回原回执。部署需应用迁移 0050 并同步运行角色权限。升级回归保留此前签发的 PDF 授权及回执。[XLSX MCP 集成测试](../../../apps/web/test/local-integration/mcp-xlsx-cells.test.mjs) [数据库升级回归](../../../apps/web/test/local-integration/joint-migrations-roles.test.mjs)

实际保存成品复开读到 `A2=21.25`，公式形态的新增文字仍是字面量，布尔值及清空已写入，`B2` 的原公式和自定义 XML 保留。该轮成品标记为打开时重算，仍带旧公式缓存。WASI 对该成品实算得 `B2=42.5`。只配置 Node 工作簿读取器的部署关闭重算接口。含歧义工作表 XML 及多个工作表共用同一部件的样本均拒绝保存，未生成新修订。[引擎入口回归](../../../apps/web/test/native-sheets/runtime.test.mjs)

Codex App Server 0.169.0 通过真实 MCP 客户端执行写入与读取。重启客户端后重复操作获得同一修订回执，下载成品核对 `A2=21.25`。断网环境中的 LibreOffice Calc 24.2.7.2 打开并另存该成品。默认配置保留旧缓存 `B2=999`，打开时显式启用 OOXML 重算后另存得到 `B2=42.5`，原公式仍为 `A2*2`，原文件哈希保持一致。

后续 MCP 保存修复复用原生 XLSX 重算，在发布同一修订前更新受写入影响且原生审计可确认的缓存。PostgreSQL 和 WASI 集成用例直接读取下载包中的 OOXML，核对 `B2=A2*2` 缓存 `42.5`、定义名称公式缓存 `28.75`、跨表公式缓存 `22.25` 及布尔缓存 `t="b"` 和 `1`，并验证单元格扩展、独立旧缓存、`RAND()` 及其依赖缓存得到保留。原生读取已保存修订也返回 `42.5`。超长或空文本结果、原生审计无法确认的错误、数组溢出、1904 日期系统及未完整索引的工作簿沿用打开时重算。只有 Node 读取器的配置同样沿用打开时重算。[MCP 保存成品回归](../../../apps/web/test/local-integration/mcp-xlsx-cells.test.mjs)

### MCP 原生 PPTX 讲稿备注

所有者通过 `POST /api/v1/mcp/pptx-notes-grants` 批准指定保存修订的零基页号及备注文本。工具 `set_pptx_notes` 复用 GenOffice 原生事务和 T06 保存，接受以 LF 分隔的多行文字，空字符串清空备注。文本末尾的空行在授权时拒绝，因为原生读取会省略这些空行。普通保存修订文本工具仍省略所有讲稿备注。迁移 0051 保留此前的 PDF、XLSX 授权和回执格式。

集成用例从下载成品原生重开，核对目标页的中文多行备注、清空及其他页备注。幻灯片、母版和版式部件逐字节对照，未修改页保留自定义 XML 前缀和原可见文字。保存会保留合法 XML 注释，只修改真正的备注节点。多页共用同一备注部件时拒绝写入。用例还核对跨账户、越权参数、活跃编辑租约、取消后原修订保持及重试。[PPTX MCP 集成测试](../../../apps/web/test/local-integration/mcp-pptx-notes.test.mjs)

Codex App Server 0.169.0 通过实际 MCP 客户端写入讲稿、读取保存修订，并在重启后取回同一回执。下载成品由原生引擎重开，核对目标页的备注与幻灯片部件字节。该用例直接调用工具 RPC。

### MCP 原生 DOCX 段落文字

所有者通过 `POST /api/v1/mcp/docx-paragraph-grants` 批准一个保存修订中的正文段落编号、完整原文和替换文字。工具 `replace_docx_paragraph_text` 在有界 Worker 中应用现有 DOCX 段落补丁和原生保存。段落属性、未改文字的格式、邻段和其余包部件通过成品核对。字段、批注范围、隐藏内容及受保护文档的处理遵循授权检查，暂不通过这一文字工具修改。迁移 0052 保留已有 PDF、XLSX 和 PPTX 授权以及保存回执。

集成用例覆盖跨段落字段、非默认路径的保护设置、XML 命名空间、主文档关系和实体字面量。成品经原生引擎重开，核对中文与符号文字以及分处不同格式的文字范围。Codex App Server 0.169.0 通过实际 MCP 客户端写入、读取并在重启后取回同一回执。该用例直接调用工具 RPC。[DOCX MCP 集成测试](../../../apps/web/test/local-integration/mcp-docx-paragraph.test.mjs)
