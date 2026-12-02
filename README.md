# pi-team-kit

给 [pi](https://pi.dev) 编码 agent 用的一套「团队干活 + 不卡死 + 少重复」工具包。装上后不用改习惯：照常跟 pi 说话，它会自己用上这些能力。

*A pi package: lead + up to 4 parallel workers + verifier + automatic rework, a command guard that stops hangs, environment facts detected by code, plain-language output, and a reusable toolbox.*

**形式**：一个标准的 pi 包（pi package）。一个 git 仓库里同时装着扩展代码、子 agent 角色、skill、`/team` 命令、工具箱脚本和 `ptk` 命令行，`pi install` 一条命令装好，`pi update` 更新，`pi remove` 卸载。不依赖任何终端、WSL 或个人配置，团队里谁装都是同一套；需要更正式的分发时，可以原样发布到 npm（`keywords` 里已经带了 `pi-package`，会出现在 [pi.dev 包列表](https://pi.dev/packages)）。

## 解决什么问题

| 问题 | pi-team-kit 的做法 |
|---|---|
| 一个人串行干活慢，多个 agent 一起改又互相覆盖 | `/team <目标>`：**规划员**读代码拆任务、给每个任务划定能改的文件，共用文件的任务合并到同一个 worker，最多 4 个 worker 并行，每个在独立的 git worktree（仓库的独立副本）里改；worker 还能把自己这一路互不相干的几块分给最多 3 个子 worker 同时做（只到这两层）。有依赖的任务（`dependsOn`）等它要的那一路合并进来后再开工，从合并后的代码开始，不会对着旧代码白干。你只和主会话说话，worker 的问题由主会话回答 |
| worker 慢：重装依赖、缺配置返工、每路都跑全套测试 | worker 的副本自动激活项目 `.venv`、复制被 git 忽略的 `.env`；每一路只跑自己的测试文件，合并后跑一次全套；审查清单提前给 worker；小目标主会话自己拆、跳过规划员。思考强度：拆任务和审查 max、worker high，对话里一句话就能改（只对当前会话）。可选的阅读 agent（默认不用）读文档或代码库，提炼结果缓存复用 |
| 子任务做完没人检查，或者检查靠自觉 | 每路先跑**测试命令**（由宿主机执行，worker 自己说"测过了"不算），再由**全新上下文的只读审查员**检查；不通过就打回同一个 worker 返工，最多 3 轮，之后交给人决定。审查员可以配成另一家模型（如 worker 用 DeepSeek、审查员用 GLM）。通过的那一路马上排队合并进本次运行的分支（**合并队列**，一次一路），合并后在组合起来的代码上跑全套测试，过了才提交；不过就把这一路踢出来并说明原因，不拖累别的路，也不用等最慢的那一路 |
| 任务写得含糊，worker 拿到后到处读代码摸索 | `team_run` 收到任务先用代码检查，不合格直接退回让主会话改：每个任务必须有验证命令和期望输出；brief 必须写明改哪个文件；不能有"待定""处理边界情况"这类空话；路径必须在仓库里对得上（monorepo 写成 `docs/` 而实际是 `app/docs/` 会被指出来）；验证命令在本机必须跑得起来。规划员拆出来的任务同样检查，不合格让它重写一次 |
| 一个卡点放大到全局：代码本来就跑不过测试、环境有问题，每一路都撞一遍 | 开跑前在没改过的代码上跑一次全套测试（基线）：本来就不过就一个 worker 都不派，把输出交给主会话；服务、工具类前置条件（`team.preflight`）开跑前先查。端口被占、服务没起、缺包这类**环境问题**由代码从报错里认出来，告诉 worker 别改代码绕、直接上报；同一个失败出现在两路就算一个问题，停止返工、交给主会话修一次。每一路还有自己的端口段和库名后缀（`PTK_PORT_BASE`、`PTK_DB_SUFFIX`），并行时不抢同一个端口。门禁失败时 worker 拿到的是测试的真实输出，不是一句"验证失败" |
| 多个会话改同一个文件，整份写回把别人刚改的冲掉；主会话和 worker 互相回填 | 每个会话记住自己读过、写过的文件内容，文件在那之后被别人改过（或根本没读过），整份 write 会被拒绝，要求先重新读。主会话的 team 在跑时，它自己改这个仓库会被拦下，等合并之后再改；别的主会话改不了这次运行的文件（租约）。主会话之间也可以用 `leads claim` 声明要改的文件，别人改直接拦下，直到释放或到期 |
| worker 只看得到 brief：已经定下的事、试过不行的办法它不知道，它发现的东西也上不来 | **决策账本**（`ledger`）：你定下的事、试过不行的办法、要遵守的规则，主会话记一行，按仓库存，每次运行原文交给规划员、worker、审查员。worker 的报告多一栏 Discoveries（根因、环境事实、绕法），由代码提取交给主会话，核对后用 `remember` 存成以后都知道的事实。运行中某一路发现别的路马上要知道的事（比如端口被占），可以用 `tell_lanes` 告诉它们一次 |
| 主会话自己改的代码没人验证 | 主会话改了代码、没跑检查就想结束这一轮时，代码补一条消息要它先跑最小的检查再汇报；一次请求改了 3 个以上代码文件，还要派一个全新上下文、只读的审查员看 diff（`team.selfCheck`） |
| worker 光读不写、同一个失败命令反复跑、改到别人的文件，没人发现 | worker 自己的会话里由代码盯着（不花 token）：连续 12 次只读没改东西先提醒，25 次（或 40 分钟没改文件）就拦下继续读，逼它要么动手、要么跑检查、要么用 `contact_supervisor` 把缺什么报给主会话；刚失败的命令在没有任何改动时再跑会被拦（只会同样失败）；同一个失败第 3 次要求先写清原因或报 BLOCKED；改了不归它管的文件直接拦下并告诉它怎么问。改过之后的重试从不限制（`team.watch`） |
| 命令干等几十分钟甚至一小时 | pi 的 bash 默认没有超时。本包按命令类型给默认值：普通 180 秒、测试 900 秒、安装构建 600 秒，上限 1800 秒；测试自动带 `CI=1`（不进 watch 模式、Playwright 报告不起服务）；开发服务器、watch、`tail -f`、REPL、`cypress open` 这类不会自己结束的命令直接拦下，改用后台工具 `bg`（包在 `bash -c` 里也拦得住）；`sudo` 自动加 `-n` |
| AI 每次都重新摸索环境：用什么包管理器、镜像在哪、测试怎么跑 | 每次会话开始用**代码探测**环境（系统、WSL、运行时、镜像、代理、仓库分支、项目脚本、测试命令）注入提示词。探测出来的不会过时 |
| 踩过的坑下次还踩，查到的资源下次还要查 | `remember` 工具把事实和坑存成 JSON：事实可带一条检查命令，检查失败就标为"可能过期"；坑带正则，下次匹配到的命令会被提醒或直接拦下 |
| 每次新对话都重写 md 转 pdf 之类的脚本 | 工具箱自带 `md2pdf`、`md2docx`（md 转 Word，不用装 Word/pandoc）、`shot`（截图）、`bg`（后台进程）、`winui`（按控件名操作 Windows 桌面程序：列窗口和控件、点击、输入、读值、等待，用系统自带的 UI Automation，不再截图猜坐标；Windows 和 WSL 都能用）；回复里提到的文件（md、docx、pdf 等）自动变成链接，终端里 Ctrl+点击直接用默认程序打开，浏览器里点击下载；新写的好用脚本用 `toolbox add` 存起来，以后所有会话直接用 |
| 输出一堆黑话看不懂 | 讲人话规则：先说结论，不用没解释的缩写，英文更地道的术语（flaky test、fixture、mock）保留英文；代码会检查回复里没解释的缩写，下一轮提醒模型 |
| 没问清楚就开工，做完才发现方向不对 | 主会话开工前先写清简报（目标、完成标准、不做什么、替你做的假设），不清楚的最多问 3 个问题；`team_run` 会弹确认框，你点"是"才开跑 |
| 想交代完就走，回来看结果（像 CI/CD） | 确认之后全程无人看守：worker 的问题主会话自己答，小决定取保守方案并记下来；跑完自动合并、跑测试、写 CI 风格的报告，再弹桌面通知 |
| 换一个主会话接着干 | 每次团队运行的简报、进度、结果都记在状态文件里（不在仓库里，不弄脏工作区）；每轮结束代码还记下哪些检查真跑过、结果如何，哪些改动之后没再验证。新会话打开时会提示，输入 `/continue` 接手：代码先跑一次冒烟测试，把"已验证"和"只是声称"分开列出来，再带上决策账本；先核对现状、等你确认，再动手。会话太长时 `/handoff <下一步>` 生成交接简报并开新会话 |
| 上下文越用越长，又慢又贵还变笨 | 按角色设上下文预算：主会话 160k、规划员 80k、worker 120k、审查员 60k（大窗口模型也按这个算）。主会话在空闲时压缩，压缩两次后建议 `/handoff`；规划员、worker、审查员每个任务都是新会话，`ptk caps` 还能按角色给模型设窗口上限 |
| Claude Code、脚本、CI 想指挥 pi 干活，又要能查进度、追问、叫停 | `ptk job`：任务单（做什么、完成的验收命令）写成一个文件，后台起 pi 跑，事件流边跑边写盘，结束后逐条跑验收命令，**结论由验收命令定**，不是 pi 自己说"完成了"（它说完成、验收不过会标 `mismatch`）。`ptk job ls` 看状态、耗时、最后一步在干嘛；`show` 看全过程；`say` 用同一个会话追问；`stop` 连它起的进程一起杀；`wait` 适合 CI（0 通过 / 1 不过 / 124 超时）。任务单没写验收、或满是"处理边界情况"这类空话，直接拒绝启动（`--force-brief` 可以硬来并记下原因）。长中文提示词走 stdin 或文件，不经过 `cmd.exe` |
| 两个会话/任务同时用同一台台架、同一个端口、同一个库，互相踢断 | 非文件资源的独占也走租约（`lib/leases.ts`，`kind: "resource"`）：`ptk job start --hold bench:158`、`team_run` 的 `holds`、主会话 `leads claim --resources` 用的是同一套。`bench:*` 是整组通配；同一资源上的两个任务不会并行，被占时拒绝并说明谁占着、为什么；`ptk leads` / `ptk job ls` / `leads list` 能看到文件和资源租约。租约只在持有者的进程活着时有效，进程没了自动失效 |
| 多个 pi 会话分不清谁在干嘛 | 终端标题显示「会话名 · 目录」（第一句话自动当会话名），运行中前面带 ●；跑完超过 30 秒弹桌面通知（WSL/Windows、macOS、Linux 都支持，tmux 里也能弹） |
| 几个主会话各做相关的一块（如前端、后端），互相不知道对方改了什么 | 主会话之间自动互相可见：`leads` 工具看谁在线、各自状态，A 改完告诉 B（`update=true` 时 B 会被叫醒去改自己的代码、文档和状态，再回 A 一句）。消息有回执（还在收件箱 / 已读 / 已回复），同样的话不重复发，一个话题来回超过 6 条就停下交给人；`leads await` 等对方忙完通知一次；`leads task` 让 B 的任务挂在 A 的任务后面，A 做完 B 马上收到。A 要改 B 最近 30 分钟改过的文件，会先被拦下，告诉 B 之后才放行。人用 `/leads`（或 shell 里 `ptk leads`）看全局。只靠本机的几个文件，没有后台进程 |
| 做完一类任务（如用例自动化），下次同类任务又从头摸索 | `/harvest <名字>`：从这次项目的真实记录（你的纠正、失败、审查员打回的原因、通过的检查）整理出一份 playbook，存成 skill。下次同类任务主会话自动读它，开工前问它列的问题，按它的步骤做，它的"完成标准"直接当门禁。代码强制写短：每条一行，每节有上限，满了只能替换或删掉；之后的修改只改单行，不整篇重写 |
| 想知道工具本身哪里拖慢了，好继续改进 | `/feedback`（或 shell 里 `ptk feedback --repo <项目>`）：直接读 pi 已经存下的会话记录，列出工具层面的问题，按耗时排序（返工及原因、因共享文件没能并行、超时、被拦的命令、工具报错、你中途插手或按 Esc），每条带一句可以试的方向。不额外记录任何东西，所以对已经跑过的项目也能马上出结果。主会话觉得工具拖慢了，可以用 `friction` 记一句。清单可以直接交给别的 agent 去调研怎么改 |
| 终端里传图片、翻会话不方便 | `ptk web`：在浏览器里用 pi（[pi-web](https://github.com/agegr/pi-web)），粘贴/拖图片、会话列表、文件和 diff 预览，中文界面。跑的是同一个 pi、同一份配置和会话，本包的功能照常；终端照常用，两边不冲突：同一个对话两边都开着会提醒，用 shell 命令改的文件也计入冲突检测，浏览器里的团队运行没跑完不会被自动关掉 |
| 同样的错误反复出现 | `retro` skill（`/skill:retro`）：把这次会话里浪费时间的地方变成检查、保存的坑或事实，而不是写进文档 |
| `grep -r`、`find` 慢 | 引导到 pi 内置的 `grep`/`find` 工具（底层是 ripgrep/fd）或 `rg`/`fd`，没装就用 pi 自带的那份 |

## 安装

需要 pi（Node.js 22.19+）。在 pi 所在的环境里（Linux / macOS / WSL）：

```bash
pi install npm:pi-subagents
```

```bash
pi install git:github.com/stywzn/pi-team-kit
```

打开 pi，输入 `/ptk` 看状态。全部检查和练手仓库用命令行：

```bash
node ~/.pi/agent/git/github.com/stywzn/pi-team-kit/bin/ptk.ts doctor
```

```bash
node ~/.pi/agent/git/github.com/stywzn/pi-team-kit/bin/ptk.ts demo
```

> 如果装过 pi 官方的 subagent 示例扩展（`~/.pi/agent/extensions/subagent/index.ts`），它也注册了 `subagent` 工具，会和 pi-subagents 冲突，先移走。`ptk doctor` 会检查这一项；用 [way-pi-kit](https://github.com/stywzn/way-pi-kit) 安装会自动处理。

**Windows（不用 WSL）注意**：
- 需要 Git for Windows：pi 的 bash 工具、门禁命令和事实检查都用它带的 bash。
- Python 会自动挑一个真能运行的：`python`、`py -3` 或 `python3`，会跳过微软商店那个只会提示 "Python was not found" 的空壳。
- 如果是从本地路径安装的（`pi install C:\...`），先运行一次 `ptk doctor --fix`。pi 会把路径存成反斜杠，pi-subagents 就找不到本包的规划员、worker、审查员。

**10 分钟教程：[docs/TUTORIAL.md](docs/TUTORIAL.md)**（角色怎么配合、怎么写目标、怎么防冲突和死锁、DeepSeek + GLM 怎么搭）。

## 用法

```text
/team 修掉 calc.py 的两个 TODO 并补测试，同时新增 stats.py（mean/median）和测试
```

两个阶段：

1. **和你一起**：主会话读必要的代码，写出简报（目标、完成标准、不做什么、假设），有不清楚的就问你；确认框里点"是"。
2. **无人看守**：规划员拆任务，worker 并行干活，审查员把关、不过关就返工；跑完自动唤醒主会话，合并各路改动，在合并后的代码上再跑一遍测试，写一份 CI 风格的报告，弹桌面通知。你回来看报告就行。

进度在 pi-subagents 的 FleetView 里看。第二天换个会话接着干：`/continue`。

真实运行记录：[examples/demo-run.md](examples/demo-run.md)（两路并行，81 秒完成）。端到端测试 `test/e2e/rework.sh` 用一个"第一轮必打回"的审查员夹具，验证规划 → 并行 → 打回 → 返工 → 合并整条链路（实测 2 分钟左右）。

其他能力不用记命令，直接说就行：

```text
把 docs/report.md 转成 PDF
起一下开发服务器，确认首页能打开
记住：测试数据库在 docker compose 的 db 服务，端口 5433
```

## 团队流程

```text
你 ──> 主会话 ── 目标 + 完成标准 ──> team_run
                  ├─ 规划员：读代码，拆任务，给每个任务划定文件，跨任务的接口先写死
                  │    共用文件的任务合并成一路（lane）
                  ├─ lane A: worker(独立 worktree) → 测试命令 → 审查员 → [返工 → 测试 → 审查]×≤3
                  │      通过 → 合并队列：合进本次运行的分支，在组合后的代码上跑全套测试，过了才提交
                  ├─ lane B: ...                                   最多 4 路同时跑
                  ├─ lane C（dependsOn A）：A 合并后才开工，从运行分支开 worktree
                  │    worker 有疑问 → 问主会话（不是问你）
                  └─ 完成事件唤醒主会话 ──> team_integrate：按合并顺序把各路改动放进工作区，再跑一遍测试，删掉运行分支
```

没有单独的"监控会话"：完成通知、进度展示由 pi-subagents 的运行时完成，worker 是不是真在干活由本包在 worker 自己的会话里用代码判断（见上表），都不花模型的 token，也不会跑偏。也没有让人去和子会话对话：信息向下靠 brief 和自动注入的环境信息，向上靠结构化结果（改了哪些文件、跑了哪些检查、审查结论）。

思路上参考了 Lauren Tan（poteto）的 pstack：验收要有运行时证据（这里是宿主机执行的测试命令），把反复纠正的错误变成检查（`retro` skill），按任务类型选作业手册（规划员的 bug fix / feature / refactor / 测试 / 性能 五种写法），不同模型互相审查，每次改动后重新检查（每轮返工都换一个全新的审查员）。

## 外部指挥 pi（Claude Code、脚本、CI）

`ptk job` 让不是 pi 的程序也能指挥 pi：起任务、看进度、追问、叫停、等结果。不用开 pi 的会话，也不用装别的东西。

先写任务单（要做什么 + 怎么算完成），再起：

```bash
# task.txt
#   修掉 calc.py 的除法：除数为 0 时抛 ValueError，不是崩掉
#   Done when: python -m unittest test_calc -k zero -q 通过
ptk job start --brief task.txt --name div-fix --cwd D:/dev/x --accept "python -m unittest -q"
```

`--brief` 必须给（也可以是 `Done when:` / `验收标准:` 段，二者有一个即可）。后面可选：`--name`（ls 里看得懂）、`--model`、`--thinking`、`--tools`、`--cwd`、`--hold bench:158`（独占资源，可多个）、`--accept "<命令>"`（可多个，每条都要过）、`--force-brief`。任务单里点名的绝对路径不存在只警告（任务本来可能要创建它）。

| 命令 | 作用 |
|---|---|
| `ptk job start --brief <文件> ...` | 后台起 pi（`--mode json`，固定 session id），prompt 走 stdin/文件 |
| `ptk job ls [--all]` | 每个任务：id、名字、状态（running / done / failed / stopped / died）、耗时、**事件流里最后一步在干嘛**（哪个工具、什么命令）、hold、结论（pass / fail / no-accept） |
| `ptk job show <id> [--events N]` | 任务单、参数、每条验收命令的结果和最后几行输出；`--events` 看 pi 最近的动作 |
| `ptk job say <id> "<追问>"` | 同一个 pi 会话接着做（`--session-id` 不变），旧的结论存成 `result.<n>.json`；还在跑时拒绝，先 `wait` 或 `stop` |
| `ptk job stop <id>` / `ptk job stop --hold "bench:*"` | 杀进程树（Windows 用 `taskkill /T /F`），并释放它的资源 |
| `ptk job wait <id>... [--timeout 秒]` | 等到有结论：全部通过退出 0，有不过的 1，超时 124 |

每个任务一个目录（`~/.pi/agent/ptk/jobs/<id>/`）：`job.json`（起任务时的参数）、`prompt-1.txt`（pi 实际收到的提示词）、`events.jsonl`（pi 的 JSON 事件流，边跑边写）、`result.json`（结论：pi 自称完成的内容、每条验收命令的退出码和输出、`verdict`、`mismatch`）、`watch.err.log`（看护进程的报错，为空就是没事）。

几条设计上的取舍：

- **结论不看 pi 说什么**：`verdict` 只由验收命令的退出码决定。pi 说做完了、命令却说不过，`mismatch: true` —— 这正是要发现的情况。
- **没验收就没有结论**：`--accept` 为空、任务单里也没有验收段，任务照跑，但 `verdict: no-accept`，`wait` 退出 1：没有验收的"完成"不能算通过。
- **看护进程独立于命令行**：`start` 只是把看护进程丢出去就退出，关掉终端不影响任务。跑完了看护进程自己写 `result.json`。
- **pi 退出、验收还在跑的那几秒**算 still running（看护进程活着），不是 died。

## 配置

所有键和默认值都在 [`lib/config.ts`](lib/config.ts) 里（以代码为准，不另写文档）。全局写在 `~/.pi/agent/ptk.json`，项目级写在 `<仓库>/.pi/ptk.json`，项目覆盖全局：

```json
{
  "guard": { "testTimeoutSec": 1200, "preferFastSearch": "warn" },
  "team": {
    "gate": "npm run lint && npm test",
    "maxParallel": 3,
    "models": { "worker": "deepseek/deepseek-flash", "verifier": "zai-coding-cn/glm-5-3" }
  },
  "plainTalk": { "allow": ["SKU", "GMV"] }
}
```

agent 用 `remember` 存下的项目事实放在 `.git/ptk/facts.json`：在 git 目录里，`git status` 看不到，不会弄脏工作区挡住团队运行，也不会被误提交。想和团队共享时，运行 `ptk facts share`，把它们合并进 `.pi/ptk/facts.json` 再提交；团队文件只在 pi 信任该项目后才加载。

想让子 agent 的上下文也严格按预算走：配好 `team.models` 之后运行 `ptk caps` 看建议，`ptk caps --apply` 写进 `~/.pi/agent/models.json`（会先备份）。pi 会在两轮之间按这个窗口自动压缩，不会打断正在跑的任务。

和 [way-pi-kit](https://github.com/stywzn/way-pi-kit) 的关系：way-pi-kit 是作者个人的终端环境（WSL + tmux + WezTerm），它可以安装本包；本包不依赖它，也不包含任何个人配置。

## 设计原则

- **能用代码就不写文档**：环境靠探测，规则靠检查，事实带检查命令。文档会过时，代码要么能跑、要么报错。
- **能确定性检查的就不交给模型**：超时、拦截、合并、测试都是代码；模型只做需要判断的事（拆任务、写代码、审查）。
- **所有等待都有上限**：命令超时、测试超时、整次团队运行的期限、返工轮数。
- **站在现成的轮子上**：并行、worktree、审查、通知用 [pi-subagents](https://github.com/nicobailon/pi-subagents)，本包只补它没有的那层。

## 开发

```bash
npm install && npm test
```

`npm test` 不花模型 token：用一个假的 pi-subagents 跑生成的团队脚本（通过、返工、测试失败修复、超过轮数交给人、规划员模式），加上安全测试（恶意任务文本、路径穿越、未信任项目的配置）和性能测试（防卡死检查每条命令约 9 微秒，环境探测约 15 毫秒）。CI 在 Linux / macOS / Windows × Node 22 / 24 上跑。

真实模型的端到端测试（几分钱，约 2 分钟）：

```bash
PTK_E2E_WORKER_MODEL=deepseek/deepseek-flash bash test/e2e/rework.sh
```

合并队列和有依赖的任务（约 2 分钟）：`bash test/e2e/deps.sh`；基线、环境问题、主会话锁、租约、worker 的发现、主会话自验（约 5 分钟）：`bash test/e2e/guards-real.sh`；不花 token 的租约、防覆盖、消息回执、决策账本、跨会话任务、每路资源：`node test/e2e/guards.mjs`；嵌套 worker：`bash test/e2e/nested.sh`；不花 token 的 worker 监控检查：`node test/e2e/watch.mjs`。`winui` 的真窗口测试默认跳过，在 Windows 或 WSL 里用 `PTK_GUI_TESTS=1 npm test` 打开（测试窗口最小化，不抢键盘）。

## 许可

MIT
