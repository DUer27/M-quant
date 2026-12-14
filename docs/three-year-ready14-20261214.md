# 2023—2025 年三年回测输入核验

2026 年 12 月 14 日，16 条既有策略中有 14 条通过本机输入核验。首批 13 条加上 JQ 质量利润流动性策略 v1。剩余两条资金策略仍缺同口径、当时已可用的数据。[核验汇总](../outputs/audits/finish16-20261214/summary.json)保留每个策略的 ID、快照标识和阻断原因。本次没有运行生产账户回测。

## 选定范围

- 当前使用 [14 条名单](../tools/three_year_ready14.mjs)。按[资源检查](three-year-resources-20261214.md)和[批量验收](batch-acceptance-20261214.md)使用 `--ready-14`，选中 2 条年度策略和 12 条策略池快照。页面全选会带入其他策略。
- 首批 13 条的工具和 `--ready-13` 参数保留在提交 `16fd5cb6`。核对旧批次时使用对应版本的工具。旧收据和新版名单不可混用。

## 财务质量策略

`jq_quality_profit_liquidity_v1` 使用原公告及历史股本重建单季指标。只按当时可见的披露版本计算，保留原公式在排名阶段对缺项取中性分 0.5 的做法。未证明这些数值与历史供应商逐值相同。727 个交易日有 217,848 条可交易记录，150,250 条具备全部八项指标。逐日 Top30 对照的 21,810 个席位中有 1,999 个存在部分缺项。记录见[财务快照核验](../outputs/audits/finish16-20261214/quality-installed.json)。

财务数据准备使用 `tools/prepare_three_year_jq_inputs.py`，需另备原始证据与历史行情。解析原件需要 pypdfium2。已备齐相关文件的机器可运行以下核验，刷新本地核验清单，不提交回测。

```sh
node --max-old-space-size=6000 tools/verify_three_year_jq_inputs.mjs --financial --installed
node --max-old-space-size=6000 tools/audit_current_three_year_inputs.mjs
```

## 校验清单和离线包

[归档目录](../outputs/three-year-release-20261214/ready14/)仅保存核验清单、哈希、离线安装入口源码和[配套说明](../outputs/three-year-release-20261214/ready14/README-zh.md)。数据包、财报原件、行情库和账户数据均未随本次提交上传。取得本地离线包后，在包内按说明执行安装。该目录中的 deploy.py 依赖解包后的目录结构，不能直接当作 Git 工作区安装命令。包内的 install_code.py 和 inputs-transfer.py 分别对应仓库中的 tools/install_three_year_code.py 和 tools/three_year_transfer.py。

离线包基于 cf8db51f 和此前的 Python 生成器分支。code-manifest.json 记录该包的校验值。本分支基于 c61249ed，保留了后续策略导入修改。不要用旧包覆盖不同版本的服务器代码。独立核验输入时使用 inputs-manifest.json 和 combined-audit.json。后者汇总了共有年度库、11 份首批独立快照及新增财务快照的证据。
