# 随仓库下载的历史缓存包

此目录中的ZIP均为普通Git文件，不使用Git LFS、外部网盘或安装后下载链接。完整拉取仓库时会一并得到压缩包和校验描述。

## 全A股票库：2026日线和月K

`paper-a-share-2026/`封存了模拟盘的全A股票观察数据：5,582只沪深北股票、1,222,406根日线和66,270根月K，截至**2026年12月3日**。ZIP约38.2 MB，小于GitHub普通Git文件100 MB上限。数据为不复权历史行情，不包含实时数据、账户、持仓、委托或凭据。

首次运行平台时，后端会先验证ZIP、逐文件哈希、股票代码、覆盖清单和月K，再只填补`outputs/live-market-data/paper-universe/2026-daily-raw/`下缺少的文件。此路径被Git忽略；运行后全A股票库会显示在模拟盘里，可搜索、分页并逐只载入图表。原有本机缓存不会被覆盖。若新版本没有这套历史包，先完整拉取仓库再启动；不需要手动解压、联网或安装Python行情依赖。

查看包状态或初始化：

```sh
node tools/bootstrap_paper_history.mjs --check
node tools/bootstrap_paper_history.mjs
```

从项目目录启动平台也会自动初始化：

```sh
cd platform/quant-factor-platform
node server.mjs
```

打包工具为`tools/package_paper_2026_universe.py`，从已核验的本机运行缓存重建仓库ZIP和SHA-256描述。

包中有7只股票的末次缓存早于12月3日，页面按清单显示实际覆盖日期：000877（12月2日）、002717（10月12日）、600180、603030、688059（11月30日）、688121（10月28日）、688496（9月10日）。它们可以索引和查看已保存图表；历史包不会将缺失日期补造为行情。

## 新浪独立日线：50只股票

`sina-history-50-initial-cache-20261202.zip`约362 KiB，含每股250根、截至2026年12月1日的不复权日线。后端启动时按原有校验和只补缺规则初始化到`outputs/live-market-data/providers/sina/daily-raw/`。它与上方全A 2026观察包用途、来源和缓存目录独立。

该包不包含登录信息、持仓、委托或模拟账户，也不包含实时盘口、报价和分钟线。远程/HTTPS部署的模拟操作权限仍按[部署说明](../docs/paper-source-isolation-20261202.md)配置；历史包不改变登录或操作权限。
