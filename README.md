# dsh-web-search-free

中文 | [English](https://github.com/MochiNek0/dsh-web-search-free/blob/main/README.en.md)

[DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness) 的免费 Web Search / 网页抓取插件。它把 dsh 默认的 `deepseek-official` 通道换成**多引擎 + 自动 fallback**：按你排的顺序依次尝试已填 Key 的引擎，失败或额度用尽就换下一个；同一引擎可添加多个 Key，前一个失败或额度用尽时换下一个。

- **不烧模型 token**：直接调各引擎的检索端点，不经过任何 LLM。
- **装上即接管，卸载即回落**：以 dsh bundle 层安装，无需手改 profile。
- **自带配置卡片**：拖动排序、填 Key、测试 Key、查看用量，界面语言跟随 dsh。
- **请求只从宿主进程发出**：浏览器侧只有配置卡片，不直接访问任何外部服务。

## 为什么是 "free"

官方通道 `deepseek-official` 的每次搜索都是一次**完整的模型调用**（带服务端 `web_search` 工具），搜索请求本身和回灌进上下文的 sources 都从 `DEEPSEEK_API_KEY` 余额扣 token。

|            | 官方 `deepseek-official`                    | 本插件 `web-search-free`            |
| ---------- | ------------------------------------------- | ----------------------------------- |
| 检索方式   | LLM 调用 + 服务端搜索工具                   | 直接调引擎检索端点                  |
| 模型 token | 每次搜索都消耗                              | **0**                               |
| 计费       | DeepSeek API 余额                           | 各搜索 API 自身额度（多数有免费层） |
| 凭据       | **必须** `DEEPSEEK_API_KEY`                 | 各引擎自己的 Key                    |
| 结果       | 只有 sources，未被模型引用的结果没有 snippet | sources + snippet；Tavily 另给直接回答 |

> 如果你的对话模型走第三方渠道、没配 `DEEPSEEK_API_KEY`，官方通道仍会被选中，直到模型真正调用 `web_search` 才报 `WEB_PROVIDER_CREDENTIAL_MISSING`。本插件不依赖任何 LLM 凭据。

## 支持的引擎

| 引擎                 | 搜索 | 抓取 | 结果日期 | 免费额度                                   | 获取 API Key                                             |
| -------------------- | :--: | :--: | :------: | ------------------------------------------ | -------------------------------------------------------- |
| TinyFish             |  ✓   |  ✓   |   部分   | 免费，仅限速率                             | <https://www.tinyfish.ai/pricing>                        |
| SearXNG              |  ✓   |  ✗   |   部分   | 自建实例，不限量（「Key」填实例地址）      | <https://docs.searxng.org/admin/installation.html>       |
| AnySearch            |  ✓   |  ✓   |    ✗     | 1,000 次/天                                | <https://anysearch.com/pricing>                          |
| 百度千帆             |  ✓   |  ✗   |   部分   | 每日免费额度（以控制台为准）               | <https://console.bce.baidu.com/iam/#/iam/apikey/list>    |
| Tavily               |  ✓   |  ✓   |    ✗     | 1,000 credits/月                           | <https://app.tavily.com/>                                |
| Brave Search         |  ✓   |  ✗   | **多数** | $5 额度/月（需绑卡，不扣费）               | <https://api-dashboard.search.brave.com/register>        |
| Exa (Metaphor)       |  ✓   |  ✓   |   部分   | 注册送 $20 + 每月补 $10（累积）            | <https://dashboard.exa.ai/>                              |
| Firecrawl            |  ✓   |  ✓   |    ✗     | 1,000 credits/月（搜索 2 credits/10 结果） | <https://www.firecrawl.dev/>                             |
| 火山引擎（豆包搜索） |  ✓   |  ✗   |   部分   | 500 次/月                                  | <https://console.volcengine.com/search-infinity/api-key> |
| SerpApi              |  ✓   |  ✗   |    弱    | 250 次/月                                  | <https://serpapi.com/users/sign_up>                      |
| Jina AI              |  ✓   |  ✓   |   部分   | 新 Key 送 10M tokens（一次性）             | <https://jina.ai/api-key>                                |
| Serping API          |  ✓   |  ✗   |   部分   | 每账号 1,000 次（一次性，无需绑卡）        | <https://serpingapi.com/signup?ref=dsh-web-search-free>  |
| Keenable             |  ✓   |  ✓   |   部分   | 100,000 次/月（需 API Key）                | <https://app.keenable.ai/console/api-keys>               |

表格顺序即默认调用顺序：按可持续免费次数从多到少（不限量 > 每日重置 > 每月重置 > 一次性），相当时注册/绑卡门槛低的优先。

- **Keenable**：可选，仅在填写 Key 后启用，默认排在最后。在默认数据政策下，无论是否使用 Key，Keenable 都会记录查询、结果、IP 和 User-Agent，且未设定固定保留期限（[数据与隐私](https://docs.keenable.ai/data-privacy)）。
- **抓取**：只能搜索的引擎（✗）不参与抓取。没有可用的抓取引擎时，`web_fetch` 退回无 Key 的 Jina Reader 和 dsh 本地抓取（见[高级设置](#高级设置)）。
- **结果日期**：决定模型能否判断时效。Brave 最全（实测 18/20）；Tavily 通用搜索不返回日期，Firecrawl、AnySearch 没有该字段。在意时效可把 Brave 往前挪。

<details>
<summary>各引擎注意事项</summary>

- **Jina**：`s.jina.ai` 每次扣 1 万 token，约够 1,000 次搜索，用完不重置。
- **Exa**：余额不清零，约 1,400 次基础搜索。
- **TinyFish**：免费层 Search 30 次/分钟、Fetch 150 URL/分钟。
- **SearXNG**：「Key」框填实例地址（如 `https://searx.example.com`），可添加多个。实例需在 `settings.yml` 的 `search.formats` 里加上 `json`，否则返回 403。
- **百度千帆**：Key 在百度智能云 API Key（V2）页面创建，旧版 AK/SK 不可用。只搜中文网页。
- **火山引擎**：Key 来自联网搜索控制台的「API Key 管理」，火山方舟（Ark）的 Key 不可用。每月 1 日重置，只搜中文网页。

</details>

## 安装

前置条件：**dsh ≥ 0.2.2-rc.2**，`pnpm` 在 `PATH` 上。较旧的 dsh 请使用插件 1.10.x。

**在 dsh 界面里安装**：侧边栏「插件」→ 右上角「添加插件」→ 输入 `dsh-web-search-free` → 「安装」。

![在 dsh 中添加插件的步骤](https://raw.githubusercontent.com/MochiNek0/dsh-web-search-free/main/docs/download.png)

**或用命令行安装**。配置卡片只在 Web 界面出现，因此一般装到 `web` profile：

```sh
dsh plugin --profile web add dsh-web-search-free
```

安装后 dsh 自动对账 `dsh.profile.bundles`，插件即接管 web 搜索与抓取。

> **例外**：如果 profile 的 `cordis.patch.yml` 里已经有一条 `- id: web`（打开过 dsh「插件 → 网页搜索 → 启用新版 Web 搜索 API」开关就会写入），它会覆盖插件的设置，插件装上了也不会被调用。插件会在日志和卡片顶部提示这种情况，处理方法见[插件没有接管搜索](#插件没有接管搜索)。

<details>
<summary>从本地源码安装</summary>

```sh
pnpm install
pnpm build                          # 生成 dist/（已 gitignore）
dsh plugin --profile web add .
```

本地目录以链接方式安装，之后重新 `pnpm build` 即生效；改客户端代码后刷新浏览器即可。

</details>

## 配置

运行 `dsh web`，找到配置卡片：

| dsh 版本     | 卡片位置                                                                 |
| ------------ | ------------------------------------------------------------------------ |
| ≥ 0.2.2-rc.2 | 侧栏 **免费网页搜索** 图标（取消固定：悬停图标行点图钉；重新固定：**更多** 菜单） |

从 0.2.2-rc.2 起，侧栏的 **更多** 菜单会列出未固定面板，可把本插件的图标重新固定；取消固定使用图标行上的图钉。

有两个更近的入口，打开的是同一张表单：

- **侧栏的「免费网页搜索」图标**（≥ 0.2.2-rc.2）：点开就是整页表单；不喜欢可以把鼠标移到图标行上点图钉取消固定（仅本次运行有效，重启 dsh 会恢复）。想长期隐藏，在表单顶部（「web_fetch」开关下方）关掉「在左侧栏显示入口」并保存（即配置项 `showSidebarPanel: false`，写入 profile 的 `cordis.patch.yml`），入口会改到「设置」里。
- **会话顶栏的地球图标**：点开即是「快速配置」弹窗；还没配任何引擎时图标上有一个小圆点。不想要可以在「高级设置」底部关掉「在会话顶栏显示快捷入口」（只影响当前浏览器）。

1. **点击引擎行**展开，粘贴 Key 后按回车添加；可添加多个（一次粘贴多行也行），用 `↑` 调整先后，单独显示或移除。行内「获取 API Key ↗」直达申请页。
2. **拖动 `⋮⋮` 手柄**调整「调用顺序」：靠前的先调，失败按序 fallback。
3. 顶部开关 **「启用 web_fetch」**：关闭后模型调用 `web_fetch` 会收到明确的错误。
4. 点 **保存**，下一次搜索即生效，无需重启。

至少配置一个引擎，或在「高级设置」里开启「Parallel 免 Key 搜索兜底」并保存。

卡片还提供（宿主未提供插件路由时自动隐藏）：

- **测试 Key**：每个 Key 做一次小搜索，显示成功与否、条数、耗时或原始报错。每个 Key 消耗一次额度。
- **用量统计**：按引擎、Key 显示调用次数、成功率、平均耗时、最近错误、冷却状态和缓存命中。仅存内存，重启清零。
- **检查更新**：由宿主进程查询 npm registry，有新版时给出升级命令。

### 高级设置

卡片底部「高级设置」默认收起，不改也能用。顶部的**快捷预设**（省额度 / 速度优先 / 质量优先 / 中文优先 / 恢复默认）可叠加，保存后生效。

| 设置            | 字段                  | 说明                                                                                                                                   |
| --------------- | --------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 搜索策略        | `searchStrategy`      | `fallback`（默认）逐个尝试，弱结果继续寻找更好来源、仅作最后兜底；`race` 同时调前 N 个、取最快有效结果；`merge` 同时调前 N 个并融合，部分失败或偏弱时继续补位。后两者可能消耗超过 N 份额度 |
| 并发引擎数      | `parallelEngines`     | 2–4，默认 2，仅 `race` / `merge` 使用                                                                                                  |
| 结果地区 / 语言 | `region` / `language` | 默认 `auto`。Brave、SerpApi、Serping API、TinyFish、AnySearch 两项都支持；Tavily、Exa 仅地区；SearXNG 仅语言；其余不支持            |
| 时间范围        | `freshness`           | `any`（默认）/ `day` / `week` / `month` / `year`。AnySearch、Jina 不支持并在有其他引擎时跳过；百度千帆的 `day` 按一周查。宿主会丢弃**能解析日期**且超出范围的结果，无日期结果保留 |
| 屏蔽域名        | `blockedDomains`      | 每行一个，含子域名                                                                                                                     |
| 优先域名        | `preferredDomains`    | 每行一个，这些域名的结果排到最前                                                                                                       |
| 摘要长度        | `snippetLength`       | 100–1000，默认 300；优先截取查询词附近的片段                                                                                       |
| Tavily 搜索深度 | `tavilySearchDepth`   | `basic`（默认，1 credit）/ `advanced`（2 credits）                                                                                     |
| Parallel 搜索兜底 | `keylessParallelSearch` | 默认关闭。已配置的引擎都没有可用结果时，尝试一次免 Key 搜索。 |
| 抓取来源        | `fetchSource`         | `providers`（默认）：有 Key 的引擎 → 开启时无 Key Jina → dsh 本地抓取；`dsh`：只用 dsh 本地抓取（免费、不经第三方，但不渲染 JS）             |
| 无 Key 抓取兜底 | `keylessJinaFetch`    | 默认开启，有 Key 的抓取都失败时用无 Key 的 Jina Reader（20 次/分钟，URL 会发给 Jina）                                                  |
| 缓存时长        | `cacheMinutes`        | 0–60 分钟，默认 10；相同请求直接返回缓存，不耗额度。0 为关闭                                                                           |

每次 (引擎, Key) 尝试单独限时（搜索 10 秒、抓取 20 秒）。返回 401/402/403/429（及 Tavily 的 432/433）或提示额度用尽的 Key 会暂时排到链尾（429 优先按 `Retry-After`，最长 30 分钟，未提供时为 2 分钟；其余 30 分钟）。只是某个网页抓取失败时不会冷却 Key。全部失败时，报错会列出每次尝试的原因（Key 已打码）。

所有搜索策略都会经过统一后处理：校验 HTTP(S) URL、规范化去重、再次屏蔽域名、丢弃超出时间范围的结果，并截断到请求的结果数。结果保持引擎（或 merge 融合后）的排序，只把优先域名提到最前。日期会统一为 ISO-8601，`5 days ago`、`3天前`、`昨天` 等相对时间会在收到响应时换算，百度的时间按北京时间解析。

开启 Parallel 搜索兜底后，`fallback`、`race` 和 `merge` 都会先走原有流程，只在没有可用结果时尝试 Parallel。只要已有结果可用，即使偏弱也直接保留。未配置其他引擎时可单独使用。免 Key 通道免费、有速率限制，429 会按 `Retry-After` 暂停尝试，最长 30 分钟。该通道使用 Parallel 的默认地区和语言，屏蔽域名和时间范围仍由宿主过滤。

使用兜底时，dsh 主机会把搜索词发到 `mcp.parallel.ai`，并附带用于标识本插件的固定 User-Agent。Parallel 会收到主机的出口 IP。请勿将敏感查询发送给此服务。政策说明参见 [Parallel 隐私政策](https://parallel.ai/privacy-policy)和[服务条款](https://parallel.ai/customer-terms)。

### 质量优先配置示例

```yaml
- id: web-search-free
  config:
    providerOrder: [serpingapi, brave, exa, tavily]
    searchStrategy: merge
    parallelEngines: 2
    tavilySearchDepth: advanced
    snippetLength: 500
```

中文大陆资料可把 `serpingapi` 换成 `baidu` 或 `volcengine`；新闻场景再加 `freshness: week` 和较短的 `cacheMinutes`。避免同时融合 `serpapi` 与 `serpingapi`，它们主要使用同一 Google 索引，会产生虚假的“多源共识”。

### 手动配置

找不到卡片时（浏览器控制台会打印 `[web-search-free] no settings card mounted: …`，欢迎贴到 issue），可以直接编辑 `~/.dsh/profiles/web/cordis.patch.yml`。插件安装时已插入 `web-search-free` 行，这里**按 id 覆盖它的 config**，不要再写 `insert`：

```yaml
- id: web-search-free
  config:
    tavilyApiKey: tvly-xxxxxxxx
    exaApiKey: |-
      key-1
      key-2
    providerOrder: [tavily, exa, tinyfish]
    searchStrategy: merge
```

字段名见 `src/index.ts` 的 `Config`：`<引擎>ApiKey`（单个 Key 写字符串，多个 Key 写 YAML 列表；1.11.1 及更早的多行字符串仍可读取，下次在卡片里保存时会转成列表）、`enableFetch`、`providerOrder` 以及上表字段。改完重启 dsh 生效。dsh ≥ 0.1.7 的卡片也写这个文件，保存时会覆盖同名字段。

### 升级到 dsh 0.1.7 后 Key 不见了

dsh 0.1.7 把配置从 `~/.dsh/settings.yaml` 迁移到 profile 的 `cordis.patch.yml`，迁移只跑一次。如果当时插件没能启动（1.5.x 在 0.1.7 上会卡在 "Failed to load plugins"），Key 会留在 `~/.dsh/settings.yaml.imported` 里。插件检测到这种情况时，会在日志和卡片上提示。可以在卡片里重新填 Key，或者把下面这段交给 dsh：

> 把 dsh 主目录（默认 ~/.dsh）下 settings.yaml.imported 里 web-search-free 段的所有字段，原样写进当前 profile 的 cordis.patch.yml，作为 id 为 web-search-free 的 entry 的 config；该 entry 不存在就新增。保留原文件的注释和格式，改动前先备份。

### 插件没有接管搜索

dsh 的配置分层叠加：各 bundle 的 patch → profile 的 `cordis.patch.yml` → `--patch`，同一 id 的 `config` 整段替换，后面的层胜出。本插件的 bundle patch 把 `web` 指向 `web-search-free`，但如果 profile 的 `cordis.patch.yml` 里已经有：

```yaml
- id: web
  name: "@deepseek-ai/dsh-web"
  config:
    searchProvider: deepseek-search-api
    fetchProvider: deepseek-fetch-api
```

插件这一层就被盖掉了。把两个值改成 `web-search-free`，或者整条删掉，保存后立即生效。

## 更新与卸载

```sh
dsh plugin --profile web update dsh-web-search-free
dsh plugin --profile web remove dsh-web-search-free
```

卸载后 web 搜索/抓取回落到 `deepseek-official`。注意：

- **卸载前先点卡片底部「清空全部配置」**，否则 Key 会留在 dsh 的配置文件里。
- **卸载后重启 dsh**，否则搜索会报 `WEB_PROVIDER_CONFIGURED_MISSING`。

## 工作原理

插件是一个 dsh bundle 层：`cordis.patch.yml` 插入 `web-search-free` 行，并把 `web` 行的 `searchProvider` / `fetchProvider` 指向它。宿主半边（`src/index.ts`）注册搜索与抓取 provider，按 `providerOrder` 依次调用；客户端半边（`src/client.tsx`）提供配置卡片。实现细节见源码注释。

开发提示：`@deepseek-ai/*` 不能进 `dependencies` 或非 optional 的 `peerDependencies`，否则会在用户 profile 里装出一份私有副本、遮蔽宿主实例。改动 `package.json` 后请运行 `pnpm run check`（发布前也会自动检查）。

## 推荐：dsh desktop

同一作者的 [dsh desktop](https://github.com/MochiNek0/dsh-desktop) 是 dsh web 的轻量桌面客户端，和本插件一起用很方便：

- **安装包只有几 MB**（Windows 2.5 MB、macOS 6.3 MB、Debian 4.1 MB），打开就在原生窗口里运行 dsh，不用开终端、不用管端口；会话和配置跟命令行里的 dsh 是同一份。
- **手机也能用**：扫码配对后，手机浏览器里就是电脑上的那个 dsh，支持局域网、Tailscale 和 Cloudflare 三种连接方式。
- **托盘与通知**：任务跑完或等你确认时弹系统通知；托盘列出正在运行的会话；快捷键唤出快速提问框。
- **插件面板**：可视化管理 dsh 插件。本插件就在面板的推荐列表里，点一下就能装。

下载：[官网](https://dsh-desktop.cc.cd/) · [GitHub Releases](https://github.com/MochiNek0/dsh-desktop/releases/latest)

## 反馈

dsh 仍在快速迭代，插件可能有跟不上的时候。遇到问题请提 [issue](https://github.com/MochiNek0/dsh-web-search-free/issues)，附上 dsh 版本和报错信息。

## 许可证

[MIT](https://github.com/MochiNek0/dsh-web-search-free/blob/main/LICENSE)
