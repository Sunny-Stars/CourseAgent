# CourseAgent 开发与交付

Windows x64 · 源码基线 [openai/codex 52baeae2](https://github.com/openai/codex/tree/52baeae2e1fde193e0f879f33ba5c5e39d385686)

本机保留的运行版本位于 `交付/修复版-答案恢复/CourseAgent/agent.exe`，同一版本的完整运行包在 `交付/修复版-答案恢复/CourseAgent-Windows-x64.zip`。请保留整个 CourseAgent 目录。本地交付文件不纳入源码仓库。下文的 `交付/CourseAgent` 指重新构建时的默认输出目录。参考[用户说明](USAGE.md)。

## 最终答案保护与复测

当模型调用未注册工具时，整个异常批次都不执行。如果仍有预算，沿用单次无工具补答。短文本清理仅在明确要求单独输出时运行，记录修改前的输出。检索回传解析支持带 Wall time 和 Output 前缀的命令行格式。至少两次成功读页，且搜索结果全部来自已见链接时，提示模型比较候选项。提醒不阻止进一步检索。交付版本保持平台的模型配置，独立本地模拟器的思考模式不影响正式运行。

`src/answers.ts` 区分普通文本、调用标记和调用 JSON。网关在转交给 Codex 前检查，结果导出时再检查。只有模型返回的合法结构化调用才走工具通道，程序不会把普通文本还原成命令。连续取得多次搜索结果却没有打开网页时，程序至多提示一次可查阅原文，具体行动由模型选择。

无效收尾可在同一任务的时间和请求预算内向原网关补问一次，保留原始输入、图片和观测。Trace 的 `chat/completions` 记录被拒请求的用量与原因，`answer_repair` 标记补问。未执行的调用不计入工具配对。连续异常时退出且不生成提交结果。

运行 `python -B -X utf8 delivery/check_answers.py` 做离线集成测试。可选参数 `--traces` 指定本地对照 ZIP，仅取 01 至 08 目录里的末轮文本，使用合成问题和随机数验证真实 CLI 的输出。日志原文不写入源码、报告或运行包。交付审计还会比对测试时的 TypeScript 文件摘要以及两个压缩包内的实际文件。

## 各部分如何协作

| 源码 | 功能 |
|---|---|
| `delivery/src/launcher.rs` | Windows x64 原生入口、管道传参、进程树管理、硬超时 |
| `delivery/src/timing.ts` | 使用启动器传入的工作预算，临近截止时收尾，失败时保留不含正文的诊断摘要 |
| `delivery/src/main.ts` | 每题私有目录、课程版 Codex CLI、可信技能加载、模型端点和工具注册 |
| `delivery/src/protocol.ts` | 一次性回环网关、首部精简、历史校验、原生工具 ID、脱敏 JSONL 和 Runner 结果 |
| `delivery/src/attachments.ts` | 带签名附件的下载、限量、编号、临时文件和图像输入 |
| `lab/m5/web` | 独立网页服务、受检网络访问、Tavily、Firecrawl、浏览器、图片及 PDF |
| `lab/m5/runtime` | 按题创建 Python venv、预下载 wheel、SHA-256 校验和任务结束清理 |
| `lab/m5/skills` | 固定版本和校验值的五项技能，按需读取说明及参考资料 |
| `codex-dev/codex-rs/core/src/client/course_chat.rs` | 把课程 Chat Completions 接到 Codex 原生循环。另见同名目录的 control.rs 和 plan.md |
| `delivery/acceptance.py`、`delivery/bench.py` | 开发机的程序级验收及合成题测试。独立于提交包 |
| `delivery/trace_report.py` | 离线校验客户端 JSONL，导出带折叠详情的 HTML |

## 从源码复现

完整实训目录已经含改造后的 Codex 工作树。若只拿到源码 ZIP，请解压至新的空目录。压缩包的 `overlay/codex-dev` 只含本项目相对于基线的修改文件，需配合对应的上游提交。以下命令仅针对新的空工作树。不要把 overlay 直接覆盖到已有未保存改动的目录。

```powershell
git init codex-dev
git -C codex-dev remote add origin https://github.com/openai/codex.git
git -C codex-dev fetch --depth 1 origin 52baeae2e1fde193e0f879f33ba5c5e39d385686
git -C codex-dev switch -c training/deepseek FETCH_HEAD
Copy-Item -Path .\overlay\codex-dev\* -Destination .\codex-dev -Recurse -Force
```

开发机需要 Rust MSVC 1.99.1、Visual Studio C++ 构建工具及 Windows SDK、CMake、Ninja、Git、Node.js 24.24.0 x64、npm、Python 3.14 x64、Pillow 和 OpenSSL 3。优先使用 VS x64 开发者终端。构建脚本使用 R 盘短路径指向现有 Cargo 缓存，若有其他映射会拒绝继续。初次构建上游依赖的耗时及磁盘占用较大。分发包运行时无需这些编译工具。

```powershell
.\lab\m2\build.cmd package
npm.cmd --prefix lab/m5/web ci --ignore-scripts
npm.cmd --prefix lab/m5/runtime ci --ignore-scripts
npm.cmd --prefix delivery ci --ignore-scripts
npm.cmd --prefix delivery run check
python -B -X utf8 delivery/build.py all
python -B -X utf8 delivery/check_package.py
```

`build.py deps` 组装依赖，`stage` 刷新源码和启动器，`zip` 生成带 SHA-256 清单的压缩包。重建使用独立、干净的输出目录，切勿将个人文件、私有证书和配置放入输出树。依赖归档下载后会核对 SHA-256，npm 使用 lock 文件。NuGet CPython 3.14.6、Pillow 12.3.0 和 pypdfium2 5.15.2 固定版本。Node 使用构建机的 node.exe 及相邻 LICENSE。取消构建后如需清理映射，可先用 subst 核对 R 盘仅为本构建占用，再运行 `subst R: /D`。

## 验收和本地评测

```powershell
npm.cmd --prefix delivery test
npm.cmd --prefix lab/m5/web test
npm.cmd --prefix lab/m5/runtime test
python -B -X utf8 delivery/acceptance.py
python -B -X utf8 delivery/check_timing.py
python -B -X utf8 delivery/check_slow.py --full
python -B -X utf8 delivery/check_tools.py
python -B -X utf8 delivery/bench.py
```

check_slow.py --full 用回环网关模拟连续慢请求和故障。该项需约 150 秒，结果写入 reports/slow.json。check_timing.py 另测总超时和短时收尾。均不调用真实答题模型。

程序级测试直接运行可执行文件。模型由回环测试服务模拟，工具、网络代理协议、沙箱、临时文件、图片转换和轨迹均在真实程序中执行。30 项包括 7 个必须拒绝的异常场景。另有 20 道合成题，开发组和保留组各 10 道，覆盖平方和、乱序表格关联、图片柱状图、PDF 图表和文件产出。两组共用生成逻辑，结果用于回归。合成测试的响应器按脚本调用工具并读取真实结果，图表由测试响应器读回渲染图。它不能证明大模型看图或自主编程准确率。使用 `--seed` 可以产生不同实例。

`acceptance.py --public` 实测 Tavily 搜索、按来源编号直读和 Tavily Extract 提取 IANA 原文，可能消耗检索额度。`acceptance.py --packages` 访问公开 PyPI 并验证包只在该题可用。两条命令仍使用本地模拟模型。Firecrawl 缺少密钥时只验证模拟服务协议。真实模型调用和正式榜单不包含在自检、构建和上述测试中。

在实训目录中，`delivery/reports` 存放验证结果。`python -B -X utf8 delivery/publish.py` 汇总报告和源码包。外发前再次检查实际文件及许可证。源码 ZIP 不包含 Git 私有数据、历史题目、模型轨迹、测试凭据、开发机依赖缓存和上游完整源码。

## 技能与工具调度

网关保持与题目无关的稳定前缀。首轮保留 PowerShell、输入输出、隐私与证据要求，再从本题已校验的技能元数据生成简介。工具先展示终端、会话、补丁和看图，再列网页、技能和包管理。每道题可以零技能调用，也可以直接通过 skills_read 读取一份正文或继续读取参考资料。选择由模型作出，程序不匹配题目关键词。长对话压缩较早的普通工具输出，保留原有工具调用 ID。

- [Agent Skills 分层规范](https://agentskills.io/specification#progressive-disclosure) 提供元数据、正文和可选资源的组织方式。
- [Vercel agent-browser](https://github.com/vercel-labs/agent-browser/blob/335ab46ba904ae5f899f7024edbcd93d2464e705/skills/agent-browser/SKILL.md) 的发现入口和按需参考页用于设计 browser-evidence。本地重写为现有 fetch_url 和临时浏览器支持的只读流程，无需安装上游 CLI。
- [Matt Pocock research](https://github.com/mattpocock/skills/blob/688f28b1fffc493a91d0d92f4a41ec1a8a853194/skills/engineering/research/SKILL.md) 的一手来源核查方法用于 research。本地增加多条件交叉核对与证据缺口处理。
- 编程和验证技能沿用 [Superpowers](https://github.com/obra/superpowers) 与 [Matt Pocock skills](https://github.com/mattpocock/skills)。仓库快照、许可、文件校验值见 [skills.lock.json](../lab/m5/skills/skills.lock.json)。仓库收藏数仅作筛选参考。

交付报告要求三组原生回归使用运行包中的 Codex。check_tools.py 会在各自子进程传入 HB_VERIFY_RELEASE=1。独立实验仍默认使用开发版。生成报告时，把三组 npm test 的 UTF-8 输出分别保存到 delivery/reports 下的 protocol.log、web.log 和 runtime.log，依次完成程序级测试、合成题、联网页面和依赖测试、打包解压复测及 publish.py。

## 小批量网页评测

下面的命令从固定版本的 [WebWalkerQA](https://huggingface.co/datasets/callanwu/WebWalkerQA/tree/c7ab3329a2a4a35ca569fdca369b61a3d1787e5b) main 随机抽取 5 道中文题，无难度过滤。首次运行下载公开文件并校验摘要，此后读本地缓存。换一批请换目录名，指定 --seed 可复现。使用 --source 指定本地 JSONL 时，每行应含 question 和 answer，可加 --language all 忽略语言标签。

~~~powershell
python -B -X utf8 delivery/web_lab.py sample delivery/.cache/practice-A --size 5
python -B -X utf8 delivery/check_web_lab.py
~~~

sample 将 questions.jsonl、answers.jsonl 及抽样参数分开保存。check_web_lab.py 使用回环模拟网关验证单题隔离、调用、真实轨迹读取和排序，不发起模型收费。

只有 run 会调用指定的答题网关，可能产生模型与检索费用。它要求在终端中单独提供 HB_LAB_KEY 和 HB_LAB_BASEURL，网关须支持课程协议并自行选择模型。不要填通用聊天 API 地址。搜索默认沿用 Tavily，单独启用 DeepSeek 搜索的方法见 [运行说明](USAGE.md#选择搜索服务)。测试子进程不继承个人 Cookie 文件。只对明确授权的批次使用，已有成绩文件不会被覆盖，程序失败后停止后续请求。

~~~powershell
python -B -X utf8 delivery/web_lab.py run delivery/.cache/practice-A delivery/.cache/run-A.jsonl --baseurl $env:HB_LAB_BASEURL
~~~

compare 可以独立比较已有的同题记录，每行提供 id、answer 和可选的 trace 路径、elapsed_ms。没有轨迹可给出 input_tokens、output_tokens。优先按答对题数，再按总 Token，最后按总耗时排序。缺少完整用量时保留同分顺序。只做 Unicode NFC 与空白规范化后的严格匹配，开放式回答、同义答案需要单独复核。不可将不同抽样题目直接排名。缓存和答题轨迹可能含私人数据，均不打包。

~~~powershell
python -B -X utf8 delivery/web_lab.py compare delivery/.cache/practice-A delivery/.cache/run-A.jsonl delivery/.cache/run-B.jsonl
~~~

## 参考资料

[课程 Agent 接入协议](https://bench.ainami.tech:3072/#docs/agent) · [Tavily Search](https://docs.tavily.com/documentation/api-reference/endpoint/search) · [Firecrawl Scrape](https://docs.firecrawl.dev/api-reference/endpoint/scrape) · [Codex](https://github.com/openai/codex)

## 本地证据排序训练

训练代码在 delivery/training。训练输入只来自自建的 runs/local-exam 中 split.json 列出的批次。运行包只包含推理程序与 15 个系数，源码包包含离线训练和测试代码。历史数据和模型密钥均不随包发布。

已保存训练结果时，项目根目录下可以离线检查。

```powershell
node --test delivery/training/training.test.mjs
node delivery/training/train.mjs verify
node delivery/training/replay.mjs
node delivery/training/table-drills.mjs
```

重新拟合会覆盖 delivery/src/evidenceWeights.ts 和本地报告。准备新的训练批次和独立留出集后，依次执行 node delivery/training/train.mjs fit 与 node delivery/training/train.mjs evaluate。重新发布前将对应权重与程序一起打包并重跑回归。权重针对搜索候选的相对顺序训练，无法衡量模型是否能把资料组合为正确的最终回答。完整的配对明细和验证统计在 runs/evidence-training 中。
