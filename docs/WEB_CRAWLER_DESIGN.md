# 通用网页抓取工具（Web Crawler）项目设计方案

> 版本：v1.0 草案
> 目标：做一个**独立于 agent-harness** 的通用网页抓取工具，输入 URL 即可稳定拿到结构化网页数据，解决当前 Agent「不能爬网页」的问题。
> 状态：设计阶段，待评审后开工。

---

## 一、背景与痛点

当前 `agent-harness` 里虽然内置了 `web_search` / `web_fetch` 两个工具，但实际使用时**经常拿不到网页数据**，根因有三：

1. **工具调用识别不稳定**：New API 中转背后是 Claude 系模型，用 XML 而非标准 `tool_calls` 返回工具调用，格式每次都不一样（已写兼容层，但仍是被动适配，脆弱）。
2. **抓取能力太弱**：现有 `web_fetch` 只是 `fetch(url)` + 截断 4000 字，遇到 JS 渲染页、编码错乱、反爬页面就抓不到正文。
3. **能力耦合在 Agent 里**：抓取逻辑和对话循环绑在一起，无法单独调试、复用、批量跑。

**结论**：把「抓取」这件事从 Agent 里拆出来，做成一个**独立、稳定、可单测、可复用**的通用工具。Agent 以后只管调用它。

---

## 二、项目目标

### 2.1 功能目标

| 编号 | 目标 | 说明 |
|------|------|------|
| G1 | 单页抓取 | 给一个 URL，返回标题、正文、发布时间、作者、关键词、链接列表 |
| G2 | 正文提取 | 自动去掉导航/广告/页脚，只留可读正文（核心指标） |
| G3 | 多格式输出 | Markdown / JSON / 纯文本，落盘或 stdout |
| G4 | 批量并发 | 支持 URL 列表文件，并发抓取、限速、失败重试 |
| G5 | 稳健容错 | 超时、重试、编码检测、异常 URL 全部兜住，单条失败不影响全局 |
| G6 | 可被 Agent 调用 | 提供 CLI + HTTP API 两种调用方式，方便接入 agent-harness |

### 2.2 非功能目标

- **稳定**：同一 URL 多次抓取结果一致；网络抖动自动重试。
- **快速**：单页 P95 < 3s（静态页），并发可配置。
- **可维护**：模块边界清晰，抓取/解析/输出解耦，核心逻辑可单测。
- **合规**：遵守 `robots.txt`、设置合理 UA 与请求间隔，不做恶意压测。

---

## 三、功能需求（FR）

### FR-1 单页抓取
- 命令：`crawl <url>`
- 输出：结构化 JSON（见第九节数据结构）
- 支持 http / https，非法 URL 给出明确报错。

### FR-2 内容提取
- 标题：优先 `<h1>` → `<title>` → og:title。
- 正文：基于文本密度 + 标签权重的正文提取（类似 readability 算法）。
- 元数据：author、publish_time、description、keywords、og:image。
- 链接：页内所有 `a[href]`，转绝对 URL，去重，标注 anchor 文本。
- 图片：`img[src]` 转绝对 URL，去重。

### FR-3 输出格式
- `--format json|md|txt`，默认 `json`。
- `-o <file>` 落盘；不指定则输出到 stdout。
- Markdown 输出保留标题层级、段落、链接、图片。

### FR-4 重试与超时
- `--timeout` 单请求超时，默认 15s。
- `--retries` 失败重试次数，默认 2，指数退避。
- 对 429 / 5xx 自动重试，4xx（除 429）不重试。

### FR-5 批量并发
- `crawl-batch urls.txt`
- `--concurrency` 并发数，默认 5。
- `--delay` 每请求间隔（毫秒），默认 1000，防止被封。
- 实时进度输出，最终结果汇总（成功/失败/跳过）。

### FR-6 反爬基础能力
- 自定义 UA（内置常见浏览器 UA 池，随机轮换）。
- 支持自定义请求头 `--header "Key: Value"`。
- 支持 Cookie：`--cookie` 或从文件读。
- 支持代理 `--proxy`。
- 可选 JS 渲染模式（Playwright），仅对需要的站点开启（重量级）。

### FR-7 命令行接口
- 子命令：`crawl`、`crawl-batch`、`config`、`version`。
- `--help` 完整帮助；`--verbose` 调试日志。

### FR-8 与 Agent 集成
- **CLI 模式**：Agent 通过子进程调用 `crawl <url>`，拿 stdout JSON。
- **HTTP API 模式**：内置一个本地 HTTP 服务 `serve`，Agent 通过 `web_fetch` / `fetch` 调 `http://127.0.0.1:<port>/crawl?url=...`。
- 两种模式共用同一套抓取内核。

---

## 四、非功能需求（NFR）

| 类别 | 要求 |
|------|------|
| 性能 | 静态页 P95 < 3s；并发抓取吞吐可配置 |
| 健壮性 | 单 URL 失败不影响批次；所有异常有明确错误码与日志 |
| 可测试 | 正文提取、URL 归一化、编码检测为纯函数，可单测 |
| 可扩展 | 抓取器、解析器、输出器均以接口形式解耦，便于替换 |
| 合规 | 默认遵守 robots.txt，默认限速，UA 声明为爬虫 |

---

## 五、技术选型

### 5.1 语言对比

| 维度 | Python（推荐） | Node.js（备选） |
|------|----------------|-----------------|
| HTTP 客户端 | requests / httpx（成熟） | fetch / axios |
| HTML 解析 | BeautifulSoup + lxml（正文提取最强） | cheerio |
| 正文提取 | readability-lxml / trafilatura（开箱即用） | 需自研或移植 |
| 编码检测 | chardet / charset-normalizer | 需额外库 |
| JS 渲染 | Playwright（成熟） | Playwright 同样支持 |
| 生态丰富度 | ★★★★★ | ★★★☆☆ |
| 与 agent-harness 同栈 | 否 | 是 |

### 5.2 推荐方案

**Python 3.10+**，依赖：

```
requests>=2.31          # HTTP 请求
beautifulsoup4>=4.12    # HTML 解析
lxml>=4.9               # 高性能解析后端
readability-lxml        # 正文提取（核心）
trafilatura>=1.6        # 正文提取备选/兜底
charset-normalizer      # 编码检测
pydantic>=2             # 数据结构校验
click>=8.1              # CLI 框架
playwright>=1.40        # 可选：JS 渲染（按需安装）
```

**理由**：爬虫场景下 Python 的正文提取生态（readability / trafilatura）是 Node.js 难以比拟的，而正文提取正是本项目的核心价值点。若坚持与 agent-harness 同栈（TypeScript），可用 `cheerio` + 自研文本密度算法，但工作量明显更大。

> 决策点：等技术评审确认语言。若选 Node.js，第六~八节的模块设计不变，仅替换实现库。

---

## 六、系统架构

```mermaid
flowchart TB
    CLI[CLI 入口<br/>click] --> CORE[抓取内核 Crawler]
    API[HTTP 服务<br/>serve] --> CORE
    CORE --> FETCH[Fetcher<br/>请求/重试/限速/UA]
    CORE --> PARSE[Parser<br/>HTML 解析/正文提取]
    CORE --> OUT[Renderer<br/>json/md/txt]
    FETCH --> ROBOTS[RobotsTxt 检查]
    FETCH --> CACHE[(可选缓存)]
    PARSE --> READ[readability/trafilatura]
    CORE --> LOG[日志/错误码]
```

### 模块职责

| 模块 | 职责 | 关键类/函数 |
|------|------|-------------|
| CLI | 参数解析、子命令路由 | `cli.py` |
| API | HTTP 暴露 `/crawl` `/health` | `server.py` |
| Crawler | 编排抓取全流程 | `Crawler.crawl(url, opts)` |
| Fetcher | HTTP 请求、重试、超时、限速、UA、代理、Cookie | `Fetcher.fetch(url)` |
| Parser | HTML → 结构化数据（正文/元数据/链接） | `Parser.parse(html, url)` |
| Renderer | 结构化数据 → 目标格式 | `Renderer.render(data, fmt)` |
| Robots | robots.txt 解析与允许性判断 | `Robots.allowed(url)` |
| Cache | 可选：按 URL+时间缓存响应 | `Cache.get/set` |

---

## 七、目录结构

```
web-crawler/
├── README.md                 # 使用说明
├── pyproject.toml            # 依赖与项目元数据
├── requirements.txt          # 依赖锁定
├── src/
│   └── crawler/
│       ├── __init__.py
│       ├── cli.py            # CLI 入口
│       ├── server.py         # HTTP API
│       ├── core.py           # Crawler 编排
│       ├── fetcher.py        # HTTP 层
│       ├── parser.py         # 解析层
│       ├── renderer.py       # 输出层
│       ├── robots.py         # robots 检查
│       ├── models.py         # 数据结构（pydantic）
│       ├── errors.py         # 异常与错误码
│       └── utils.py          # URL 归一化、编码检测等
├── tests/
│   ├── test_parser.py        # 正文提取单测（用固定 HTML fixture）
│   ├── test_fetcher.py       # 用本地 mock server
│   ├── test_models.py
│   └── fixtures/             # 测试用 HTML 样本
├── examples/
│   └── batch_urls.txt        # 示例 URL 列表
└── .env.example              # 可选：代理/API key 配置模板
```

---

## 八、核心流程

```mermaid
sequenceDiagram
    participant U as 用户/Agent
    participant C as Crawler
    participant F as Fetcher
    participant R as Robots
    participant P as Parser
    participant O as Renderer

    U->>C: crawl(url, opts)
    C->>R: allowed(url)?
    R-->>C: yes/no
    alt 不允许
        C-->>U: 错误：robots 禁止
    else 允许
        C->>F: fetch(url) 带重试/超时/限速
        F-->>C: html + 最终URL + 状态码
        C->>P: parse(html, final_url)
        P-->>C: 结构化数据
        C->>O: render(data, format)
        O-->>C: 字符串
        C-->>U: 输出
    end
```

**失败路径**：任意环节抛异常 → 统一转成 `CrawlError`（带错误码）→ 记录日志 → 单页返回失败结果，批次继续。

---

## 九、数据结构与接口设计

### 9.1 输出 JSON Schema

```json
{
  "url": "https://example.com/post/1",
  "final_url": "https://example.com/post/1?from=crawler",
  "status": 200,
  "title": "文章标题",
  "text": "正文纯文本……",
  "markdown": "# 文章标题\n\n正文……",
  "metadata": {
    "author": "张三",
    "publish_time": "2026-01-01",
    "description": "摘要",
    "keywords": ["关键词1", "关键词2"],
    "og_image": "https://example.com/img.jpg"
  },
  "links": [
    { "url": "https://example.com/a", "anchor": "相关链接" }
  ],
  "images": [
    "https://example.com/img1.jpg"
  ],
  "fetched_at": "2026-11-26T09:00:00+08:00",
  "error": null
}
```

失败时：`status` 为 0 或 HTTP 码，`error` 为错误码字符串，`text`/`markdown` 为空。

### 9.2 CLI 用法示例

```bash
# 单页抓取，JSON 输出到 stdout
python -m crawler crawl https://example.com/post/1

# 输出 Markdown 并落盘
python -m crawler crawl https://example.com/post/1 --format md -o out.md

# 批量并发，限速 2 秒
python -m crawler crawl-batch examples/batch_urls.txt --concurrency 5 --delay 2000 -o results/

# 起本地 HTTP 服务供 Agent 调用
python -m crawler serve --port 8765

# 调试模式
python -m crawler crawl https://example.com --verbose --retries 3 --timeout 20
```

### 9.3 HTTP API

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/health` | 健康检查，返回 `{"ok": true}` |
| GET | `/crawl?url=<url>&format=json` | 抓取单页，返回结构化结果 |
| POST | `/crawl/batch` | body 为 URL 数组，返回批量结果 |

> 安全提示：若服务暴露到公网，务必加 token 鉴权；默认只监听 `127.0.0.1`。

---

## 十、实现步骤（分阶段）

### Phase 1 — MVP（最小可用）
- [ ] 项目骨架：`pyproject.toml`、`src/crawler/` 目录、基础模块。
- [ ] `Fetcher`：requests + 超时 + UA + 基础重试。
- [ ] `Parser`：标题 + 正文（readability）+ 元数据。
- [ ] `Renderer`：JSON / txt。
- [ ] `CLI`：`crawl` 子命令。
- [ ] 单测：用 3~5 个固定 HTML fixture 验证正文提取。

**验收**：`crawl <url>` 能稳定返回正确的标题与正文。

### Phase 2 — 健壮性
- [ ] 编码检测（charset-normalizer）。
- [ ] 完整重试策略（429/5xx 指数退避）。
- [ ] `Robots` 检查与限速。
- [ ] 统一错误码与日志。
- [ ] URL 归一化（相对链接转绝对、去重）。

**验收**：异常 URL、乱码页、超时、429 均能被正确处理，不崩。

### Phase 3 — 批量与并发
- [ ] `crawl-batch` 子命令 + 线程池。
- [ ] 进度条 + 汇总报告。
- [ ] Markdown 输出 + 图片/链接提取。
- [ ] 可选缓存。

**验收**：100 个 URL 批量抓取，限速生效，结果汇总准确。

### Phase 4 — 集成与增强
- [ ] `serve` HTTP API。
- [ ] 接入 agent-harness：把 `web_fetch` 工具改为调用本工具 API。
- [ ] 可选 JS 渲染模式（Playwright）。
- [ ] 代理 / Cookie / 自定义头。

**验收**：Agent 能通过新工具稳定拿到网页正文，不再出现「无法爬取」。

---

## 十一、关键实现细节

### 11.1 正文提取策略（核心）
1. 用 `lxml` 解析 HTML，先删除 `script`/`style`/`nav`/`footer`/`aside`/广告 class 节点。
2. 走 `readability-lxml` 提取主内容区；失败则回退 `trafilatura`；再失败则用「文本密度最高节点」兜底。
3. 正文后处理：合并空白行、去掉短于阈值的噪声行、保留段落结构。

### 11.2 编码检测
- 优先 HTTP header 的 `charset` → HTML `<meta charset>` → `charset-normalizer` 猜测。
- 解码失败用 `errors='replace'` 兜底，避免整页崩溃。

### 11.3 URL 归一化
- `urljoin(base, href)` 转绝对地址。
- 去掉 `#fragment`、统一 host 大小写、去重保序。

### 11.4 反爬应对（合规范围内）
- UA 轮换 + 真实 Accept/Accept-Language 头。
- 默认限速 1s/请求；遇 429 按 `Retry-After` 退避。
- 不绕过登录墙、不破解验证码、不恶意并发。

---

## 十二、测试方案

| 层级 | 内容 | 工具 |
|------|------|------|
| 单元测试 | 正文提取、URL 归一化、元数据解析、编码检测 | pytest + 固定 HTML fixture |
| 集成测试 | 本地 mock HTTP server 验证重试/超时/状态码处理 | pytest + http.server |
| 端到端 | 对 3~5 个真实静态页面抓取，人工核对正文正确性 | 手工 + CI 可选 |
| 回归 | 每次改动跑全量单测 | pytest |

**关键 fixture**：新闻文章、博客长文、带大量导航/广告的页面、纯 JS 空壳页、乱码页。

---

## 十三、与 agent-harness 集成

### 方案 A：CLI 子进程（简单，推荐起步）
- Agent 的 `web_fetch` 工具内部执行 `python -m crawler crawl <url> --format json`。
- 优点：改动小，进程隔离；缺点：每次启动 Python 有开销。

### 方案 B：HTTP API（推荐最终形态）
- 服务器常驻 `python -m crawler serve --port 8765`。
- Agent 的 `web_fetch` 改为 `fetch('http://127.0.0.1:8765/crawl?url=...')`。
- 优点：无启动开销、可并发、易监控；缺点：多一个常驻进程。

### 方案 C：工具注册表（长期）
- 在 agent-harness 的 tool 注册里把 `web_fetch` 指向本工具，统一工具描述与参数。
- 配合已有的 XML 工具调用兼容层，Agent 即可稳定调用。

---

## 十四、风险与合规

| 风险 | 应对 |
|------|------|
| 目标站结构多变，正文提取失效 | 多算法兜底 + fixture 回归 + 可配置选择器覆盖 |
| 被目标站封 IP | 默认限速、UA 轮换、代理支持、遵守 robots |
| 法律风险（版权/隐私） | 只抓公开页面，不存敏感数据，遵守 robots 与服务条款 |
| JS 渲染页抓不到 | 可选 Playwright 模式，但成本高，按需开启 |
| 依赖升级导致行为变化 | 锁定依赖版本，CI 跑回归 |

---

## 十五、里程碑

| 阶段 | 产出 | 验收标准 |
|------|------|----------|
| M1 | MVP（Phase 1） | 单页抓取返回正确标题+正文 |
| M2 | 健壮性（Phase 2） | 异常场景不崩，错误码清晰 |
| M3 | 批量并发（Phase 3） | 百级 URL 稳定抓取并汇总 |
| M4 | Agent 集成（Phase 4） | Agent 不再出现「无法爬取网页」 |

---

## 附录 A：示例命令速查

```bash
python -m crawler crawl https://example.com              # 默认 JSON
python -m crawler crawl https://example.com -f md -o a.md
python -m crawler crawl-batch urls.txt -c 5 -d 1000 -o out/
python -m crawler serve --port 8765
curl 'http://127.0.0.1:8765/crawl?url=https://example.com'
python -m pytest tests/ -v
```

---

## 附录 B：待确认决策点

1. **实现语言**：Python（推荐，正文提取生态强）还是 Node.js（与 agent-harness 同栈）？
2. **部署位置**：与 agent-harness 同服务器（`/root/web-crawler`）还是独立目录？
3. **JS 渲染**：第一阶段是否需要 Playwright？建议先不做，静态页够用再补。
4. **HTTP API 鉴权**：是否需要 token？若只监听 127.0.0.1 可暂不做。
