<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo-light.svg">
  <img alt="oh-my-search" src="assets/logo-dark.svg" width="420">
</picture>

<p>
  <strong>零依赖多源联网搜索与干净网页抓取工具，面向人类与 AI Agent。</strong><br>
  <strong>CLI</strong>、<strong>Stdio MCP Server</strong>、<strong>Pi 扩展</strong>与 <strong>ESM 核心库</strong>清晰解耦 — 无需任何 API Key 开箱即用。
</p>

<p>
  <a href="https://github.com/mameikagou/oh-my-search/blob/main/package.json"><img src="https://img.shields.io/badge/version-v0.5.9-2563eb?style=flat-square" alt="version"></a>
  <img src="https://img.shields.io/badge/node-%3E%3D20-059669?style=flat-square" alt="node >=20">
  <img src="https://img.shields.io/badge/dependencies-0-10b981?style=flat-square" alt="zero dependencies">
  <img src="https://img.shields.io/badge/providers-17-6366f1?style=flat-square" alt="17 个数据源">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-475569?style=flat-square" alt="MIT license"></a>
</p>

<p>
  <a href="README.md">English</a>
  &nbsp;·&nbsp;
  <a href="#快速开始">快速开始</a>
  &nbsp;·&nbsp;
  <a href="#mcp-server">MCP Server</a>
  &nbsp;·&nbsp;
  <a href="#多包解耦结构">多包结构</a>
  &nbsp;·&nbsp;
  <a href="#数据源矩阵">数据源</a>
  &nbsp;·&nbsp;
  <a href="SKILL.md">SKILL.md</a>
</p>

</div>

> **项目缘起** — 起因就是 Google Antigravity 的原生搜索做得实在太差：底层是用一个小模型搜出来的二次摘要，根本拿不到网页原始信息，**Gemini 4 Neon 配反重力自带搜索堪比「吕布骑狗」**。于是我随手找了几个免费的搜索与抓取项目聚合起来，结果居然能完爆搜索起家的 Google 自己家的反重力搜索功能。这就是 **`oh-my-search`** 的来源。

---

## 架构总览

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/architecture-light.svg">
  <img alt="oh-my-search 架构图" src="assets/architecture-dark.svg" width="840">
</picture>
</div>

## 为什么用 `oh-my-search`？

- **零第三方依赖，零安装心智** — 纯 Node.js（`>= 20`）ESM，`git clone` 下来不跑 `npm install` 就能直接执行。
- **CLI 与 MCP 彻底解耦** — 拆分为 [`@oh-my-search/core`](packages/core)、[`@oh-my-search/cli`](packages/cli)、[`@oh-my-search/mcp`](packages/mcp) 三个独立 workspace 包。CLI 不引入任何 MCP 代码，MCP 不掺杂任何终端外壳。
- **多源并发共识 + 垂直站直连** — 通用搜索并行并发 `Exa`、`Keenable`、`Parallel`、`AnySearch`、`DDG` 做共识融合、时效分桶与低信噪比搬运站降权；命中 `site:` 自动直连 `GitHub`、`Hacker News`、`arXiv`、`Wikipedia`、`V2EX` 原生 API。
- **专为 AI Agent 打磨的网页抓取** — 原生结构化读取 GitHub 仓库/目录树/Issue/PR/Release/源码文件（支持 `#L10-L40` 行段与 `ETag 304` 零配额命中）及 X/Twitter 推文（`FxTwitter`）；通用网页自动走 `local → keenable → parallel → anysearch → jina` 级联提取干净 Markdown；10 分钟整页缓存支持诚实 `--offset` 分页，并内置**零依赖本地 BM25 `--objective` 精准片段抽取**（中英文均支持）。
- **对终端与 Agent 参数天然宽容** — 查询里直接带 `--dangerously-skip-permissions`、报错码、`-site:csdn.net` 都不会把 CLI 参数解析搞炸。

---

## 快速开始

### 安装

```bash
# 直接从 GitHub 全局安装（同时注册 oh-my-search / oms / oh-my-search-mcp / oms-mcp）
npm i -g github:mameikagou/oh-my-search

# 或者直接克隆，无需 npm install 即可运行
git clone https://github.com/mameikagou/oh-my-search.git
node oh-my-search/packages/cli/bin/oh-my-search.mjs search "Node.js 24 发布说明"
```

### 常用命令（`oms` / `oh-my-search`）

```bash
# 免 Key 多源并发搜索（按多源共识排序）
oms search "Model Context Protocol stdio 规范"

# site: 垂直快通道 + -site: 排除（查询里的横杠参数无需额外转义）
oms search site:github.com/pingdotgg/t3code usage limits
oms search --dangerously-skip-permissions claude code -site:csdn.net

# 查近期报道或直接看财经快讯
oms search "Anthropic 最新发布" --recency week --sort time
oms search "央行利率" --news -r 1h
oms wire --minutes 15 --filter "美联储|央行"
oms wire --source wscn-us --minutes 0
oms w --ticker NVDA,QQQ --lang en -n 10 --json

# 干净抓取 + 本地 BM25 按目标抽取 + 缓存分页翻阅
oms fetch "https://github.com/pingdotgg/t3code/pull/43026"
oms fetch "https://docs.python.org/3/library/asyncio.html" --objective "TaskGroup 异常处理"
oms fetch "https://docs.python.org/3/library/asyncio.html" --offset 8000

# 查看全部数据源状态、额度、环境变量，或检查/一键更新
oms providers        # 启用状态、搜索顺序和注册链接
oms quota            # 各个 Key 的用量和预计用完日期
oms quota --offline  # 只看本机记录
oms help config
oms update --check
```

### 新闻、快讯和缓存

| 命令 | 返回内容 | 本地缓存 |
| --- | --- | --- |
| `oms search` | 默认按相关性排序。`--sort time` 优先显示标题或摘要命中查询词的结果，同组内按时间从新到旧排列 | 相同查询和选项复用 5 分钟 |
| `oms search --news` | 默认查最近一天的报道，使用 `--sort time` 排序 | 跳过搜索缓存 |
| `oms wire` | 默认显示最近 60 分钟的 30 条财经快讯，时间为 UTC，高优先级快讯带 `[!]` | 每个来源按请求地址缓存 30 秒 |
| `oms fetch` | 网页正文，长文附下一页的 `--offset` 值 | 每篇正文缓存 10 分钟 |

查突发事件时，`--news` 搭配 `-r 1h`、`-r 6h` 或 `-r 12h`，只保留有明确发布时间的报道。`-r 24h` 与 `-r 1d` 等同于 `day`，`7d` 与 `30d` 分别等同于 `week` 和 `month`。一天及以上的时间窗也接受起始日当天只有日期的报道。使用 `-r 3h` 这类不支持的时间窗或 `--limit 8` 这类误写参数时，命令以状态码 2 退出。要搜索这段原文，用 `oms search -- -r 3h`。

`oms fetch` 打开 Google News 文章时，默认先解析原文地址，成功后翻页复用该地址，失败时直接报错。加 `--raw` 可读取原始响应。

#### 财经快讯

`oms wire` 默认读取 FinancialJuice、TreeofAlpha、金十和华尔街见闻全球频道。华尔街见闻美股频道提供中文快讯，需显式指定 `--source wscn-us`。同时看两个频道用 `--source wscn,wscn-us`。FinancialJuice 免费 RSS 的高优先级快讯可能延迟 1–2 分钟。

- `--minutes 0` 查看各源返回的整批快讯。`--lang` 按语言筛选，`--filter` 用 `|` 分隔多个关键词，命中任意一个即可，忽略大小写。指定的来源被跳过时会提示原因。
- `--ticker` 按代码筛选综合快讯，并加入 Yahoo Finance 新闻 RSS。配置 `FINNHUB_API_KEY` 或 `finnhubApiKey` 后，还会读取 Finnhub 综合新闻或按代码查询公司新闻。用 `oms providers` 查看密钥配置状态，`oms providers --json` 的对应字段为 `wire.finnhubConfigured`。
- 有股票代码时，文本将其放在标题前，例如 `[treeofalpha · Reuters] [!] (MU) Earnings released`。重复快讯取最早发布时间。超过 `-n` 限制时，标准错误输出显示已展示条数、去重后总数和已展示快讯的来源计数。同一条快讯来自多个源时，每个源各计一次。`--json` 仅在截断时附带 `total`。

`--no-cache` 跳过本地读取，请求成功后刷新缓存。`OMS_NO_CACHE=1` 同时关闭本地缓存的读写。完整选项见 `oms <子命令> --help`。

---

## MCP Server

`@oh-my-search/mcp` 是完全独立、零依赖的 Stdio MCP Server（标准 NDJSON JSON-RPC 2.0），暴露 `web_search`（支持 `includeContent` 搭配 `objective` 摘要抽取）与 `fetch_content` 两个工具，支持 `notifications/cancelled` 请求取消与 `--tools search,fetch` 过滤。

MCP 模式下 `fetch_content` 默认拦截内网/本机/云元数据地址（SSRF 防护）；如需抓取内网页面，显式配置 `OMS_ALLOW_PRIVATE_NETWORK=1` 放行。

全局安装（`npm i -g github:mameikagou/oh-my-search`）后，在 **Claude Code**、**Cursor**、**Windsurf**、**Codex** 或任意 MCP 客户端里直接贴入：

```json
{
  "mcpServers": {
    "oh-my-search": {
      "command": "oh-my-search-mcp"
    }
  }
}
```

也可以直接用 `npx` 从 GitHub 免安装启动：

```json
{
  "mcpServers": {
    "oh-my-search": {
      "command": "npx",
      "args": ["-y", "--package", "github:mameikagou/oh-my-search", "oh-my-search-mcp"]
    }
  }
}
```

或直接指向本地克隆仓库：

```json
{
  "mcpServers": {
    "oh-my-search": {
      "command": "node",
      "args": ["/path/to/oh-my-search/packages/mcp/bin/oh-my-search-mcp.mjs"]
    }
  }
}
```

---

## AI Agent 接入方式

- **Agent Skill（`SKILL.md`）**：将仓库软链或复制到 `~/.agents/skills/oh-my-search`（或 `~/.claude/skills/oh-my-search`），详见 [`SKILL.md`](SKILL.md)。
- **Pi Coding Agent 扩展**：将 [`integrations/pi/oh-my-search.ts`](integrations/pi/oh-my-search.ts) 软链到 `~/.pi/agent/extensions/oh-my-search.ts`，即可注册原生 `web_search` 与 `fetch_content` 工具。

---

## 多包解耦结构

| 包名 | 目录 | 入口 / 命令 | 职责边界 |
| --- | --- | --- | --- |
| `@oh-my-search/core` | [`packages/core`](packages/core) | ESM API（`search`、`fetchPage`、`wire`、`runWebSearch`、`runFetchContent`） | 路由、排序、BM25、缓存、17 个搜索与抓取来源，以及独立的财经快讯源。 |
| `@oh-my-search/cli` | [`packages/cli`](packages/cli) | `oh-my-search`、`oms` | 参数解析、两级 `--help`、终端输出、`update [--check]`。不引入任何 MCP 模块。 |
| `@oh-my-search/mcp` | [`packages/mcp`](packages/mcp) | `oh-my-search-mcp`（根包同时注册 `oms-mcp`） | 独立零依赖 Stdio MCP Server（`web_search`、`fetch_content`）。不引入任何 CLI 模块。 |
| Pi 扩展 | [`integrations/pi`](integrations/pi) | `oh-my-search.ts` | 基于 core 的 Pi 原生工具适配。 |

---

## 数据源矩阵

`oms providers` 列出 17 个搜索与抓取来源。`oms help config` 列出环境变量和配置项。`oms quota` 统计本机的成功调用，排除缓存命中，并在服务商提供用量接口时显示对方的统计。

| 分类 | 数据源 | 说明 |
| --- | --- | --- |
| **免 Key 通用搜索** | `keenable`、`exa`、`parallel`、`anysearch`、`ddg` | 前四个来源并行搜索，必要时调用 DuckDuckGo |
| **新闻搜索** | `google-news`、`exa`、`parallel`、`tavily` | `--news` 查询 Google News RSS 和 Exa。一天及以上的时间窗还会查询 Parallel。结果不足时可用已配置的 Tavily 补充 |
| **免 Key 垂直快通道** | `github`、`hn`（Algolia）、`arxiv`、`wikipedia`、`v2ex`、`fxtwitter` | 命中 `site:` 或对应 URL 自动直连；GitHub 支持 `ETag 304` 与可选 `GITHUB_TOKEN` / `OMS_GITHUB_USE_GH_CLI=1` |
| **免 Key 网页抓取链** | `local`、`keenable`、`parallel`、`anysearch`、`jina` | 干净 Markdown 提取 + GBK/GB18030 解码 + 反爬兜底 |
| **可选免费额度 BYOK** | `anysearch`（1千次/天）、`exa`（API Key）、`tavily`、`parallel`（REST）、`baidu` | 可选配免费 Key，解除匿名限流并显著提升召回与稳定性 |
| **自建 / 按需付费** | `searxng`、`deepseek` | `searxng` 配 `SEARXNG_ENDPOINT`；`deepseek`（¥5/千次）默认关闭，仅按需显式启用 |

普通搜索默认在首批结果少于 5 条，或有结果的来源少于 2 个时，才调用已启用的 `tavily`、`baidu`、`deepseek`。未显式覆盖 `fallbackProviders` 时，已配 Key 的 `exa` 在无时间窗中文查询或月度预算高消耗状态下，且仍有至少 2 个其他通用来源可用时，也会暂留第二批调用。其他可用来源不足 2 个时，所有已启用的来源一起查询。配置 `"fallbackProviders": []` 可让它们每次都参与，也可以指定留到第二批查询的来源。

---

## 开源协议

[MIT](LICENSE)
