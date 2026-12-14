# 三年并行批次验收

## 首批 14 条

在项目根目录执行下面两条命令，检查本批的资源和输入。两项通过后，再由操作人发起真实短测。仅限本批时每次都带 `--api --ready-14`，网页的全选按钮会包含其他策略。

```bash
node tools/check_three_year_resources.mjs --systemd --ready-14 --concurrency 1
node tools/smoke_three_year_page.cjs --api --ready-14
```

短测与全期均按 `tools/three_year_ready14.mjs` 的固定名单执行。包含 JQ质量利润流动性策略 v1。跳过资金跟随策略 v0、主力资金广度K线确认策略 v0 和其他新增策略。服务端将这一批的并发上限设为 1，重启后继续时仍生效。下方两次带 `--submit` 的命令会分别执行真实短测和三年回测。

```bash
node tools/smoke_three_year_page.cjs --api --ready-14 --submit --small
SMALL_ID='替换为已通过的短测批次编号'
node tools/smoke_three_year_page.cjs --api --ready-14 --full --small-batch-id="$SMALL_ID" &&
node tools/smoke_three_year_page.cjs --api --ready-14 --submit --full --small-batch-id="$SMALL_ID"
```

按编号复验时也要带 `--ready-14`。选用全目录模式时再按下文操作。

## Linux 服务器无浏览器入口

在目标服务对应的项目根目录运行，使用与服务匹配的 Node.js 版本（本次用 Node.js 24 验证）。`--api`、预检、只读复验都不加载 Playwright。默认连接 `http://127.0.0.1:5555`，可用 `MQUANT_SMOKE_URL` 指定实际服务地址。登录使用运行环境的 `MQUANT_ACCESS_KEY`，回环地址也可沿用平台目录下的 `.env.local` 或 `.env`。不要把密钥写入命令、报告或仓库。

默认只读预检，不创建、取消、恢复或补存批次。除必要登录外只发 GET。

```bash
node tools/smoke_three_year_page.cjs --api
```

预检要求平台包含全部 16 条登记策略和当前新增策略，三年输入覆盖、快照指纹格式、执行器、默认配置、股票池、结果库和任务状态均符合预期。输出 `preflight_passed` 仅代表当前服务的覆盖与配置检查通过。文件内容、SHA、逐日字段和账户仍需运行时验证。平台未暴露服务并发上限，实际容量及服务限制请结合 [三年回测容量预检](three-year-resources-20261214.md) 复核。

## 明确提交

**带 `--submit` 的命令会提交真实回测并写入结果库。** 按顺序执行。先在目标服务提交短测，成功后将输出中的 `batchId` 赋给 `SMALL_ID`。全期提交前会重新向同一服务读取短测批次、运行记录及归档，并逐条比对当前输入快照。

```bash
node tools/smoke_three_year_page.cjs --api --submit --small
SMALL_ID='替换为短测批次编号'
node tools/smoke_three_year_page.cjs --api --full --small-batch-id="$SMALL_ID"
node tools/smoke_three_year_page.cjs --api --submit --full --small-batch-id="$SMALL_ID"
```

缺少短测凭据、短测未全部成功、发现合成测试来源、快照变化、任务仍在运行或有待补存批次时阻断提交。上例第三条只读验证。短测默认采用严格模式，复核时读取短测实际提交的零碎股口径。

若需通过浏览器验收页面，省略上述提交命令中的 `--api`。页面使用实际平台和接口，按一次提交返回的 `batchId` 跟踪。可用 `PLAYWRIGHT_MODULE` 指定 Playwright 模块，用 `BROWSER_EXECUTABLE` 指定浏览器。HTTP 模式不验证页面渲染。

| 参数 | 请求区间 | 必须覆盖 | 默认零碎送转股处理 |
| --- | --- | --- | --- |
| `--small` 或省略区间 | 2023-01-03 至 2023-01-06 | 4 个交易日 | `block` |
| `--full` | 2023-01-01 至 2025-12-31 | 2023-01-03 至 2025-12-31，共 727 个交易日 | `floor_with_audit` |

可用 `--fractional=block` 或 `--fractional=floor_with_audit` 指定本次验收口径。向下取整属于模拟近似，报告保留舍去数量和发生日估值差。

## 只读复验与防重复

```bash
node tools/smoke_three_year_page.cjs --small --batch-id="$SMALL_ID"
FULL_ID='替换为全期批次编号'
node tools/smoke_three_year_page.cjs --full --batch-id="$FULL_ID"
```

- `--batch-id` 仅复核既有任务，不能同时提交。复验按当前目录、默认规则及快照核对。无原始页面请求时，以批次首项核对共同账户、费用和统计设置。旧批次可能因目录或快照变化无法通过。
- 服务最多返回最近 100 个批次。工具检查其中的重复项，已存在同参数成功批次时会提示复验编号。确需重测时，在提交命令附加 `--repeat-after=上次同参数成功批次编号`。服务端另会拒绝并发创建多个活动批次。
- 等待时限默认为两小时，可用 `--timeout-ms` 调整。已受理的批次编号会即时写入报告，超时不会取消任务。创建接口没有幂等键，提交响应丢失时工具不自动重发，应先核对服务端批次。

## 通过条件

全部成功归档且运行编号唯一。核对每条策略默认调仓、股票池、基准、实际日期、观察日数、参数指纹、零碎股披露及账户核验。K 线使用 5 日调仓。核心量价与 K 线计入 `annual`，其余 14 条计入 `core`。

暂停、失败、待补存、漏项或数据不一致均以非零状态退出。每次独立保存 JSON，默认目录为 `outputs/audits/three-year-batch-acceptance/`，可用 `MQUANT_UI_OUTPUT` 改写。

隔离单测使用 `node --test tools/three_year_batch_acceptance.test.mjs`。合成页面及重启测试使用 `node tools/test_local_backtest_456.cjs`。这些测试不作为真实三年业绩凭据。
