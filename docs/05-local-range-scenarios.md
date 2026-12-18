# 本地靶场场景清单（作者 2026-10-21 签收；之后的改动按 AGENTS.md 先提案）

2026-10-15。对应 `03` §10 第 5 条。靶场是**唯一**的端到端测试对象：所有验收、演示、合规说明都对着它跑，不碰第三方站点。每个场景演示一种通用模式，页面不模仿任何真实站点的品牌或界面。

标注：**P1** 阶段 1 必须过；**P1\*** 阶段 1 实现但允许「待验」（依赖 `chrome.debugger` 的能力，先量再说）；**P2** 阶段 2 才验收，场景现在定下来，服务端可以先写。

## 1. 靶场本身

- **现状**：靶场是 `test/e2e/site.ts`，一组 `startXxxSite()` 函数，各自用 `Bun.serve` 在 `127.0.0.1` 的随机端口起一个站点；跨源场景再起一个服务，用 `http://localhost:<端口>` 当 B 源（与 `127.0.0.1` 不同站点）。由各 e2e 文件（`test/e2e/*.e2e.test.ts`）在进程内启动、用完即停，`bun run test:e2e` 一条命令跑全部；默认的 `bun test` 不碰它。
- **oracle**：每个站点记下自己发出的正文（`served`：路径 → 正文字节的 sha256）和收到的请求（`hits`，或站点自己的日志字段），测试拿证据包与它比对；期望值写成 `site.ts` 里的字面量（如 `S22_*`）和本文各场景的 expected，由写场景的人写，不由 AI 为了让测试通过去改。
- 场景编号 → `site.ts` 的站点与路由 → e2e 文件的对照见 §21 场景索引。
- 原计划（10-15）的 `range/` 目录与 `tabcap range serve`（固定端口 `127.0.0.1:4310` / `localhost:4311`）、种子生成的数据、`/__range/journal` 日志与 `reset`、每场景一个目录加 `expected.json`、`x-range-*` 响应头、`tabcap range selftest`（L1）都没有实现，不排期（`06` §1）。

## 2. 场景

### s01 plain-json（P1）

- 页面 `fetch('/api/items?page=1')`，渲染列表；目标文字是某条 `title`。
- 证明：基础录制；`find` 命中并给出 JSON 路径。
- expected：`find "<title>"` → `[{request: "GET /api/items?page=1", path: "$.items[2].title", decode: []}]`。

### s02 multipage-nav-race（P1，验收 2 核心）

- 页面 A 加载后发 3 个请求：`/api/fast`（立即回）、`/api/slow`（服务端延迟 800 ms）、点击「下一页」时在 click 处理器里 `fetch('/api/before-leave', {method:'POST'})` 然后**立刻** `location.href='/s02/b'`。页面 B `XHR /api/b-data`，再有链接到 C（整页跳转），C 发 `/api/c-data`。
- 证明：跳转前的请求正文不丢（`before-leave` 必须有正文，这要求 `04` §5.2 第 8 条的 Fetch 拦截默认开）；被导航取消的 `slow` 记为 `outcome:"incomplete", bodyMissing.reason:"navigated"`，不是悄悄消失（【实测】spike 2：取消的请求不发 `loadingFailed`）；三页请求各自挂在正确的 `nav` 纪元。
- expected：`journal ⊆ bundle`（按 method+url+bodySha256），例外清单 `[{url:"/api/slow", allow:"incomplete-navigated"}, {url:"/api/medium", allow:"incomplete-navigated"}]`；`nav` 事件 3 条（`navigation`）。
- 这也是 `04` §5.2 第 8 条「跳转竞态」的测量场景：报告漏取率，目标 0。临时版的 spike 2 结果：Network 急取对 finished 的请求 0 漏，`before-leave` 100% 丢；Fetch 拦截 100% 救回。

### s03 spa-routes（P1）

- 单页：`#/list` → `#/detail/7` → `pushState('/s03/app/settings')` → 后退 → 前进；每个路由各发一个 XHR。
- 证明：`history` 类 `nav` 事件、`back_forward` 识别、请求归属纪元。
- expected：`nav` 序列 `[navigation, history×3, back_forward×2]`，每个路由请求的 `nav` 指向对应纪元。

### s04 encodings（P1，验收 3 正例）

同一段目标文字 `「靶场 s04 目标文本 ✓」`（含中文、全角、emoji）通过 12 条通道返回，页面全部渲染出来：

| 通道 | 服务端做法 | `find` 应报的解码链 |
|---|---|---|
| a plain | `application/json` 明文 | `[]` |
| b gzip-wire | `content-encoding: gzip` | `[]`（CDP 已解；导入 HAR 时为 `["gzip"]`） |
| c br-wire | `content-encoding: br` | 同上 `["br"]` |
| d base64-field | `{"data":"<base64(json)>"}` | `["base64","json"]` |
| e base64-gzip-field | `{"data":"<base64(gzip(json))>"}` | `["base64","gzip","json"]` |
| f unicode-escape | JSON 里 `靶场…` | `["json-unescape"]` |
| g nested-json-string | `{"payload":"{\"title\":\"…\"}"}` | `["json-string","json"]` |
| h form-urlencoded | 响应 `application/x-www-form-urlencoded` | `["urldecode"]` |
| i html-entities | HTML 片段 `&#x9776;&#22330;…` / `&amp;` | `["html-entities"]` |
| j jsonp | `cb({...})` | `["jsonp","json"]` |
| k sse | `text/event-stream` 三条 `data:` | `["sse"]` |
| l ndjson-chunked | chunked 传输、每行一个 JSON | `["ndjson"]` |

- 证明：`find` 对每条通道都命中并正确报解码链；输出里列出「搜了多少个正文、跳过了哪些（二进制/超限）、用了哪些解码器」。
- expected：12 条全命中；另有一条**阴性对照**：搜一段不存在的文字 → 0 命中、**不**提示加密（页面没有高熵正文时）。
- 配套 HAR 夹具：`fixtures/har/s04-devtools.har`（人用 DevTools 对此场景导出一次）、`fixtures/har/s04-gzip-raw.har`（脚本合成：正文仍是压缩字节 + base64），导入后 `find` 结果与自录一致。

内嵌状态步骤（0.4-H，作者 10-16 定；靶场场景见 §5 s41）：HTML 文档里的内嵌状态是解码链的三个内置步骤，`find` / `where` / `deps` 共用，不走适配器的 `decode` 钩子；页面脚本一律不执行，只做有上限的文本扫描。步骤名是契约的一部分：

| 步骤 | 识别 | 节点地址与路径 | 上限与失败 |
|---|---|---|---|
| `script-json` | `<script type="application/json">`、`<script type="application/ld+json">`（含 Next.js `<script id="__NEXT_DATA__" type="application/json">`） | `script[<n>]`，n 是这类 script 在文档里的序号（解不开的也占号）；其下接 `.$` 再接 JSON 路径：`script[0].$.props.pageProps.rows[0].amount`，非标识符键照 `find` 的写法加引号：`script[1].$["@graph"][0].sku`。`find` 的命中带 `node`（地址、`id`、`type`） | 单个 > 4 MiB（UTF-8 字节）不解，记 `truncated`；JSON 坏记 `unparsed` |
| `inline-assign` | 无 `src`、JavaScript 类型的内联脚本里，**顶层**（不在任何括号内）的 `window.X = <字面量>`、`var\|let\|const X = <字面量>`；字面量是对象或数组，按 JSON 或宽松超集解析（无引号的标识符键、单引号字符串、尾随逗号、`undefined` → null），且语句在字面量后结束 | `assign[<X>]`（不带 `window.`），其下直接接 JSON 路径：`assign[__STATE__].rows[0].amount`；同名赋值两次地址相同 | 每文档 ≤ 64 个（第 65 个起记 `truncated`）、每个字面量 ≤ 1 MiB（超出记 `truncated`）；解析失败记 `unparsed` 并引用前 80 字符。函数调用、表达式、模板字符串、函数体内的赋值都不解 |
| `viewstate` | `type=hidden` 的 `__VIEWSTATE`、`__VIEWSTATEGENERATOR`、`__EVENTVALIDATION`、JSF `javax.faces.ViewState` | `viewstate[<name>]` 是表单里的原值（`deps` 用它对回 POST 的同值字段）；base64 解开后是 `{bytes:{length, sha256}, strings:[…]}`：`viewstate[__VIEWSTATE].strings[0]` | 每字段 ≤ 2 MiB（超出只搜原值，记 `truncated`）；不是 base64 记 `unparsed`，原值照搜。**不做** .NET LOS / Java 序列化对象图解码 |

- `strings`：≥ 4 个可打印 ASCII 字节（0x20–0x7e）的串，加 ≥ 4 个可打印 UTF-16LE 码元的串（两种字节对齐都扫；可打印 = ASCII、Latin-1、希腊 / 西里尔、常用标点、CJK 符号与假名、CJK 统一汉字、谚文、全角；非 ASCII 码元低字节不为 0；一串里超过一半的码元不能是「两个字节都是可打印 ASCII」，否则那是按错宽度读的 ASCII 文本），按起始字节排序、去重，每字段最多 10000 个（超出记 `truncated`）。所以 3 个字的 `条目甲` 单独存在时不成串，要带前缀（s41 用 `user:条目甲`）。
- 解开的节点「认领」它的文本（script 正文、字面量、input 的 value）：文档其余部分照常按字面量匹配，同一个值在表格单元格里还会单独报一次（链 `[]`、无路径）。节点里没命中、但认领的原文里有字面量命中时，退回整篇文档的字面量命中，不丢结果。
- script JSON 与字面量里的值要解转义才对得上原文时，链末尾加 `json-unescape`（与 s04 f 同一规则）；JSON 字符串里再套 JSON 照常加 `json-string`、`json`。
- 没解开的节点（`unparsed` / `truncated`）列在 `find` 输出的 `searched.embedded`（`ref`、地址、状态、说明）。

### s05 encrypted（P1，验收 3 反例；P3 trace 对象）

- 先 `GET /api/key` 拿 AES-GCM 密钥，再 `GET /api/secret`（密文，base64），页面 JS 解密后渲染目标文字。
- 证明：`find` 无命中时给出可执行的提示：「N 个响应疑似加密或二进制（高熵），候选 r-…；建议追踪模式」，并列出候选。
- expected：命中 0；`hints.suspectEncrypted` 包含 `/api/secret`；不包含 `/api/key`（它是明文 JSON）。

### s06 diff-params（P1，验收 4）

- 搜索页：`GET /api/search?q=<输入>&page=<n>&client=web&v=3&sid=<cookie sid>&t=<epoch ms>&nonce=<随机>&sig=<hmac(q,page,t,nonce)>`，另带头 `x-client-build: 2026.10`。
- 走法：同一 session 录两次（q、page 不同）；再在**只清靶场源 cookie** 的新 session 录第三次（不能动工作 Chrome 其它站的 cookie，见 `06` §4）。
- expected：

| 位置 | 参数 | 类别 |
|---|---|---|
| query | `client`, `v` | 常量 |
| header | `x-client-build` | 常量 |
| query | `sid` | 会话值（同 session 相同，跨 session 不同） |
| query | `t` | 时间戳（单调、与事件 `ts` 相差 < 5 s） |
| query | `q`, `page`, `nonce`, `sig` | 变化值 |

- P2 扩展：`deps` 应指出 `sid` 来自 `set-cookie`，`sig` 与 `q/page/t/nonce` 同变。
- 0.6-E（10-16 作者定）：`q`、`page` 是调用方自己选的（导航 URL 里来），`deps` 记为 `caller-input`（页面加载的文档请求上；搜索请求从它带过来，类为 `request`）；`analyze chain` 把它们列在 `inputs`，`todo` 里只剩 `sig`、`nonce` 这类。
- 0.6-G 加的列表接口（`analyze shape` / `schema-diff`，`04` §32）：`GET /api/list` 回 `{code, total, items:[{id, title, price:"12.50", status, created}]}`（4 条，`status` 三条 `active`、一条 `sold`）；变体 `GET /api/list?v=2` 把 `title` 改名 `name`、`price` 改成 JSON 数字、每条加 `currency`，其余不变。走法：两个会话各录一次「打开 `/s06`（页面自己的 `/api/search`）→ `tabcap fetch /api/list`」，第二次换成 `?v=2`，再离线比较。expected（`test/e2e/site.ts` 的 `LIST_DRIFT`）：`GET /api/list` 为 `drift`，added `$.items[].name:string`、`$.items[].currency:string`、`query:v:string(int)`（变体靠 query 选），removed `$.items[].title:string`，changed `$.items[].price` `string(float)` → `number(float)`；`GET /api/search` 为 `same`；退出码 1；输出里没有任何正文值。

### s07 token-chain（P1 录制；P2 deps）

- 登录表单（假账号 `demo/demo`）→ `POST /api/login` 返回 `set-cookie: sid=…` 和正文 `{csrf:"…"}` → 页面随后 `POST /api/data`，带头 `x-csrf` 和 cookie。`?expire=1` 让服务端在第 3 次请求后判 session 过期返回 401。
- 走法：AI 经 CLI `session start --site range-demo`，用 `fill --secret range-demo.password` 登录（凭据在本地库，模型不见明文），再取数据。同一会话再次对登录表单 `fill --secret` 必须被拦下并要求 `--confirm`（最小 guard）。
- 证明：ExtraInfo 的 cookie / set-cookie 都录到；`state` cookies 快照在 nav 边界更新；凭据不泄漏；P2：`deps` 画出 `csrf` 链；`handoff` 处理 401。
- expected：`r(login).response.headers["set-cookie"]` 非空；`r(data).request.headers.cookie` 含 `sid`；`state` 事件 ≥ 2 条且最后一条含 `sid`；`action.value` 为 `<secret:range-demo.password>`；填完密码后 `evaluate` 读密码框 `value` 和 `snapshot` 的输出里只有 `<secret:range-demo.password>`；守护进程日志与 CLI 输出 grep 不到密码明文（登录 POST 正文里的明文是事实，允许存在，导出脱敏后必须消失）；第二次登录尝试返回 `guard.login-limit` 错误且 journal 无新增；manifest 的 `session.site` 为 `range-demo`。
- 0.6-E 实时输出打码（token 变体 `/s07/login?token=1`，`test/e2e/v06e.e2e.test.ts`）：`net show <data>` 的 `x-csrf` 是 `<redacted:x-csrf>`（10-21 起敏感头判定合一，`docs/04` §8；之前等于靶场发的 csrf），`authorization` 是 `<redacted:authorization>`，`cookie` 是 `sid=<redacted:sid>`；`net show <login>` 的 URL 是 `…/api/login?token=<redacted:token>`，`set-cookie` 是 `sid=<redacted:sid>; Path=/; HttpOnly; SameSite=Lax`，postData 是 `user=demo-user&password=<secret:range-demo.password>`；`net list`、`net body`、`recon`（答案与 `dossier.json`）里登录页 URL 的 `token=<redacted:token>`；加 `--reveal` 回到 `Bearer <token>`、`sid=<sid>`、靶场发的 csrf、`token=1`（密码仍是 `<secret:…>`）；证据包里是原值。

### s08 popup-login（P1；`direct` 模式弹窗自动挂接已【实测】）

- 按钮 `window.open('/s08/popup')`（同源版）和 `window.open('http://localhost:4311/s08/popup')`（跨源版）；弹窗请求 `/api/popup-token`，`postMessage` 回主页，主页再 `fetch('/api/after-popup')`。
- 证明：弹窗自动挂进同一份包（新 `tab` 事件，`reason:"popup"`）；`close_session` 不关弹窗（借用语义）。【实测 10-15 spike 1：守护进程对每个挂上的会话发 `Runtime.runIfWaitingForDebugger` 后，弹窗 60–85 ms 内挂上并导航到 `/popup`；不发则 opener 卡在 `window.open` 里。`ext` 模式经 `chrome.debugger` 的支持阶段 2 再验】
- expected：`/api/popup-token` 在包里，`tab` ≠ 主页标签；`/api/after-popup` 在主页标签。

### s09 cross-origin-iframe（P1；`direct` 模式自动挂接已【实测】）

- A 页嵌 B 源 iframe，iframe 内 `fetch('http://localhost:4311/api/iframe-data')`，目标文字只出现在 iframe 里。
- 证明：OOPIF 自动挂接，请求带 `cdp.sessionId` 与 frame；`find` 命中。【实测 10-15 spike 1：`localhost:4411` 的 iframe 作为页面会话的子会话挂上，其 `/api/iframe` 请求落在子会话】
- expected：命中 `/api/iframe-data`；该 `request.cdp.sessionId` 非空。

### s10 service-worker（P1；`direct` 模式自动挂接已【实测】）

- 注册 SW：`/api/sw-cached` 由 SW 从 Cache 回；`/api/sw-proxied` 由 SW `fetch` 后改写再回。
- 证明：`fromServiceWorker:true` 正确；SW 自己发出的 `fetch` 录到（SW 目标挂接）。【实测 10-15 spike 1：SW 目标自动挂上，其 `/api/sw-origin` 请求录到；经 SW 代理的 fetch 正常返回】
- expected：两条页面请求 `fromServiceWorker:true`；另有一条 `type:"fetch"` 来自 SW 目标。

### s11 websocket（P1）

- 页面开 `ws://127.0.0.1:4310/ws/echo`，发 2 条文本、1 条二进制；服务端回显并额外推送一条含目标文字的 JSON。
- 证明：握手 `request` + 4 收 3 发的 `ws` 帧；`find` 命中 ws 帧并标 `kind:"ws"`。
- expected：`ws` 事件 7 条；`find` 命中 `{ws:"r-<握手>", frame:<seq>}`。

### s12 big-and-binary（P1）

- `/api/big-5mb`（5 MB JSON）、`/api/huge-40mb`（超上限）、`/img/logo.png`（请求两次）、`/api/blob.pb`（固定字节的 protobuf 样式二进制）。
- 证明：大正文完整、哈希等于日志；超限写 `too-large`；PNG `base64:true` 且字节等于源文件；两次请求同一 blob（去重）。
- expected：`big-5mb` 哈希相等；`huge-40mb` `bodyMissing.reason:"too-large"`；`logo.png` 两条 `request` 指向同一 `sha256`；`blob.pb` 字节相等。

### s13 redirect-304-204（P1）

- `/go` → 302 → 302 → `/final`；`/etag` 第二次带 `if-none-match` 得 304；`/empty` 返回 204；`HEAD /head`。
- 证明：`redirect.from` 链正确；`bodyMissing.reason` 分别为 `redirect` / `not-modified` / `no-content`，不是笼统的失败。
- expected：`/final` 的 `redirect.from` 指向第二跳，第二跳指向 `/go`；三种 reason 各至少一条。

### s14 human-recorder（P2；探路由 AI 做，人工操作录制只服务于人介入的时刻）

- 表单：文本框、密码框、下拉、复选、回车提交、按钮点击、`target=_blank` 链接。
- 走法：自动化版用 CDP `Input.*` 发真实输入（`isTrusted=true`）；人工版由人亲手走一遍（`06` 人工清单）。
- 证明：`action` 事件齐全；密码值为 `<masked>`；每步有 before/after 截图；`_blank` 新标签挂进包。
- expected：`action` 序列 `[fill, fill(masked), select, click(checkbox), key(Enter), click]`；无任何 `value` 等于密码明文（grep 整个包）。

### s15 verify-wall（P1 验收最小交接与最小 guard；完整 guard P2）

- `/api/limited` 第 6 次起返回 403 + 「请完成验证」HTML；页面出现验证框，人点「我是人」后 `/api/verified` 解锁。
- P1 证明：AI 收到 403 验证页后停下，CLI 返回 `{state:"waiting", reason:"verify-page", screenshot:"…", next:"…"}`，在人说「继续」前不再对该源发请求；人点完后 `tabcap handoff continue`，之后的请求齐全。
- P2 证明：预算、熔断、探测模式。
- expected：停下前对 `/api/limited` 的请求恰好 6 条；`waiting` 期间 journal 无新增；继续后 `/api/verified` 与后续请求在包里。

### s16 session-expiry（P2）

- s07 的 `?expire=1` 变体：复现客户端用过期 cookie 重放 → 401 → 工具识别为「会话过期」而不是「接口变了」。

## 3. 夹具（提交到仓库）

| 路径 | 来源 | 用途 |
|---|---|---|
| `fixtures/bundles/sNN/` | 用我们的录制器对靶场录一次，手工检查后提交 | `find` / `diff` / 导出的离线单元测试 |
| `fixtures/har/s04-devtools.har` | 人用 Chrome DevTools 对 s04 导出 | HAR 导入 + `find` 一致性 |
| `fixtures/har/s04-gzip-raw.har` | 脚本合成 | 导入时的解压路径 |
| `fixtures/har/roundtrip-*.har` | 由测试自动生成，不提交 | 往返性质 |

夹具数据全是靶场合成的，不含真实账号，不需要脱敏；但 `fixtures/` 仍跑一遍脱敏规则作为规则本身的测试。

## 4. 人工清单（人确认）

自动化覆盖不了的，写成清单，由人走一遍并在 NOTES 记【人确认】：

1. AI 用 secret 登录 s07 再走 s02，人只旁观；事后请求齐全、`actor` 全是 `ai`。再走 s15：AI 撞上验证框停下，在终端说明并给截图路径，人在浏览器里点「我是人」，告诉 AI 继续，之后的请求齐全（P1 最小交接，已采纳）。
2. （`ext` 模式，阶段 2）点横幅的「取消」：工具报 `detached`，**不**自动重挂；下一条命令再挂等于再问一次。
3. 人在别的应用里打字时跑 20 条 AI 操作：Chrome 不来前台，当前标签不变。
4. 一天 soak：`tabcap soak` 每 60 秒一条操作，跑 8 小时；记录 attach / detach 次数、错误、是否出现任何弹框（预期 0；`direct` 模式独立 profile 不弹「允许远程调试」【推断，待验：spike 1】）。
5. s08 登录弹窗在 `close_session` 后仍然开着。

## 5. 真实站点试用后补的场景（10-15，均 P1，先写定义，靶场落地时实现）

### s17 popup-focus
- 页面按钮 `window.open` 开独立窗口（带 features），服务端返回带目标文字的页面。
- 证明：弹窗自动挂接且 owned；弹窗打开前后 macOS 前台应用不变（`osascript` 读最前应用）；`--tab t2` 能对弹窗 snapshot / click；`session stop` 关掉弹窗。

### s18 vue-rerender-stale-ref
- 表格由脚本每 2 秒整体重渲染（节点替换而非复用）。
- 证明：旧 ref 的节点脱离 DOM 后 `click` 报 `stale-ref`，不报假成功；重新 snapshot 后新 ref 可点。

### s19 custom-checkbox
- Element UI 风格的复选框：真实 `<input type=checkbox>` 隐藏，可见的是带 `cursor:pointer` 和 click 监听的 `<span>`；还有一个 `<div role=none>` 做的按钮。
- 证明：snapshot 给可点的非语义元素 ref（`DOMDebugger.getEventListeners` / `cursor:pointer`）；`find 记住密码` 返回可点元素而不是外层 form；可点的排在不可点的前面。

### s20 port-scan-noise
- 页面加载后向 `127.0.0.1:9432`–`9489` 发 60 个必然失败的请求，另有 10 张 `data:` 图片。
- 证明：`net list` 默认隐藏 failed 与 `data:`，显示 `total` 与 `hidden` 计数，`--failed` 能调出；分页 `--limit/--offset` 不静默截断。

### s21 aes-json
- `/api/key` 明文返回密钥，`/api/secret` 返回 AES-GCM 密文 JSON，页面解密后渲染（与 s05 同构，用真实站点里见到的字段形状：`{code:0, data:"<base64 密文>"}`）。
- 证明：`find` 0 命中并把 `/api/secret` 列进 `suspectEncrypted`；`net show` 能看到请求头里的签名类字段。

### s22 frames（P1；0.4-I，帧路径 ref，作者定 10-16）
- 页面（`test/e2e/site.ts` 的 `startFrameSite`，两个源：A `127.0.0.1`、B `localhost`，不同站点所以 B 的 iframe 都是 OOPIF）：`/s22` 是 `frameset`，两个同源 `frame`：`menu`（三个链接「栏目一 / 栏目二 / 栏目三」，`target=main`）与 `main`；`main` 里先是 B 源 iframe（`/s22/form`：`input#q`「关键词」、`button#go`「查询」，点击后 `fetch('/s22/search?q=…')` 并把回答写进页面；表单下面再嵌一个与它同源（B）的 iframe `/s22/table`，`<table>` 两行 `S22-0001 甲方案` / `S22-0002 乙方案`），再是一个 layer.js 式的 iframe 弹层（`main` 里固定定位的 div，标题「消息提示」，里面是 B 源 iframe `/s22/modal`，关闭按钮 `aria-label=关闭`、文字 `×` 在 iframe 里，点击后 `postMessage` 让 `main` 移除弹层）。所有期望文字都是 `site.ts` 的字面量（`S22_*`）。
- ref 语法：根文档 `e<m>`；帧里的元素 `f<n>/e<m>`，嵌套 `f<n>/f<k>/e<m>`。`n` 是该帧在父文档的子帧里按文档顺序的序号（从 1 起；同源 iframe、OOPIF、`frameset` 的 `frame` 一起数），在快照那一刻定；帧路径到 CDP frameId / 会话的映射随快照一代保存，ref 随快照一起失效（docs/08 §5）。同源 / 跨源相对父帧。
- 走法：`net start` → `navigate /s22` → `snapshot`（只有帧头）→ `snapshot --frames` → `fill f2/f1/e<q> "abc"` → `click f2/f1/e<go>` → `snapshot --frame f2/f1/f1` → `where f2/f1/f1/e<格>` → 用遮挡头给的 ref 关掉 iframe 弹层。
- expected：帧头列出 `f1`（menu，same-origin，depth 1）、`f2`（main，same-origin，depth 1）、`f2/f1`（cross-origin，depth 2）、`f2/f1/f1`（same-origin，depth 3），另有弹层的 `f2/f2`（cross-origin，depth 2）；默认 `snapshot` 不出任何帧里的元素行；`--frames` 在 `f2/f1/…` 下列出表单元素、在 `f2/f1/f1/…` 下列出表格格子（文字取自 site.ts）；`fill` + `click` 产生一条从跨源帧发出的录制请求 `GET /s22/search?q=abc`（B 服务端日志有这条；`cdp.sessionId` 是子会话），这次动作的帧路径为 `f2/f1`（见 docs/04 §23）；`where` 对格子找到帧文档 `/s22/table` 的响应；弹层的关闭 ref 形如 `f2/f2/e<n>`，`click` 它之后弹层消失（下一次 `snapshot` 头为 `overlays  none`）。

- 0.6-D：`find <文字>` 也搜帧。`find S22-0002` 的第一个命中带 `frame:"f2/f1/f1"` 与 `f2/f1/f1/e<n>` 的 ref，`find 栏目二` 的命中 `frame:"f1"`、`clickable` 为 `f1/e<n>`，点它后 A 服务端日志有 `GET /s22/main?p=2`；输出 `frames` 为 5。

### s40 locale-numbers（P1，验收：`where` 对回同一 JSON 值）
- 列表页：同一份 `GET /api/rows` 返回 `[{id, amount, qty, date, code, dir}]`（`amount` 为浮点、`date` 为 `YYYY-MM-DD`、`code` 为 `100101`、`dir` 为 `1`/`-1`）。页面按 `?locale=` 用五种方式渲染同一数据：`en-US`（`1,234.56`）、`de-DE`（`1.234,56`）、`fr-FR`（窄空格千分位）、`en-IN`（`1,23,456.00`）、`accounting`（负数 `(1,234.56)` 与尾随负号 `1234.56-`）；`date` 渲染为 `2026-09` / `202609` / `09/2026`；`code` 渲染为带点 `1001.01`；`dir` 渲染为 `DR`/`CR`。另一列用全角数字与 `&nbsp;` 填充。
- 走法：`net start` → 依次导航五个 locale → `snapshot` 取每格 ref → 对每格 `where <ref>`；再 `where "1.234,56"`（文字入参）。
- expected：每个 `where` 的首个候选都是 `r(rows)` 的 `$[i].amount|qty|date|code|dir` 同一路径；`normalized` 字段给出归一化后的值与所用规则名（`thousands-sep` / `decimal-comma` / `accounting-negative` / `trailing-minus` / `fullwidth` / `nbsp` / `date-yyyymm` / `dotted-code` / `dr-cr`）；DD/MM 与 MM/DD 歧义的格子只有当同页另一个值能消歧时才给候选，否则返回 `ambiguous` 并列出两种解释；文字入参命中与 ref 入参一致。

### s41 embedded-state（P1，0.4-H：内嵌状态解码器）
- 页面 `/s41`（`test/e2e/site.ts` 的 `startEmbeddedSite`，所有值在源码里手写）：服务端渲染 HTML，同一份行数据 `[{"id":4201,"amount":1234.56,"code":"100101"},{"id":4202,"amount":56.78,"code":"200202"}]` 出现在四处：(a) `<script id="__NEXT_DATA__" type="application/json">` 的 `props.pageProps.rows`；(b) `<script type="application/ld+json">`，`@graph` 里一个 `Product`，`sku` 等于 code `100101`，`offers.price` 为 `19.99`；(c) 内联脚本 `window.__STATE__ = {user:{id:4201,name:'条目甲'},rows:[…同上…],};`（故意用无引号键、单引号、尾随逗号）；(d) 表单里的 `__VIEWSTATE`，base64 载荷是手写字节：一段假头、ASCII 串 `VIEWSTATE-TOKEN-7f3a9c`、UTF-16LE 串 `user:条目甲`（逐码元写出），另有 `__VIEWSTATEGENERATOR`（`CA0B0334`）与 `__EVENTVALIDATION`。表格列 amount / code / name，显示纯字符串 `1234.56` / `100101` / `条目甲`（不加千分位：`find` 不做数字归一化，加了就搜不到单元格）。按钮的脚本从解开的 `__VIEWSTATE` 里截出 token，`POST /api/s41/submit`（form-urlencoded：`__VIEWSTATE`、`token`）；token 原文不在页面文字里，站点日志记下收到的两个值。
- 走法：`net start` → 导航 `/s41` → `snapshot` → `where <amount 单元格的 ref>` → 点 submit → `net wait --url /api/s41/submit` → `net stop` → `analyze find "1234.56"`、`find "100101"`、`find "VIEWSTATE-TOKEN-7f3a9c"`、`find "条目甲"` → `analyze deps`。
- expected（文档响应记作 r(doc)，命中按此顺序）：
  - `find "1234.56"`：r(doc) 3 处——`script[0].$.props.pageProps.rows[0].amount`（链 `["script-json"]`，`node` 带 `id:"__NEXT_DATA__"`、`type:"application/json"`）、`assign[__STATE__].rows[0].amount`（`["inline-assign"]`）、HTML 单元格（链 `[]`、`path:null`）。
  - `find "100101"`：同上再加 `script[1].$["@graph"][0].sku`（排在 script[0] 之后、assign 之前，共 4 处）。
  - `find "VIEWSTATE-TOKEN-7f3a9c"`：r(doc) 的 `viewstate[__VIEWSTATE].strings[0]`（`["viewstate"]`），外加 POST 请求正文里的原文（`request-body`，链 `[]`）。
  - `find "条目甲"`：`assign[__STATE__].user.name`、`viewstate[__VIEWSTATE].strings[1]`（串是 `user:条目甲`）、HTML 单元格。
  - `where <amount 单元格>`：`normalized` 为 `[{1234.56, []}, {123456, [dotted-code]}]`；候选依次为 r(doc) 的 script 路径、assign 路径（都 `exact`、score 1）、单元格选择器 `form > table > tbody > tr:nth-of-type(1) > td:nth-of-type(1)`（0.4-C 排序：JSON 类在 HTML 文本节点前）。
  - `deps`：POST 的 body `__VIEWSTATE` 主来源 `{kind:"response", request:r(doc), path:"viewstate[__VIEWSTATE]", decode:["viewstate"], match:"exact"}`；body `token` 主来源同一请求的 `viewstate[__VIEWSTATE].strings[0]`（同样 `["viewstate"]`、`exact`）。

### s42 decode-plugins（P1，0.6-B：解码插件）
- 页面 `/s42`（`test/e2e/site.ts` 的 `startDecodeSite`，明文全部手写为 `S42_*`）：`/s42/api/*` 的响应正文是「UTF-8 JSON 逐字节 XOR 密钥 `S42_KEY` 再 base64」，`content-type: text/plain`，带 `x-enc: xor`。页面先 `GET /s42/api/token`（`{"token":"S42-TOKEN-5e1f9a3c7b2d4e60","ttl":600}`），再带 `x-auth: <token>` `GET /s42/api/items`（两行商品，`name` 为 `甲号商品` / `乙号商品`），在页面里解码后渲染表格；按钮 order 发 `POST /s42/api/order`，正文同样编码（明文 `{"token":…,"item":"S42-ITEM-0001","qty":2}`，带 `x-enc: xor`、`x-auth`），回答 `{"ok":true,"order":"S42-ORDER-0077"}`，页面显示 `ordered S42-ORDER-0077`。站点日志记下解出的 POST 明文。
- 插件：`test/e2e/plugins/xor-decode/`（Bun 脚本，密钥在它自己的 `config.json`；`match` 为 host `127.0.0.1`、path `/s42/api/*`、`text/plain`、两个方向；只解带 `x-enc: xor` 的一侧）。
- 走法：装插件到测试 `TABCAP_HOME` → `plugin enable` → `net start` → 导航 `/s42` → `where <甲号商品 格子>` → 点 order → `net stop` → `analyze find <token>` → `analyze deps` → `net body`（默认 / `--raw`）→ 停用插件再录一遍 → `bundle decode --plugin xor-decode`。
- expected：token / items / order 的响应与 order 的请求体各带 `decoded`（`by:"xor-decode"`、`version:"1"`、`mime:"application/json"`、`ok:true`，blob 内容等于手写明文），文档没有；`where` 候选 `{request:r(items), path:"$.items[0].name", chain:["plugin:xor-decode"], match:"exact", score:1}`；`find <token>` 命中 r(token) 的 `$.token` 与 r(order) 请求体的 `$.token`，链都是 `["plugin:xor-decode"]`；`deps` 里 r(order) 的 body `$.token` 与 header `x-auth` 主来源都是 `{kind:"response", request:r(token), path:"$.token", decode:["plugin:xor-decode"], match:"exact"}`（不再是更早请求的同名头），body `$.item` 来自 r(items) 的 `$.items[0].id`；`net body r(items)` 默认 `view:"decoded"` 给明文，`--raw` 给密文；停用后录的包没有视图、`find <token>` 0 命中，`bundle decode` 之后 2 个视图（token、items），id 与 seq 不变，`find` 命中 r(token)。

## 6. 输入保真（作者定 10-15；提案 `docs/10`，0.3-E 落地）

### s46 input-fidelity（P1；`--trusted` 的拟真点击与逐键输入）
- 页面：`fixtures/probe/input-probe.html`，由作者的本地探针 `/tmp/tabcap-probe/probe.html` 升格；e2e 站点（`test/e2e/site.ts` 的 `startProbeSite`）在 `/probe` 原样提供，页面把自己的事件报告 POST 到同源 `/report`（不再写死端口）。捕获阶段在 `window` 上记录 pointer / mouse / keyboard / beforeinput / textInput / input / composition / focus 的全部字段，键盘事件补 `keyCode` / `charCode` / `which` / `repeat` / `location` 与 `shiftKey` / `ctrlKey` / `altKey` / `metaKey`；一个 `#target`（260×90，含边框 262×92）和一个 `#field`。原探针的指纹与 CDP 探针两段不在场景范围内，删去。页面只记录，不改变点击或按键的行为。0.7.3 追加：`/link` 是带站内链接 `#next → /second` 与普通按钮 `#plain` 的小页面，`/second` 是链接落点。
- oracle：`fixtures/probe/oracle/playwright-<Playwright 版本>-cft-<Chrome 版本>-<模式>.json`，由 `scripts/probe-oracle.mjs` 在本机对该页生成（无头、Chrome for Testing 固定版本；Playwright 不是本仓库依赖，用 `--playwright` 指向本地已有安装；不进任何测试运行），人工检查后提交。模式：`click`（`page.click`）、`js_click`（`evaluate(el.click())`）、`type`（`page.type("#field", "aB3 中")`）、`fill`。【实测 10-15，Playwright 1.64.1、CfT 155.0.8059.79】`type` 打 `'B'` 时没有 Shift 按键，键盘事件 `shiftKey:false`、`keyCode:66`（提案里的【待验】由此定）。真人手点、手打的节奏 oracle（A7.9，L3）待作者补。
- oracle：`fixtures/probe/oracle/playwright-<Playwright 版本>-cft-<Chrome 版本>-<模式>.json`，由 `scripts/probe-oracle.mjs` 在本机对该页生成（无头、Chrome for Testing 固定版本；Playwright 不是本仓库依赖，用 `--playwright` 指向本地已有安装；不进任何测试运行），人工检查后提交。模式：`click`（`page.click`）、`js_click`（`evaluate(el.click())`）、`type`（`page.type("#field", "aB3 中")`）、`fill`。【实测 10-15，Playwright 1.64.1、CfT 155.0.8059.79】`type` 打 `'B'` 时没有 Shift 按键，键盘事件 `shiftKey:false`、`keyCode:66`（提案里的【待验】由此定）。真人手点、手打的节奏 oracle（A7.9，L3）待作者补。
- 证明（按作者 10-15 的决定修订）：默认 `click` 仍是 DOM 点击，只有 1 个不可信 `click`，输出标 `eventShape:"incomplete"` 与「incomplete event sequence」；`click --trusted` 在 pointerdown 前有移动路径，终点与目标中心差 ≤ 1 px，全部可信，落在目标上那一段（折叠路径上的重复 move 对之后）与 Playwright 导出同构；`type --trusted` 的逐键序列与 Playwright `type()` 导出逐字段相同；`type`（默认）/ `--insert` 与 Playwright `fill()` 导出相同并标残缺；隐藏标签上 `--trusted` 不挂起：确认已绘制就走完整路径，确认不了就降到 DOM 点击并标 `degraded:"not-painted"`，绝不发 `mouseMoved`。
- expected（全部从 oracle 导出派生，不手写；D7：不要求与 Playwright 严格同形，节奏字段只列不比）：
  - click 结构：`clickSegment`（最后一个落在 `#target` 上的 `pointerover` 到 `click`）折叠后等于 Playwright `click` 导出的类型序列 `pointerover > mouseover > pointermove > mousemove > pointerdown > mousedown > pointerup > mouseup > click`；`pointerdown` / `pointerup` / `click` 的 `button` / `buttons` / `pressure` / `pointerType` / `isPrimary` / `width` / `height` / `detail` 等于导出值（pointerdown `pressure` 0.5、`buttons` 1）；到 click 为止全部 `isTrusted`。
  - 路径：pointerdown 前 pointermove ≥ 1 条，最后一条与 pointerdown 的 `clientX/Y` 差 ≤ 1 px，与页面量得的 `#target` 中心差 ≤ 1 px；点数、时长、按压间隔在 `docs/07` §1.1 的范围内（范围本身待 A7.9 真人 oracle 复核）。
  - `type --trusted "aB3 中"`：从第一个 `keydown` 起，除 `seq` / `timeStamp` / `dt` / `screenX` / `screenY` 外逐字段等于 Playwright `type` 导出；`'中'` 只有 beforeinput / textInput / input。
  - `type --insert` 与默认 `type`：同上逐字段等于 Playwright `fill` 导出；输出 `eventShape:"insert"`、警告含「incomplete event sequence」。
  - 默认 `click`：只有 1 个 `click`，`isTrusted:false`、`detail:0`、坐标 0,0（同 `js_click` 导出）；输出 `level:1`、`eventShape:"incomplete"`。
  - `click --trusted /link 的 #next`（0.7.3）：成功（不再报 `cdp` / `not-delivered`），`eventShape:"full"`、`delivered` 二选一（导航在探针回读前提交 → `{pointerdown:"unknown",mousedown:"unknown",reason:"navigated"}`；回读先到 → `{pointerdown:true,mousedown:true}`；【实测 CI ubuntu 8b388c5】两种都出现过）、`effect:"navigation"`，`url` 为 `/second`；`--no-wait` 同样成功、`delivered.reason:"navigated"`、不报 `effect`，`url` 仍是 `/second`；`--trusted --dbl-click` 点 `#plain` 不受影响：`delivered` 里的两个值都是 `true`、`url` 仍是 `/link`。

## 7. 0.6-D 真实项目试用后补的场景（10-16，均 P1；s23–s29 已被 docs/09 的规划占用，从 s47 编起）

### s47 hidden-controls（P1；0.6-D，DOM 支撑的 ref）
- 页面 `/s47`（`test/e2e/site.ts` 的 `startDaemonFixSite`）：`aria-hidden=true` 的容器里有 `input#s47-user.el-input__inner`、`input#s47-pass.el-input__inner`（password）、无名字的 `button#s47-go.el-button`、`input#s47-file.el-upload__input`（file）、`div#s47-hover.s47-hover`（120×30）；容器外的 `p#s47-out` 由页面写下按钮收到的值，`window.__s23` 记下 hover（`isTrusted`）与上传的文件名。
- 走法：`snapshot --css '#s47-user, #s47-pass, #s47-go, #s47-file, #s47-hover'` → `fill` 两个输入框、`type -- -t`（以 `-` 开头的文字放在 `--` 之后：作者 2026-10-22 定的单横线规则，`04` §2.1）、`click` 按钮 → `html --attrs` → `screenshot --ref` → `hover` → `upload` → `reload` 后旧 ref。
- expected：五个都是 `(no accessible node) <…> [e<n>]`，`search.noAccessible` 与 `domRefs` 都是 5，完整快照里没有这些 ref；`#s47-out` 为 `user=s47-user-7f-t;pass=15`（`S47_*` 字面量）；截图宽高 = 120×30 × 页面自己的 `devicePixelRatio`；`__s23.hover` 为 true，`__s23.file` 为上传文件名；`reload` 后旧 ref 是 `stale-ref`。

### s48 click-effects（P1；0.6-D，点击效果）
- 页面 `/s48`：子菜单标题 `#s48-sub` 与表格格子 `#s48-cell` 的 click 处理只认 `isTrusted`；`#s48-count` 改计数（DOM 变动）；`#s48-link` 到 `/s48/next`（导航）；`#s48-ping` 只发 `fetch('/s48/ping')`（请求，不改 DOM）。
- expected（不录制）：DOM `click` 子菜单与格子都是 `effect:"none"`、`note` 提 `--trusted`、退出码 0，子菜单仍 `display:none`、格子文字不变；计数 `dom`、ping `request`（服务端日志多一条 `GET /s48/ping`）、链接 `navigation`；`click --trusted` 子菜单后它展开（`display:block`），输出没有 `effect`；`--no-wait` 不报 `effect`。

### s49 post-redirect（P1；0.6-D，重定向链上的请求体）
- 页面 `/s49`：表单 `POST /s49/submit`（`user` / `note` 两个字段，`note` 含中文与 `&` `=`）→ 302 → `GET /s49/done`；按钮 `fetch POST /s49/api`（JSON）→ 302 → `GET /s49/api/done`（JSON `{done:"s49-api-done"}`）。服务端 `posts` 记下收到的原样请求体（oracle）。
- expected：包里两条 POST 的 `response.status` 是 302、`request.postData` 等于 `{inline: <服务端收到的正文>}`；跳到的 GET 的 `redirect.from` 指向那条 POST。

### s50 image-captcha（P1；0.6-D，图片验证码提示）
- 页面 `/s50`：登录表单（用户名、密码、`input#s50-code name=verifyCode`、`img#s50-img.captcha-img alt=验证码`，100×40、登录按钮）；`/s50/plain` 是去掉验证码的同一表单。
- expected：`snapshot` 与 `outline` 头有 `challenge  image-captcha img [e<i>] → input [e<j>]; read the image (screenshot --ref e<i>) or hand over …`，`e<i>` 是 `#s50-img`、`e<j>` 是 `#s50-code`（`html --attrs` 对得上），`screenshot --ref e<i>` 可用；对该表单的 `fill`（用户名、验证码）与 `click`（登录）输出带 `challenge: {kind:"image-captcha", image:e<i>, input:e<j>}`；`handoff status` 不是 `waiting`；`/s50/plain` 头里没有 `challenge` 行、`fill` 不带 `challenge`；录制里 `/s50` 只有一条 `guard` `{event:"challenge"}`，`detail` 为 `{kind:"image-captcha", advisory:true, image, input, url}`。

### s51 account-contexts（P1；0.6-D，一账号一浏览器上下文；用 0.4-D 的 `startPoolSite`）
- 站点 `example`（入口 `/pool/me`）有 alice、bob 两个账号，都不绑代理。`/pool/set?v=` 种 cookie `pool_sid`，`/pool/me` 回显收到的 Cookie 头；服务端 `hits` 记每个请求的 Cookie 头（oracle）。
- expected：`session start d6a --account alice` 回 `browserContext:"own"`、`cookiesRestored:0`，没有 `fetchAuth`；alice 种的 cookie 只出现在 alice 的请求里，bob 的会话（`own`）与不带账号的会话（无 `browserContext`）请求 `/pool/me` 时 Cookie 头为空；`session stop d6a` 回 `browserContext:"disposed"` 并存下 cookie，新会话 `--account alice` 的 `cookiesRestored ≥ 1`，请求带回 `pool_sid=alice-d6-0001`；`--account auto` 也是 `own`。

### s52 frame-dates（P1；0.6-D，`where` 读帧里的页面文字）
- 页面 `/s52`：根文档 `p#s52-date` 写 `03/04/2026`（日月顺序不定），iframe `/s52/frame` 写 `截止 25/04/2026`（日 > 12，只能是 DD/MM）。
- expected：录制中 `where <#s52-date 的 ref>` 没有 `ambiguous`，`normalized` 含 `2026-04-03`、不含 `2026-03-04`。

## 8. 0.6-J 点击落点（10-16，P1）

### s56 click-landing（P1；0.6-J，点击落到真正监听的元素上）
- 页面 `/s56`（`test/e2e/site.ts` 的 `startClickTargetSite`），三个控件照作者真实项目里的三种库写法：`#s56-lay`（layui：`role=button`、300 px 宽，自己没有监听器；处理程序按属性挂在内层 `span#s56-lay-span[lay-event]` 上，60 px，靠左）；`#s56-menu`（antd / Element UI：`role=menuitem`，处理程序委托在往上第四层的 `#s56-app`，只在事件目标落在 `cursor:pointer` 的子元素 `span#s56-menu-title.s56-title`（80 px，靠左）里时反应）；`#s56-trust`（`role=button`，处理程序在自己身上、只认 `isTrusted`）。每次处理程序真正跑了，页面往 `window.__s56` 记一条 `<控件>:<isTrusted>`。
- expected：`snapshot --interactive` 里 `#s56-lay`、`#s56-menu` 两行带 `landing="child"`，`#s56-trust` 不带；默认快照里没有 `landing=`。DOM `click` `#s56-lay` → `effect:"dom"`、`target` 为 `{ref, landedOn:{tag:"span", text:"编辑", selector:"#s56-lay-span"}, reason:"descendant-listener"}`，`__s56` 为 `["lay:false"]`；`#s56-menu` 同理（`text:"菜单项"`、`selector:"#s56-menu-title"`），`__s56` 加一条 `menu:false`。DOM `click` `#s56-trust` → 退出码 0、`effect:"none"`、`note` 提 `--trusted`，没有 `target` / `candidates`，`__s56` 为空；`click --trusted` 之后为 `["trust:true"]`。`click --trusted` `#s56-lay` → 输出带同样的 `target`，`__s56` 为 `["lay:true"]`，`at` 落在页面自己量的 `#s56-lay-span` 的 `getBoundingClientRect` 里（按钮中心在 150 px 处，span 在 0–60 px）。

## 9. 0.6-E 分析与输出脱敏（10-16 作者定；s53 编号由主循环定）

### s53 token-bearer（P1；0.6-E，`analyze deps` 认出带 `Bearer ` 前缀的头）
- 页面 `/s53/`（`test/e2e/site.ts` 的 `startTokenSite`）：加载时 `POST /api/s53/token`（表单 `client=web`），服务端回 `{access_token, token_type:"Bearer", expires_in:3600}`（`access_token` 是新的无横线 UUID，记进 `tokens`）；页面再 `GET /api/s53/me`，头 `Authorization: Bearer <access_token>`，服务端只对自己发过的 token 回 200 `{name:"demo-user"}`，每次收到的 Authorization 记进 `meAuth`（oracle）。
- expected：录一次后 `tokens` 一个、`meAuth` 等于 `["Bearer " + 它]`；`analyze deps` 里 `/api/s53/me` 的 `header authorization` 类为 `response`，`primary` 是 `{kind:"response", request:<token 请求>, path:"$.access_token", decode:[], match:"exact", prefix:"Bearer "}`；`analyze chain` 两步（token → me）；`replay export-python` 生成的 `client.py` 发 `"Bearer " + authorization`，用它对靶场本身先调 token 再调 me 回 200，靶场第二次收到的 Authorization 是 `"Bearer " + 第二个 token`。

## 10. 0.6-I 按资源类型取正文与站点停手规则（10-16，均 P1）

### s54 big-script（P1；0.6-I，`--bodies api` 与 `all` 的包大小差）
- 页面 `/s54`（`test/e2e/site.ts` 的 `startBodiesSite`）：一个 1.5 MiB 的脚本 `/s54/big.js`、样式表 `/s54/site.css`、1×1 图片 `/s54/logo.png`，页面脚本 `fetch("/s54/api")` 后把 `rows` 写进 `#s54-out`（`s54-a,s54-b`）；`served` 记每个正文发出的字节数（oracle）。
- 走法：同一会话先 `net start --bodies all` 录一遍、`net stop`，再 `net start --bodies api` 录一遍。
- expected：两个 manifest 的 `record.bodies` 分别是 `all` / `api`；`counts.blobBytes` 之差等于 `served` 里脚本 + 样式表 + 图片的字节数之和；`api` 包里这三条 `request` 的 `response.status` 为 200、`body` 为 `{skipped:"resource-type"}`、`bodyMissing` 为 null，文档与 `/s54/api` 有 blob；`net body <脚本 id>` 回 `not-found`（`bodies:"api"`、`next` 提 `--bodies api+script`）；`net list` 里带 `bodySkipped` 的恰是 image / script / stylesheet。

### s55 site-stop（P1；0.6-I，站点规则在第三个连续非 200 上命中）
- 页面 `/s55`：按钮「加载」每点一次 `fetch("/s55/api")` 并读正文，把 `n<序号>=<状态>` 写进 `#s55-out`；`/s55/api` 按到达顺序回 200、500、500、500，之后 200；`api` 记每次回了什么（oracle）。配置 `sites.example.guard.consecutiveNon200: 3`，站点 `example` 入口 `/s55`。
- 走法：录制中点两次（200、500），`tabcap fetch /s55/api`（500），再点一次（500，连续第三个非 2xx）→ `handoff status` → 再点、再 `fetch` → `handoff continue` → `fetch`。
- expected：`handoff status` 为 `waiting`、`reason:"stop-rule"`、`rule:"consecutiveNon200:3"`、`request` 是第四条 `/s55/api`、截图文件存在；之后的 `click` 与 `fetch` 都是 `guard.stopped`，靶场没有收到第五条；`handoff continue` 回 `fetchResumed:["example"]`，下一条 `fetch` 拿到 200；包里 `guard` 事件依次是 `breaker` 与 `resume`（都是 `stop-rule`、同一 `request`），`handoff` 依次是 `waiting` 与 `resumed`。

## 11. 0.6-L 页面内解码·观察模式（10-16，P1）

### s59 in-page-decode（P1；0.6-L / 0.6-L2 / 0.6-Q / 0.6-W，`trace start --decode` 观察 `JSON.parse`）
- 页面 `/s59`（`test/e2e/site.ts` 的 `startInPageDecodeSite`）：`/api/enc` 应 `{"code":0,"data":"<base64>"}`——12 行 JSON（`S59_PLAIN`）默认按 `S59_XOR_KEY` 逐字节 XOR，`?mode=webcrypto` 时 AES-128-GCM（`data` = base64(iv‖密文‖tag)）；`?mode=worker` 把 XOR 放进 dedicated worker、主线程 `JSON.parse(e.data)`；`?mode=axios` 在 `transformResponse` 里先 parse 信封再 parse 明文；`?mode=inline` 是 `JSON.parse(decrypt(env.data))` 临时值；`?mode=bare` 的 `/api/enc?mode=bare` 整段 body 是一条 base64（无信封）；`?mode=big` 明文约 1.2 MiB（`S59_BIG_MARKER`，不渲染 pad）；`?mode=deferred` 解密后把明文放进脚本级数组，由一个只有自己一帧的定时器回调 `s59ParseLater` 再 `JSON.parse`——解析帧里够不到任何密文或原文（weak 的 oracle，0.6-L2 第二轮）。页面 fetch、自己解密、`JSON.parse` 明文、渲染表格（big 不渲染），再 fetch `/api/plain`（明文 JSON，同样过 `JSON.parse`）当对照组。`?mode=webcrypto&two=1` 并发 `slot=1` / `slot=2` 两个加密响应（密钥同、IV 不同：`slot=2` 是 `S59_PLAIN2`），各自解密各自 `JSON.parse`，渲染 24 行。任何 raw `/api/enc` 正文中都没有明文值。
- expected：xor、webcrypto、two=1、axios、inline、worker、bare、deferred 都落 `by:"page"` 的 sidecar 行——`version "observe/0"`、request 归到各自的 r-N、blob 打开是 `S59_PLAIN`（slot=2 `S59_PLAIN2`）。`evidence.link` 与 `match` 读页面源码定：xor / axios / inline / worker 的解析帧够得着信封的 `data` 叶子（xor 的 `s59Xor(data)`；axios 的 `s59Axios` 里有 `env` 和原文 `text`；inline 的 `s59Enc` 块里有 `env`，往下一层是 `data`；worker 的 `onmessage` 箭头函数闭包里有 `s59Worker` 的 `data`）→ `link:"strong"`、`match` = sha256(`data`)；webcrypto / two 同理是各自的 `data`；bare 是 sha256(裸 token)；deferred 够不着 → `link:"weak"`、`match:null`、settle 500 ms 后写入，`trace stop` 的 `rows.weak` = 1，`find S59-0001` 的 hit 带 `"link":"weak"`。`/api/plain` 与信封那次 parse 不落行。webcrypto 的 `evidenceHits` ≥ 2。`find <S59-0001>` 一条 hit，`decode` 链是 `["page"]`。big：blob 打开是 `s59BigPlain()`（> 1 MiB），`find S59-BIG-0001` 命中 `page`。不开 `--decode` 零 sidecar。`--decode` 时 `trace start` 的 `requested` 为 0、`active` 为空，`trace status` 的 `instrumentation` 为空、各 target `breakpoints` 为 0；`--decode --apis <file>` 报 `usage`。先打开页面、再 `trace start --decode`、再 `net start`，由页面自己的定时器重跑 `s59Main("xor")`：照样落一行 strong。Worker 回对象（结构化克隆、主线程不再 parse）没有对应 e2e，仍【待验】。
- 0.6-Q 变体（`site.ts` 字面量；作者 10-17 brief F，起因是隔壁项目真实站点 A 的召回 11%，见 docs/04 §33 0.6-Q）：`?mode=mime` 的 `/api/enc?mode=mime` 应 `S59_ENC_MIME`——`data` 是 `S59_PLAIN` 的 XOR base64 按 MIME 方式每 76 字符插一个 `\r\n`，页面 `env.data.replace(/\s+/g, "")` 去空白后再 XOR 解密、`JSON.parse`；`?mode=noise` 先把 `S59_NOISE_LOCAL`（≥1 KB 的用户信息 JSON）写进本源 localStorage，并发取 `mode=noise&slot=1` / `slot=2`（`S59_ENC_NOISE1/2`，明文 `S59_NOISE_PLAIN1/2` 各约 70 字节），两个响应都到手后等 400 ms，在一个够不到任何密文的函数 `s59NoiseUser` 里 `JSON.parse(localStorage.getItem(…))`，再逐个解密；`?mode=race` 并发取 `mode=race&slot=1/2/3`（`S59_ENC_RACE1/2` 是 40 行的 `S59_RACE_PLAIN1/2`，slot 3 是 `S59_ENC_XOR`），每个信封在 fetch 链里文本一到就 `JSON.parse`（可能早于 tabcap 索引该响应），全部到齐后再逐个解密。
- expected（0.6-Q）：mime 一条 strong 行，request 是那条 `/api/enc?mode=mime`，blob 是 `S59_PLAIN`，`evidence.match` = sha256(去空白后的 `data`，即 `S59_ENC_XOR` 的 `data`)、`evidence.matchForm` = `"stripped"`；同一请求的 `net body` 默认与 `--decoded` 在录制中和 `net stop` 后都答 `view:"decoded"`、`decoded.by:"page"`、`decoded.link:"strong"`、预览是 `S59_PLAIN`，`--raw` 是 `S59_ENC_MIME`；`/api/plain` 的 `net body --decoded` 报 `not-found`，`next` 不提 `--decode`（不加 `--decode` 录的 `/api/enc` 则提）。noise 恰两行、各自 strong 归到 slot 1 / slot 2、blob 是 `S59_NOISE_PLAIN1/2`；没有一行是 `S59_NOISE_LOCAL`；`rows` = attributed 2、weak 0、unattributed 0；`drops.noFit` ≥ 1（`S59_NOISE_LOCAL` 的 UTF-8 字节数大于两个嫌疑的上限 floor(len(data) × 3 / 4)）——0.6-W 起改为 `drops.orphan` ≥ 1、`drops.noFit` = 0：那次 parse 先等 grace，期间两个嫌疑都被各自的 strong 行认领，`trace stop` 强制判定时已没有在场嫌疑（作者 10-17 定的计数规则，见 docs/04 §33 0.6-W）。race 恰三条 strong 行、各自归到 slot 1/2/3、blob 是 `S59_RACE_PLAIN1/2` 与 `S59_PLAIN`；没有任何一行（含 `request:null`）的 blob 等于三个信封之一；`rows` = attributed 3、weak 0、unattributed 0。
- 0.6-W 变体（`site.ts` 字面量；作者 10-17 定 A，起因是隔壁项目的 XHR 复刻页 0/40 strong，见 docs/04 §33 0.6-W）：`?mode=xhr` 用 `XMLHttpRequest` 取 `/api/enc?mode=xhr`（正文 `S59_ENC_XOR`），在 `onload` 里先 `JSON.parse(x.responseText)` 信封、再 `s59Xor(env.data)`（`JSON.parse` 明文，帧里有 `data`）——`onload` 早于 tabcap 索引这条响应；`&linger=N`（N ≤ 3）先逐个 `fetch` `/api/enc?mode=linger&slot=1..N`（`S59_ENC_LINGER[0..2]`，明文 `S59_LINGER_PLAINS` 各 20 行，都比 `S59_PLAIN` 长，所以每个 linger 嫌疑都装得下 xhr 的明文、留在候选里）并读完 `text()`、从不 parse，等 300 ms（三个都已武装）再发那条 XHR。之后照常取 `/api/plain` 对照。
- expected（0.6-W，`--decode`）：xhr 与 xhr&linger=3 都恰好一条行：request 是 `/api/enc?mode=xhr` 那条、blob 是 `S59_PLAIN`、`evidence.link:"strong"`、`match` = sha256(`S59_ENC_XOR` 的 `data`)；linger 三条没有行；没有 `request:null` 行；`trace stop` 的 `rows` = attributed 1、weak 0、unattributed 0。xhr&linger=3 在同一用例里连跑三轮（三个会话）。这是 grace 竞态的回归测试：修前【实测 10-17】唯一一行是 `request:null`、`candidates` = 三个 linger 请求。

## 12. 0.6-P fetch 的 credentials 与 session export 的 origin（10-17，P1）

### s60 fetch-credentials（P1；0.6-P，`tabcap fetch --credentials`、`session export --origin`）
- 靶场（`test/e2e/site.ts` 的 `startCredSite`）：127.0.0.1 上两个端口，A 是页面源、B 是 API 源（不同源、同站，B 的 cookie 会随 A 页面的带凭据请求发出）。B 的端点：`/s60/api/wild` 回 `Access-Control-Allow-Origin: *`、不带 `Access-Control-Allow-Credentials`，正文 `S60_WILD`（`{"code":0,"endpoint":"wild","from":"s60-b"}`）；`/s60/api/double` 回 `ACAO: <A>` 加两次 `Access-Control-Allow-Credentials: true`（线上是 `true, true`），正文 `S60_DOUBLE`；`/s60/api/private` 回 `ACAO: <A>` + `ACAC: true`，带 cookie `s60b=S60_COOKIE`（`s60b-session-91f2`）时 200 `S60_PRIVATE`（`{"code":0,"endpoint":"private","user":"s60-user"}`），否则 401 `S60_NEED_COOKIE`（`{"code":401,"error":"no s60b cookie"}`）；`/s60/api/login` 设 `s60b` cookie（`HttpOnly; SameSite=Lax`，`ACAO: <A>` + `ACAC: true`）；`/s60/api/me` 回 `ACAO: *`（预检允许 `authorization`），正文 `S60_ME`（`{"code":0,"me":"s60-me-ok"}`）。页面 `A/s60` 先 `fetch(B/s60/api/login, {method:"POST", credentials:"include"})`，再 `fetch(B/s60/api/me, {headers:{Authorization:"Bearer " + S60_TOKEN}, credentials:"omit"})`（`S60_TOKEN` = `s60-bearer-4c1d9e7a`），把 `me` 写进 `#s60-out`。访问日志记每个请求的头（oracle：哪条带了 cookie）。
- 走法：`config.json` `fetch.minIntervalMs: 0`；`session start` → `net start` → 导航 `A/s60` → 等 `s60-me-ok`。然后依次：`fetch B/s60/api/wild`（默认 include）、`--credentials omit`；`fetch B/s60/api/double`；`fetch B/s60/api/private`、`--credentials omit`；`fetch --batch <3 行> --credentials omit`（wild 无字段、private 写 `include`、private 无字段）；`POST /fetch` 带 `credentials:"omit"` / `"include"` / `"none"`；标签仍在 A 上时 `session export --for requests --origin <B>`、`--origin <B 的 host:port>`、不给 `--origin`；最后 `net stop` 读包。
- expected：wild include → `fetch.blocked`，`credentials:"include"`，`reason` 含 "must not be the wildcard '*' when the request's credentials mode is 'include'"，`next` 含 `--credentials omit`、"no cookies are sent"、"Origin / Referer"；该请求照样到了 B 且带 `s60b`（CORS 拦的是读，不是发）。wild omit → 200、正文 `S60_WILD`，B 收到的这条没有 cookie。double include → `fetch.blocked`，`reason` 含 "'Access-Control-Allow-Credentials' header in the response is 'true, true' which must be 'true'"，`next` 含 `--credentials omit`。private include → 200 `S60_PRIVATE`（带 cookie），omit → 401 `S60_NEED_COOKIE`（不带）。batch 三行依次 200 `S60_WILD`、200 `S60_PRIVATE`、401 `S60_NEED_COOKIE`，两条 private 的 cookie 依次有、无。`POST /fetch`：omit 200 `S60_WILD`；include `fetch.blocked`，`next` 含 `"credentials": "omit"`；`"none"` → `usage`。包里：每个带 `fetchId` 的 `request` 事件 `fetchCredentials` 等于那次所用模式（页面自己的请求没有该字段）；`cmd` 开始事件的 `input.credentials` 按命令顺序为 include、omit、include、include、omit、omit、include、none，batch 那条 `input.batch` = `{requests:3, credentials:{omit:2, include:1}}`。`session export --origin <B>`：`origin` = B，`headers` = `["authorization"]`，`source.headers` = `{request:<页面发往 B/s60/api/me 的那条 GET 的 r-N>, origin:B, auto:false}`，`source.storage` = A；文件 `headers` = `{authorization:"Bearer s60-bearer-4c1d9e7a"}`，`cookies` 里有 `["s60b", S60_COOKIE]`；输出里不出现 token 与 cookie 值。裸 host 同结果。不给 `--origin`：`origin` = A，`source.headers` = `{origin:B, auto:true}`，`headers` = `["authorization"]`，`note` 含 `source.headers.auto`，文件 `headersFrom` 同。

## 13. 0.7.1-A 人接管识别（10-17，P1）

### s62 human-takeover（P1；0.7.1-A，隔离世界的被动输入监听器，`04` §37）
- 页面 `/s62`（`test/e2e/site.ts` 的 `startTakeoverSite`）：按钮 `#s62-btn`（文字 `S62_BTN`，点击把 `"btn:" + isTrusted` 追加进 `window.__s62`）、文本框 `#s62-in`（`keydown` 把 `"key:" + isTrusted` 追加进 `window.__s62`）、按钮 `#s62-ping`（文字 `S62_PING`，点击 `fetch("/s62/ping")` 并读正文，服务器记一次）、一个 300 行的长列表（页面能滚）。页面脚本加载后每 200 ms 在按钮上合成一轮不可信事件：`dispatchEvent` 的 `pointerdown`、`keydown`、`wheel`、`touchstart`（`new Event`）和 `el.click()`，轮数记在 `window.__s62synth`（后台标签里定时器约 1 Hz，所以实际轮数少于 5/s）。
- 走法与 expected（`test/e2e/v071a.e2e.test.ts`；守护进程以 `TABCAP_E2E_HUMAN=1` 启动）：
  1. **tabcap 自己的输入不触发**：`session start a` → `net start` → `navigate /s62` → 等 1.5 s（页面合成事件已跑过几轮）→ `click <S62_BTN> --trusted` → `click <文本框> --trusted` → `type --trusted ab` → `press-key Enter` → `hover <S62_BTN>` → 等 1 s。expected：`handoff status` 为 `running`、`handoff:null`；`window.__s62` 含 `"btn:true"` 与 `"key:true"`（tabcap 的输入确实以可信事件到了页面）；`window.__s62synth` ≥ 1；`status` 里会话 `a` 为 `running`。
  2. **命令窗口之外的一次可信输入触发**：经守护进程 socket `POST /command {action:"e2e.human-input", session:"a"}`（视口 (4, 4) 的按下 / 抬起）。expected：3 s 内 `handoff status` = `waiting`，`handoff.reason:"human-takeover"`、`handoff.input.event:"pointerdown"`、`screenshot:null`；`click <S62_BTN>` 回 `{ok:false, code:"waiting", reason:"human-takeover"}`；`snapshot` 照常并带 `handoff.reason:"human-takeover"`；`status --text` 含 `WAITING human-takeover`，`status` 的顶层 `next` 含 `tabcap handoff continue --session a`。隔 400 ms（页面侧同种事件 250 ms 内只报一次）再注入一次按在 `S62_PING` 上的按下 / 抬起（等人期间：只记录、不再触发），服务器收到一次 `/s62/ping`，等 `net list`（只读，等人期间照常）里出现它。`handoff continue` → `state:"resumed"`；`click <S62_PING> --trusted` 成功，服务器收到第二次 `/s62/ping`；`net stop`。包里：恰一条 `handoff {state:"waiting", reason:"human-takeover", input:{event:"pointerdown"}, request:null, screenshot:null}`（`actor:"system"`），之后一条 `handoff {state:"resumed", by:"human"}`；`action {op:"input", event:"pointerdown"}` 恰两条，都是 `actor:"human"`、`cmd:null`、`trusted:true`、`value:null`；第一次 `/s62/ping` 的 `request` 事件 `actor:"human"`，第二次 `actor:"ai"`；其他 `actor:"human"` 的事件只能出现在 waiting 与 resumed 两条 `handoff` 之间；`manifest.mode.humanRecorder:true`。
  3. **关掉开关不触发**：另一个 `TABCAP_HOME`，`config.json` `{"handoff":{"detectTakeover":false}}`，同样启动、`net start`、`navigate /s62`、注入一次。expected：等 1.5 s 后 `handoff status` 仍是 `running`；包的 `manifest.mode.humanRecorder:false`，没有 `handoff` 与 `action` 事件。
- 不在靶场里的【待验】：真人的 OS 输入（鼠标、键盘、触控板、拖滚动条、自动填充、输入法），见 `04` §37 末条。

## 14. 0.7.3-A 外部评测五条（10-18，P1 / P2 / P3）

### s63 overlay-wrapper（P1；无 role 的全屏 mask 包着对话框）
- 页面 `/ov/wrapped`（`test/e2e/site.ts` 的 `startOverlaySite`）：`#buy`（Buy now）在遮罩下面；`#mask` 是 `position:fixed;inset:0`、背景 `rgba(0,0,0,.4)` 的全屏层，里面 `#dialog` 是 340 px 宽、白底、有边框和阴影的块，含按钮 `#accept`（文字 Accept、class `close`）；点 Accept 后 `#mask` 隐藏。同站的 `/ov/shell`（铺满视口的应用根容器，文字多、没有遮罩背景、没有样式化内块）仍是反例。
- 走法：`navigate /ov/wrapped` → `snapshot --interactive` → 读 overlays 与 close ref → 普通 `click <#buy 的 ref>` → `click <Accept 的 ref>` → 普通与 `--trusted` 各点一次 `#buy`。
- expected：`snapshot --interactive` 的 `overlays` 恰一条 `o1`，`kind:"dialog"`、`coverage:100`、`modal:true`，`evidence` 含 `"full-viewport wrapper"` 与 `"buttons in an inner block"`，`close` 的 ref 就是 `find "Accept"` 给的那个；树的首行以 `overlays  o1 dialog` 开头。普通 `click` `#buy` 回 `ok:false`、`code:"covered"`、`error.overlay.kind:"dialog"`，`next` 含那个 close ref，`window.__hits.buy` 仍未定义（没有穿透）。点 Accept 后 `outline` 的 `overlays` 为空；随后普通 `click #buy` 与 `click #buy --trusted` 都成功（`overlayCheck:"clear"` / `trusted:true`、`delivered.pointerdown:true`），页面 `__hits.buy` 为 2。`/ov/shell` 仍 `overlays:[]`。
- 阈值（与 `docs/10` 0.7.3 节一致）：固定层覆盖 ≥ 90% 视口；内块是容器而非控件本身、至少 160 × 60 px、面积 ≤ 60% 视口；内块不透明背景 alpha ≥ 0.5 或有可见边框 / 阴影；内块含按钮或表单控件；层自身文字 ≤ 500 字。普通固定页头 / 底栏面积小，不是候选。

## 15. 0.7.5 列表结束与交接按条件结束（10-20，P1）

### s64 list-end（P1；0.7.5-A，`04` §38）
- 页面 `/s64`（`test/e2e/site.ts` 的 `startHandoffSite`）：按钮「下一页」（`#s64-next`）每点一次 `fetch("/s64/api?page=<n>")`（n 从 1 起递增）并读正文，把 `p<n>=<code>` 写进 `#s64-out`。`/s64/api?page=N`：N 为 1–3 回 HTTP 200 `{"code":0,"items":[…]}`，N ≥ 4 回 HTTP 200 `{"code":203,"msg":"no more"}`，`page=bad` 回 HTTP 200 `{"code":500,"msg":"boom"}`；服务器按到达顺序记每次的 `page` 与回了什么（oracle）。配置 `fetch.minIntervalMs: 0`；`sites.example.guard: {stopOn:["json:$.code!=0"], endOn:["json:$.code=203"]}`（作者真实场景的写法；站点级规则对页面文档也求值，0.7.5 前非 JSON 正文算「无值」≠ 0，`navigate /s64` 即 `guard.stopped`【实测：第一版 s64】，0.7.5 起 `json:` 规则只评判 JSON 正文，`04` §26）；站点 `example` 入口 `/s64`。
- 走法：`net start` → `navigate /s64` → `fetch /s64/api?page=1`、`=2`、`=3`、`=4` → `fetch ?page=1` → 点「下一页」四次（页面自己的请求，第 4 次是 203）→ `handoff status` → `fetch ?page=bad` → `guard resume --site example` → `fetch ?page=bad --end-on 'json:$.code=500'` → `net stop`。
- expected：前三个 `fetch` 成功、没有 `end`；`page=4` 的 `fetch` 成功，`end.rule:"json:$.code=203"`、`end.detail` 含 `$.code is 203`，没有 `stopped`；之后 `fetch ?page=1` 成功（站点没停）；四次点击都成功、`#s64-out` 最后是 `p4=203`、`handoff status` 为 `running`；`page=bad` 回 `fetch.stopped`（`reason:"stop-rule"`、`rule:"json:$.code!=0"`，结束规则不挡真正的错误）；`guard resume` 后带 `--end-on 'json:$.code=500'` 的 `page=bad` 成功、`end.rule:"json:$.code=500"`。服务器收到的顺序与上面一致。包里 `guard` `end` 恰三条（`fetch` 的 page=4、点击的 page=4、带 `--end-on` 的 page=bad，`request` 各不相同），`breaker` 与 `resume` 各一条（`stop-rule`）。

### s65 login-done（P1；0.7.5-B，`04` §39）
- 页面 `/s65/login?k=<键>[&stay=1]`（同一个 `startHandoffSite`）：文字 `S65_LOGIN_PAGE`；按钮 `#s65-go`（文字 `S65_GO`）固定在视口左上角 `0,0` 起 240 × 80 px，所以 `e2e.human-input` 在 (4, 4) 的按下正好按在它上面。点它：没有 `stay=1` 时 1500 ms 后跳到 `/s65/done?k=<键>`；`stay=1` 时什么都不做。`/s65/done?k=<键>` 回 302、`Set-Cookie: s65_<键>=1; Path=/`、`Location: /s65/home?k=<键>`；`/s65/home` 显示 `S65_WELCOME`。服务器记每次 `/s65/done`（oracle）。
- 走法与 expected（`test/e2e/v075b.e2e.test.ts`；守护进程以 `TABCAP_E2E_HUMAN=1` 启动）：
  1. **URL 条件**：`net start` → `navigate /s65/login?k=a` → `e2e.human-input`（按在 `S65_GO` 上）→ `handoff status` 为 `waiting`、`human-takeover` → 立刻 `handoff wait --until-url /s65/home --timeout 15000`。expected：回 `state:"resumed"`、`by:"condition"`、`condition:{kind:"url", value:"/s65/home"}`；之后 `snapshot` 不带 `handoff`、`click` 可用；服务器收到一次 `/s65/done?k=a`。
  2. **cookie 条件，人先做完**：`navigate /s65/login?k=b` → `e2e.human-input` → 等 4 s（跳转已完成，标签在 `/s65/home?k=b`）→ `handoff wait --until-cookie s65_b --timeout 5000`。expected：立刻回 `by:"condition"`、`condition:{kind:"cookie", value:"s65_b"}`（交接开始时的基线里没有这个名字）；回答与 `handoff` 事件里都不出现 cookie 值（录制本身照 `04` §4.1 记下响应头与 cookie 快照，那是录制的事，不是这条命令的输出）。
  3. **一开始就成立**：`navigate /s65/login?k=c&stay=1` → `e2e.human-input` → `handoff wait --until-text S65_LOGIN_PAGE --timeout 10000`。expected：1 s 内回 `ok:false`、`code:"waiting"`，`message` 含 `already`，会话仍 `waiting`。
  4. **人从别处继续**：接 3，后台跑 `handoff wait --until-url /never --timeout 15000`，1 s 后 `handoff continue`。expected：后台那条回 `state:"resumed"`、`by:"human"`。
  - 包里（`net stop` 后）：`handoff` 的 `resumed` 依次是 `by:"condition"`（`condition.kind:"url"`）、`by:"condition"`（`condition.kind:"cookie"`）、`by:"human"`。
- 不在靶场里的【待验】：真人登录、跨域单点登录的 cookie（`04` §39 末条）。

## 16. 0.7.6-A 默认隐藏 webdriver（10-20，P1）

### s66 webdriver（P1；0.7.6-A，`04` §40）
- 页面 `/s66`（`test/e2e/site.ts` 的 `startWebdriverSite`）：脚本加载时把 `navigator.webdriver` 和 `Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver").get` 是否原生（`toString()` 含 `[native code]`）用 `fetch("/s66/report?where=main&...")` 报给服务器；页面里一个 `<iframe src="/s66/frame">`，同样报 `where=frame`。服务器按到达顺序记每份报告（oracle）。
- 走法与 expected（`test/e2e/v076a.e2e.test.ts`）：
  1. **默认**：`browser start --proxy none` → `session start a` → `navigate /s66` → 等两份报告。expected：`browser start` 回答 `webdriver:"hidden"`；服务器记到 `main` 与 `frame` 各一份，都是 `webdriver=false`、`native=true`；`status` 的 `browser.webdriver` 为 `"hidden"`；`net start` / `net stop` 包住这次导航的包 `manifest.producer.browser.webdriver` 为 `"hidden"`。
  2. **关掉**：另一个 `TABCAP_HOME`，`browser start --proxy none --webdriver visible` → 同样导航。expected：回答 `webdriver:"visible"`，两份报告都是 `webdriver=true`（pipe 下 Chrome 自己的值，`07` §1.2）、`native=true`。
  3. **配置**：第三个 `TABCAP_HOME`，`config.json` `{"webdriver":"visible"}`，`browser start --proxy none`（不带 `--webdriver`）。expected：回答 `webdriver:"visible"`；`config.json` `{"webdriver":"sometimes"}` 时 `browser start` 回 `usage`，浏览器没有起来。
- 不在靶场里的【待验】：`ext` 模式（作者自己的 Chrome）的值。

## 17. 0.8-A 防护家族识别（10-20，P1）

共同点（`test/e2e/site.ts` 的 `startProtectionSite`，`test/e2e/v08a.e2e.test.ts`）：页面与桩脚本都是我们自己写的，只放名字（cookie 名、主机名、全局变量名、类名），不放任何厂商代码。厂商主机写成 `http://<厂商主机>:<靶场端口>/…`，浏览器以 `--proxy <fwdproxy>` 启动，`test/e2e/fwdproxy.ts` 把它们转到本机靶场（CONNECT 照旧拒绝，什么都不出本机）。每个场景页也放在自己的假主机上（`dd.range.test`、`ak.range.test` …），各页 cookie 互不串。oracle：靶场按顺序记下每个请求的路径与 Host 头（`hits`），加上每页埋下的东西；家族名与分数由 `docs/14` 的规则文件推出。

### s67 passive（P1；L1，实时与录制）
- 页面：`/s67/datadome` 下发 `datadome=<32 位>` 并加载 `http://js.datadome.co:<端口>/tags.js`（桩：`window.ddjskey="k"`）；`/s67/akamai` 下发 `_abck=<32 位大写 hex>~0~…` 与 `bm_sz`；`/s67/recaptcha` 有 `<div class="g-recaptcha" data-sitekey="x">` 并加载 `http://www.google.com:<端口>/recaptcha/api.js`（桩：`window.grecaptcha`）；`/s67/none` 只下发 `TS01ab12cd=1` 并请求 `/cdn-cgi/trace`。
- 走法与 expected：
  1. **不录制**：依次 `navigate` none / datadome / akamai / recaptcha。none 的回答**没有** `protection`；其余分别是 `[{DataDome, 100}]`、`[{Akamai Bot Manager, 100}]`、`[{Google reCAPTCHA, 100}]`；随后 `snapshot` 同样带 reCAPTCHA，`status` 的会话 `protection` 为 `["Google reCAPTCHA"]`；`hits` 里有 Host 为 `js.datadome.co` 的 `/tags.js` 与 `www.google.com` 的 `/recaptcha/api.js`（桩确实经代理以厂商主机到达）。
  2. **录制**：`net start` → `navigate` datadome（另一个主机）→ `net stop`。包里恰一条 `protection` 事件，`detections` 为 `[datadome 100]`；`analyze recon <包>` 的 `summary.protection` 含 `DataDome (anti-bot, 100)`，`dossier.json` 有 `"source": "family"`；dossier 与 `protection` 事件里都搜不到那个 cookie 值。

### s68 page（P1；L2）
- 页面 `/s68`：`<div class="cf-turnstile">`、`<iframe src="http://geo.captcha-delivery.com:<端口>/x">`，同源桩脚本设 `window.initGeetest4=function(){}`、`window._dx={Captcha(){}}`，并用 `Object.defineProperty(window, "ddjskey", {get(){ fetch("/s68/getter-ran"); … }})` 埋一个会自报的 getter。
- expected：`navigate` 回答的 `protection` 恰为极验 GeeTest v4、顶象、Cloudflare Turnstile、DataDome 四家（DataDome 90：iframe 规则；`ddjskey` 是访问器，只算存在），靶场**收不到** `/s68/getter-ran`（L2 读描述符，从不调用 getter）。

### s69 trace（P1；L3）
- 页面 `/s69` 加载 `http://h.online-metrix.net:<端口>/fp/tags.js`（桩：canvas `toDataURL` 与 `getImageData`、WebGL `getParameter`、读 `navigator.hardwareConcurrency`，最后 `window.__s69="done"`）。
- 走法：`net start` → `trace start` → `navigate /s69` → 等 `__s69` → `trace stop` → `net stop` → `analyze recon <包>`。
- expected：`dossier.json` 的 `fingerprinting` 含 `fp-canvas`、`fp-webgl`、`fp-hardware`，每项 `attributedTo:"threatmetrix"`，`callers[0].url` 含 `h.online-metrix.net`。

### s70 challenge（P1；guard + 家族）
- 页面 `/s70/cf` 回 403 HTML 并下发 `__cf_bm`；`/s70/jsl` 第一次回 521 并下发 `__jsluid_h`、页面脚本设 `__jsl_clearance` 后 `location.reload()`，带了该 cookie 再请求回 200。
- 走法与 expected：`net start` → `navigate /s70/cf`：guard 进入 `verify-page` 交接（录到 403 HTML），`handoff status` 的 `handoff.protection` 为 `["Cloudflare Bot Management"]`（交接截图那一步在标签的轮次里补做探测，回答等它），`next` 以 `This is Cloudflare Bot Management (identified, not bypassed; a human handles it). ` 开头；`handoff continue` → `net stop` 后，包里 `handoff {state:"waiting"}` 事件带同样的 `protection`。另一个会话 `navigate /s70/jsl`：回答 `protection` 含「知道创宇 加速乐」（cookie 名规则）。
- 不在靶场里的【待验】：真实站点上的命中与误报（`docs/14`）。实时探测不读响应头与状态码（`04` §41.3），521 / 412 这类挑战页规则只在 `recon` 里生效。

## 18. 0.8.1-A 自定义 Chrome 启动参数（10-21，P1）

### s71 chrome-args（P1；0.8.1-A，`04` §42）
- 页面 `/s71`（`test/e2e/site.ts` 的 `startChromeArgsSite`）：脚本加载时把 `navigator.userAgent` 与 `navigator.webdriver` 用 `fetch("/s71/report?ua=…&webdriver=…")` 报给服务器；服务器连同这次请求的 `User-Agent` 头按到达顺序记下（oracle）。
- 走法与 expected（`test/e2e/v081a.e2e.test.ts`）：
  1. **加与合并**：`browser start --proxy none --chrome-arg --user-agent=TabcapS71/1.0 --chrome-arg --disable-features=TabcapS71Probe` → `session start a` → `net start` → `navigate /s71` → 等一份报告 → `net stop`。expected：回答 `extraArgs` 为这两项、`dropArgs` 与 `dropArgsUnmatched` 为空；`args` 里恰好一条 `--disable-features=`，同时含 `PreconnectToSearch` 与 `TabcapS71Probe`，含 `--user-agent=TabcapS71/1.0`；服务器记到的 `User-Agent` 头与 `navigator.userAgent` 都是 `TabcapS71/1.0`，`webdriver=false`；`status` 的 `browser.extraArgs` 为这两项；包的 `manifest.producer.browser.args` 含 `--user-agent=TabcapS71/1.0` 与 `--user-data-dir=<profile>`、不含本机 profile 路径，`extraArgs` 为这两项。再跑一次不带参数的 `browser start`：`alreadyRunning:true`，带 `note`。
  2. **删（配置）**：另一个 `TABCAP_HOME`，`config.json` `{"chrome":{"dropArgs":["--disable-blink-features","--disable-features=PreconnectToSearch","--tabcap-s71-absent"]}}`，`browser start --proxy none`。expected：回答 `webdriver:"visible"`、`dropArgs` 为这三项、`dropArgsUnmatched` 为 `["--tabcap-s71-absent"]`；`args` 里没有 `--disable-blink-features`，`--disable-features=` 还在、含 `Translate`、不含 `PreconnectToSearch`；导航 `/s71` 后报告 `webdriver=true`。
  3. **拒绝**：各自 `browser start --proxy none` 加 `--chrome-arg --user-data-dir=<临时目录>`、`--chrome-arg --proxy-server=http://127.0.0.1:9`、`--chrome-arg about:blank`、`--drop-chrome-arg --remote-debugging-port` 之一：都回 `usage`，`browser status` 为 `running:false`。`config.json` `{"chrome":{"args":"--x"}}` 回 `bad-input`，消息含 `chrome.args`。
- 不在靶场里的【待验】：作者真实使用里要加的那几个参数本身的效果（靶场只证明参数到了 Chrome 并按规则合并）。

## 19. 0.9 DrissionPage 5.0 对照后的四项（10-23，P1）

四个场景的 oracle 都是靶场服务器自己记下的东西（发出的状态码、字节、分段时刻、文件哈希）与页面自己的记录，不来自 tabcap 的输出。

### s72 nav-status（P1；0.9-A，`04` §45）
- 页面（`test/e2e/site.ts` 的 `startNavStatusSite`，两个源 A、B）：`/s72/ok` 200、`/s72/missing` 404、`/s72/boom` 500、`/s72/partial` 203、`/s72/moved` 302 → `/s72/missing`、`/s72/away` 302 → B 的 `/s72/ok`（跨源）、`/s72/js` 200 但脚本 `location.replace('/s72/missing')`（页面还挂着一张 2 s 才回的图 `/hold`，旧文档在替换提交前不会 `complete`，答复的就一定是 404 那份文档而不是靠时序；`/hold` 不在 `/s72/` 下，不进 oracle）、`/s72/empty` 204，`/s72/` 下其余路径 404，`/s72/forge` 见第 5 步。服务器按到达顺序记下每个请求的路径与它回的状态码（oracle）。
- 走法与 expected（`test/e2e/v09a.e2e.test.ts`），不开录制：
  1. 依次 `navigate` 到 ok / missing / boom / partial / moved / away：回答 `status` 依次为 200、404、500、203、404、200，每个都等于服务器为该次导航最后一跳记下的状态码；`url` 是最后一跳的 URL。`navigate` 到 js：服务器依次记下 `/s72/js` 200 与 `/s72/missing` 404；回答的 `url` 是这两个之一（回答时标签上的那个文档，`04` §45），`status` 等于服务器为这个 URL 回的状态码（url 与 status 出自同一个文档）。（0.9-D 验收时改：原写「js 为 404」比 §45 严，替换提交的时机决定回答哪个文档；实测一次回答了 url `/s72/js` 配 404，即 url 与 status 出自两个文档，产品已改为同一次读取，见 NOTES 10-23。）
  2. 在 missing 上 `navigate …/s72/missing#x`（同文档）：`status` 404；`evaluate "history.pushState({}, '', '/s72/pushed')"` 后 `reload`：重新加载的是 `/s72/pushed`（靶场对未知路径回 404），`status` 404；`navigate /s72/ok` 再 `go back`：`status` 404。
  3. `navigate /s72/empty`：照旧回 `page` 错误（`net::ERR_ABORTED`），不带 `status`；之后 `tab list` 显示标签仍在上一页。
  4. `tab new <A>/s72/boom`：回答 `status` 500。`navigate about:blank`：`status` 为 `null`。
  5. 页面改写主世界的 `performance.getEntriesByType`（`/s72/forge` 页面让它返回 `responseStatus: 299`，服务器实际回 200）：`status` 仍是 200（隔离世界里读）。

### s73 permissions（P1；0.9-B，`04` §46）
- 页面（`startPermissionSite`，两个源 A、B）：`/s73` 提供 `window.s73State()`，在页面自己的世界里对 geolocation、notifications、clipboard-read、camera、midi 调 `navigator.permissions.query`，返回状态表（oracle 是页面自己看到的状态）；`/s73/geo` 提供 `window.s73Geo()`：`getCurrentPosition` 的结果，外加 4 s 的外层超时（超时回 `{hung:true}`）。
- 走法与 expected（`test/e2e/v09b.e2e.test.ts`）：
  1. 会话 a 打开 A 的 `/s73`：初始全是 `prompt`。`permission grant geolocation notifications`：回答 `origin` 是 A、`names` 两个、`context:"default"`、`shared:true`、带 geolocation 的 `note`；页面状态 geolocation、notifications 为 `granted`，其余 `prompt`。同一默认 context 里另开 B 的 `/s73`：全是 `prompt`。
  2. `permission deny geolocation`：A 上 `denied`；`permission reset geolocation`：A 上回到 `prompt`，notifications 仍 `granted`。
  3. `permission grant push`：成功（tabcap 带了 `userVisibleOnly`）。`permission grant geolocaton`：`usage`，信息含 Chrome 原话，`next` 提到 `geolocation`。`permission grant notifications geolocaton`：`usage`，`error.result.applied` 是 `["notifications"]`。
  4. 在 about:blank 上 `permission grant camera`：`usage`；`--origin <B>/any/path?q=1` 时回答 `origin` 是 B 的 origin。`--origin file:///tmp` 回 `usage`。
  5. 池账号会话（`session start --site`，有自己的 context）打开 A 的 `/s73`，`permission grant midi`：回答 `context:"session"`、`shared:false`；这个会话里 midi `granted`，会话 a 的 A 页面 midi 仍 `prompt`。
  6. 定位：会话 a 的 t1（窗口里唯一的标签，`visibilityState` 为 `visible`）打开 A 的 `/s73/geo`，`emulate --geolocation 31.23,121.47`、`permission grant geolocation`（回答的 `note` 提到 hidden），`evaluate --await "s73Geo()"` 得到坐标 31.23 / 121.47；再新开一个标签（窗口里的第二个标签是后台标签，`hidden`）到同一页、同样仿真坐标，`s73Geo()` 回 `{hung:true}`。（0.9 验收时改：原来还断言 hidden 标签里 `click --trusted` 期间能得到回答，叠放 PR 的 CI 上 12 次有 2 次没有（Linux、Windows），页面等待期间持续改 DOM 也没救回来；这条路不可靠，不再断言，`note` 也照实说。）
  7. `browser stop` 后再 `browser start`，A 的 `/s73`：全是 `prompt`。

### s74 sse-stream（P1；0.9-C，`04` §47）
- 页面（`startStreamSite`）：`/s74` 提供三个页面函数：`s74Fetch(path, q)` 用 `fetch()` POST、`ReadableStream` reader 逐段读，记下每段到达的页面时刻与长度；`s74Xhr(path, q)` 用 XHR 的 `onprogress` 记；`s74Es(path, q, opts)` 用 `EventSource`，记下每条消息的类型、`lastEventId`、data 与时刻：缺省收到 `done` 后不关，等靶场结束连接后随之而来的 `error` 事件再 `close()`（`retry: 100000`，其间不会重连）；`opts` 为 `{closeOnDone: true}` 时收到 `done` 即 `close()`。服务器路由：`/s74/sse`（`text/event-stream`，参数 `n` 条、`gap` 毫秒、`crlf=1` 用 CRLF；内容依次是一条注释、一条 `retry: 100000`、n 条消息（每第 3 条是 `event: a`、`id`、两行 `data`，其余是 `id` 加一行 JSON delta 含中文），最后 `event: done` / `data: [DONE]`）、`/s74/cut`（同样的流，发到一半时重置连接）、`/s74/ndjson`（`application/x-ndjson`，n 行）、`/s74/es`（同 `/s74/sse`，给 EventSource 用的 GET；`hold=1` 时发完全部内容（含 `done`）后不结束连接，直到客户端走开）。服务器记下每次请求每段发出的时刻与字节、结束方式（`done` / `cut` / 客户端走了）与全部字节的 sha256（oracle）。
- 走法与 expected（`test/e2e/v09c.e2e.test.ts`）：
  1. **不缓冲**：`net start` 后 `evaluate --await "s74Fetch('/s74/sse','n=6&gap=200')"`：页面收到的段数 ≥ 服务器发出段数 − 1，第一段到达早于服务器发最后一段的时刻（录制不再把流攒到结束才交给页面）。`s74Xhr` 同样（`onprogress` 次数 ≥ 段数 − 1）。`s74Es('/s74/es', …)`：各条消息的到达时刻不全相同，间隔与 `gap` 同量级。
  2. **正文**：`net list` 里三条请求 `outcome:"finished"`，`net body` 文件的 sha256 等于服务器记下的；CRLF 版同样。**hold 变体**：`s74Es('/s74/es','n=6&gap=200&hold=1',{closeOnDone:true})`：靶场记下发完全部内容、结束方式是客户端走了；这条 `outcome:"failed"`、`error.canceled:true`、`response.body.partial:true`、`bodyMissing:null`，正文 sha256 等于靶场所发全部字节（页面自己 `close()` 就是唯一的结束）。（10-23 改成这两个确定的情形：原来页面收到 `done` 即关、靶场同时结束流，两者谁先到 Chrome 是竞态，`v09c` 7 轮里 1 轮 `finished`、6 轮 `failed`。）
  3. **`sse` 事件**：`net list --kind sse` 对 fetch 那条请求列出 n + 1 条消息（含 `done`），每条的 `event`、`lastEventId`、data 与服务器发出的内容按规范解析的结果一致（类型 `message` / `a` / `done`，多行 data 用 LF 连接，注释与 `retry` 行不成消息，`done` 的 `lastEventId` 沿用前一个 id）；两条 EventSource（缺省与 hold 变体）的每条 `sse` 事件与页面 `s74Es` 记下的（类型、`lastEventId`、data）逐条相等，也与录制原始流里 Chrome 的 `Network.eventSourceMessageReceived` 逐条相等。`at` 单调不减，相邻两条之差与 `gap` 同量级（不是全部相同）。`net show r-N`（fetch 那条）带 `sse.messages` 等于 n + 1。
  4. **断流**：`s74Fetch('/s74/cut','n=6&gap=200')`：页面报网络错误；`net list --failed` 里这条 `outcome:"failed"`、`partial:true`，正文字节是页面收到的那部分（长度等于页面收到的字节数，且是服务器所发字节的前缀）；`sse` 事件只有已完整的那几条。
  5. **导航打断**：发起一条 `n=20&gap=200` 的流，900 ms 后 `navigate` 到别的页：这条请求 `outcome:"incomplete"`、`partial:true`，正文是服务器所发字节的前缀且非空。
  6. **ndjson**：`s74Fetch('/s74/ndjson','n=6&gap=200')` 逐段到达（同第 1 条判据），正文 sha256 对，没有 `sse` 事件。
  7. **普通请求不受影响**：同一录制里一个普通 JSON `fetch` 的正文照常由 Fetch 拦截路径取到（`bodySource` 不变）。
- 不在靶场里的【待验】：真实 LLM 站的流式类型（`04` §47）。

### s75 downloads（P1；0.9-D，`04` §48）
- 页面（`startDownloadSite`）：`/s75` 有四个触发：附件链接（`/s75/file`，`Content-Disposition: attachment; filename="s75-<tag>.txt"`）、`a[download]`（同源纯文本 `/s75/plain`）、blob URL、`data:` URL；`/s75/big?mb=<n>` 是带 `Content-Length` 的慢速大附件；`/s75/nav` 是导航即下载的附件；`/s75/plain` 本身是普通文本。服务器记下每个附件发出的字节与 sha256（blob / data 的内容由页面脚本写死，sha256 写在测试里）。
- 走法与 expected（`test/e2e/v09d.e2e.test.ts`）：
  1. **不录制时**：`navigate /s75`，`click` 附件链接：回答 `downloads[0]` 为 `state:"canceled", reason:"not-recording"`，带 `next`；暂存目录与包里都没有文件；本机 `~/Downloads` 里没有名字含本次 `<tag>` 的文件（只读检查）。
  2. **录制中**：`net start`，依次 `click` 四个触发（默认 DOM 点击，不带用户手势），`download wait` 四次：四个都是 `completed`，`file` 存在、sha256 等于服务器 / 测试记下的，`download list` 四条、`tab` 是这个标签；`download` 事件 `cmd` 是触发它的那条 `click` 的窗口。
  3. **导航即下载**：`navigate /s75/nav`：回答 `ok`，`download.state:"in-progress"`（或已完成），带 `note`；标签仍在 `/s75`；随后 `download wait` 得到它，sha256 对。不录制时同一步回 `download.state:"canceled", reason:"not-recording"` 与 `next`。
  4. **超限**：测试把上限换小——这一步靠单测（200 MiB 太大，e2e 不下这么大的文件）：e2e 只验 `/s75/big?mb=8` 在录制中正常 `completed`、sha256 对。
  5. **池账号 context**：`session start --site` 的会话录制中点附件：`completed`（证明新 context 也设了行为）。
  6. **`net stop` 时还在下**：`/s75/big?mb=64`（慢速）开始后立刻 `net stop`：包里这条 `download` 为 `canceled`、`reason:"stopped"`，没有文件。
  7. **`bundle redact`**：副本里没有 `downloads/`，`download` 事件 `file:null`、`redacted:true`。
- 不在靶场里的【待验】：网络中断的下载 CDP 是否报 `canceled`（`04` §48 的推断）。
- 落地（0.9-D，10-23）：`startDownloadSite(tag)`，靶场记下的是每个附件请求的 `{path, query, bytes, sha256, complete}`（`/s75/big` 在流发完时才有 sha256，客户端走开时 `complete:false`）；`/s75` 上的链接名是 `attachment`、`a download`、`blob`、`data`、`big 8`、`big 64`；blob / data 的内容是 `S75_BLOB` / `S75_DATA`，测试里写死 sha256 并先核对常量。第 1 步与第 3 步的「不录制」放在同一条测试里；第 7 步用第 6 步那份包；第 5 步（池账号）放在第 6 / 7 步之后，用 `session start p --site example --account alice`；最后一条查 `browser stop` 删掉暂存目录。每次运行的标记是 `v09d<pid>x<时刻>`，测试对 `~/Downloads` 只读。【实测 10-23，CfT 155 有头】`v09d` 7/7（见 NOTES 的次数）；去掉录制器「附件不取正文」那一条时第 6 步失败（64 MiB 附件 10 s 内一直没有开始下载，`04` §48 实现定案）。

## 20. 0.9-E / 0.9-F 外部客户端的录制与按顺序回放（11-03，P1）

来源：隔壁项目 11-03 的反馈（`04` §49 / §50）。oracle 是靶场服务器按到达顺序记下的请求日志与它发出的正文，以及测试里写死的「客户端脚本每种模式应发的请求序列」；不来自 tabcap 的输出。不需要 Chrome，也不需要 mitmproxy（代理与 TLS 中间人是 tabcap 自己的，`04` §50.1）；需要 Python（`uv`，离线从缓存取，没有就跳过并写明原因）。

### s76 client-order（P1；0.9-E §49、0.9-F §50）
- 靶场（`test/e2e/site.ts` 的 `startClientSite`）：一个 https 源（`127.0.0.1` 随机端口，证书用 `src/wire/certs/leaf.pem`，SAN 含 `localhost` / `127.0.0.1`）与一个 http 源。路由：`POST /s76/login`（表单 `user` / `password`，回 `Set-Cookie: s76sid=…` 与 JSON `{token}`）、`GET /s76/list?page=<n>`（要 `Authorization: Bearer <token>`，回 JSON，内容由 `page` 决定）、`POST /s76/item`（JSON `{id}`，回 JSON）、`GET /s76/static.js`（固定文本，当「噪声」）；http 源只有 `GET /s76/plain`。服务器按到达顺序记下 `{method, path, query, bodySha256}`，并记下每个响应正文的 sha256（oracle）。
- 客户端（`test/fixtures/clients/s76_client.py`，`requests.Session`；基址从命令行参数读，模拟「代码里写死的主机」，不读任何 tabcap 变量；每条响应的状态码与正文 sha256 打到 stdout，非 2xx 照常往下发；收到带 `x-tabcap-record-error` 头的响应时把状态码与这个头打到 stderr、立即以退出码 3 结束；带 `--print-ca-path` 时先把 `SSL_CERT_FILE` 的值打到 stderr）：按模式发一串请求，模式与期望序列写在测试里：
  - `normal`：login → list?page=1 → item {id:1} → list?page=2 → item {id:2}（5 条）；
  - `reorder`：把 normal 的第 2 条（list?page=1）挪到最后（login → item {id:1} → list?page=2 → item {id:2} → list?page=1；最长公共子序列唯一）；
  - `extra`：normal 末尾多一条 list?page=3；
  - `missing`：去掉 normal 的第 3 条（item {id:1}）；
  - `changed`：normal 的第 4 条改成 list?page=9；
  - `noise`：normal 的相邻两条之间各插一条 static.js（共 9 条）；
  - `httpx`：normal 的前两条用 `httpx` 发（验证 httpx 也吃代理与 CA 环境变量）；
  - `plain`：只发 http 源的 `GET /s76/plain`。
- 走法与 expected（`test/e2e/v09e.e2e.test.ts`）。测试进程的环境里先放 `https_proxy=http://127.0.0.1:1`、`no_proxy=127.0.0.1,localhost`（模拟作者环境里的系统代理；端口 1 上没人听，客户端若绕过 tabcap 的代理就会失败）：
  1. **录**：`tabcap record -o <b> --upstream none --upstream-ca src/wire/certs/ca.pem -- uv run --offline … s76_client.py https://localhost:<p> normal`：回答 `requests` 5、`exitCode` 0、`upstream:"direct"`；包里请求按 `seq` 的方法、路径、query 与靶场日志这一次运行的 5 条逐条相等，各响应正文的 sha256 等于靶场记下的；每条 `request` 事件 `headersSource` 为 `wire`、`response.protocol` 为 `http/1.1`、`mono` 不为 `null`；manifest `capture.via` 为 `record`、`capture.ca` 为 `ephemeral`、`capture.client` 为 `uv`；tabcap 退出后本次运行的临时目录（含 CA 证书文件）不在了（测试在运行中从子进程环境的 `SSL_CERT_FILE` 记下路径，见客户端的 `--print-ca-path`）。
  2. **上游 env**：测试自己起一个转发代理（支持 `CONNECT`，记下每个 `CONNECT` 的目标）。这一步把子进程的原环境改成 `https_proxy=<转发代理>`、`no_proxy=example.invalid`，不带 `--upstream`（默认 `env`）录 normal：回答 `upstream` 以 `env` 开头且不含转发代理以外的地址，转发代理记下了到靶场的 `CONNECT`，靶场日志 5 条。再把 `no_proxy` 改成 `localhost`（命中靶场主机）重录：转发代理没有新的 `CONNECT`（tabcap 的代理直连靶场），靶场日志又是 5 条。
  3. **httpx 与 http**：`httpx` 模式与 `plain` 模式各录一份：请求数与靶场日志相等。
  4. **按顺序回放，顺序对**：关掉靶场。`tabcap replay serve <b> --order strict --order-report <r> -- uv run --offline … s76_client.py https://localhost:<p> normal`：退出码 0；报告 `ok:true`、`expected` 5、`received` 5、`matched` 5，四个列表都空；客户端每条都拿到录到的正文（客户端把收到的正文 sha256 打到 stdout，与第 1 步靶场记下的相等）。靶场已关，回放期间没有任何连接到达它的端口（测试在原端口上起一个只计数的监听，计数为 0）。
  5. **顺序错的四种**（同一份包，各跑一次，退出码都是 1，客户端自己的退出码 0）：
     - `reorder`：`moved` 一条（`id:"r-2"`、`position` 2、`index` 5），`matched` 4，其余列表空；`firstDivergence` 为 `{position:2, expected:"r-2", index:2, received:"/s76/item"}`；
     - `extra`：`extra` 一条（`index` 6，`url` `/s76/list?page=3`，`matched:null`——包里没有 page=3，`serve` 回 404）；
     - `missing`：`missing` 一条（`id:"r-3"`、`position` 3）；
     - `changed`：`changed` 一条（`id:"r-4"`、`position` 4、`index` 4、`differs.query` 含 `page`）。
  6. **只挑一部分**：用 `noise` 模式录一份包 b2（9 条）。normal 客户端对 b2 回放：不加过滤时 `missing` 是 4 条 static.js（`position` 2、4、6、8）；加 `--order-exclude "/s76/static.js"` 时 `ok:true`、`skipped.expected` 4；改用规则文件（`{"schema":"tabcap-replay-rules/0","rules":[{"match":{"path":"/s76/static.js"},"order":"skip"}]}`，`--rules`）结果相同；`--order-include "/s76/list"` 时只检查两条 list，`ok:true`、`expected` 2。
  7. **不带命令**：`tabcap replay serve <b> --order strict --port 0 --json --once 3`，测试自己按 normal 顺序直接向服务端口发 5 条（http；单主机包不按 Host 分，§31）：停止时第二行信封的 `data.order.ok` 为 `true`；再跑一次少发最后一条：退出码 1，`missing` 是 `r-5`。
  8. **上游证书校验失败**：不给 `--upstream-ca` 录 normal：客户端第一条就收到 `502`、`x-tabcap-record-error: upstream-tls`（客户端 stderr），退出码 3；回答 `exitCode` 3、`requests` 1、`failed` 1，tabcap 自己退出码 0；包里那一条 `outcome:"failed"`、`error.text` 含 `upstream`；靶场日志里没有请求（握手就失败了）。
- `prefer` 与顺序的组合（`notServed`）只在单测里（合成包：一个键先 403 后 200），不加靶场步骤。
- 不在靶场里的【待验】：`aiohttp`（`trust_env` 默认关）、写死 `proxies=` 的客户端、WebSocket 客户端（`04` §50.1 / §50.2）。

## 20.1 人自己开的标签（11-09，P1）

### s77 tab-adopt（P1；`04` §51）
- 靶场（`test/e2e/site.ts` 的 `startAdoptSite`）：`/s77` 是一个页面，正文含 `S77_MARK`，有一个按钮，点击后 `fetch('/s77/api')`；`/s77/before` 是收编之前访问的页面；靶场记下每个请求的路径与顺序，这份日志是 oracle。
- 怎么模拟「人开的标签」：e2e 不能按 Cmd+T。浏览器带 `--chrome-arg=--remote-debugging-port=<空闲端口>` 启动，测试直接 `PUT http://127.0.0.1:<端口>/json/new?<url>` 开标签。这样开的标签没有 opener，也不经过 tabcap，和 Cmd+T 同类【推断，真 Cmd+T 由作者手动验一次】。
- 走法与 expected（`test/e2e/v10a.e2e.test.ts`）：
  1. **收编前看不到**：测试开「人的标签」到 `/s77/before`。`tab list`：`tabs` 里没有它、回答没有 `others`。`tab list --all`：`others` 里有且只有它，`target` 是小写十六进制，`url` 对得上。此时没有 tabcap 自己的标签混进 `others`：先 `tab new /s77`，`tab list --all` 的 `others` 里仍没有这个新标签（自己开的不算人开的）。
  2. **错误**：`tab adopt deadbeef` → `not-found`；`tab adopt ab`（不足 8 位）→ `usage`。
  3. **录制中收编**：`net start`，人的标签由测试经端口导航到 `/s77`，然后 `tab adopt <前 8 位>`：回答 `owned:false`、`reason:"borrowed"`、`recording:true`，`current` 等于 `tab`。
  4. **能读能操作**：`snapshot` 含 `S77_MARK`；`click` 按钮后靶场日志出现 `/s77/api`；`net list` 有这条请求，`tab` 是收编的标签；`/s77/before` 不在包里。
  5. **事件**：`events.jsonl` 有 `tab` 事件 `phase:"attach"`、`reason:"borrowed"`、`owned:false`；manifest `session.tabs[]` 里它是 `owned:false`。
  6. **幂等与冲突**：同一会话再 `tab adopt` → 成功、`alreadyAdopted:true`、`tab` 不变；`tab adopt --session other` → `conflict`，消息里有原会话名。
  7. **`tab close` 拒绝**：`tab close <它>` → `conflict`；`/json/list` 里标签还在。
  8. **释放**：`session stop`：`released` 含它；`/json/list` 里标签还在；测试经端口重新导航它到 `/s77`，靶场日志收到这次请求（录制插桩没把页面卡住）；`tab list --all` 又列出它；再次 `tab adopt` 得到新的标签 id。
  9. **独立上下文**：`session start --site <靶场站点>` 的会话 `tab adopt <默认上下文里的人的标签>` → `conflict`，标签不进该会话。
  10. **不动前台**（macOS）：`tab adopt` 前后 `osascript` 读到的最前应用不变。
- 不在靶场里的【待验】：真 Cmd+T 开的标签（作者手动）；Cmd+T 在独立上下文窗口里是否留在同一上下文。

## 20.2 浏览器里的全部标签（11-12，P1）

### s78 tab-visibility（P1；`04` §52）
- 靶场（`test/e2e/site.ts` 的新站点函数）：`/s78/a` 正文含 `S78_A`，有一个按钮，点击后 `fetch('/s78/api')`；`/s78/b` 正文含 `S78_B`；`/s78/self` 在加载 1 s 后由页面脚本 `location.href = '/s78/c'`；`/s78/c` 正文含 `S78_C`；`/s78/poll` 每 500 ms `fetch('/s78/ping')`，供「另一个标签上的命令」使用。靶场记下每个请求的路径与顺序，这份日志是 oracle；窗口归属以 CDP `Browser.getWindowForTarget` 的 `windowId` 为 oracle。
- 怎么模拟「别人改了标签」：浏览器带 `--chrome-arg=--remote-debugging-port=<空闲端口>` 启动（同 s77），测试另开一条 CDP 连接，对目标标签发 `Page.navigate`。这是「别的 CDP 客户端」那一类；地址栏输入由作者手动验一次。
- 走法与 expected（`test/e2e/v11a.e2e.test.ts`）：
  1. **external 导航被报告**：会话 A `net start`，`navigate /s78/a`（标签 t1）。测试经端口把 t1 导航到 `/s78/b`。A 的 `click <按钮 ref>` → `tab-changed`，`from` 以 `/s78/a` 结尾、`to` 以 `/s78/b` 结尾；靶场日志里没有 `/s78/api`（命令没执行）。A 的 `snapshot` 成功、含 `S78_B`，回答带 `changed`。
  2. **归因**：A 的 `events.jsonl` 里到 `/s78/b` 的 `nav` 事件 `actor:"external"`、`cmd:null`；`/s78/b` 文档请求同样 `actor:"external"`、`cmd:null`。
  3. **确认后恢复**：A 的 `navigate /s78/a --tab t1` 成功（算确认）；之后 `click` 按钮，靶场日志出现 `/s78/api`，这条请求 `actor:"ai"`、`cmd` 是这条 click。
  4. **另一标签的命令期间（11-11 的原样）**：A 再开 t2 到 `/s78/poll`，对 t2 发 `wait --idle 2500 --tab t2`（会因轮询超时）；这条命令执行期间测试经端口把 t1 导航到 `/s78/b`。到 `/s78/b` 的 `nav` 事件 `cmd:null`、`actor:"external"`，不是那条 `wait` 的 `c-N`。
  5. **页面自己跳转不算**：A `navigate /s78/self --tab t1`，等到 `S78_C` 出现。到 `/s78/c` 的 `nav` 事件不是 `external`；之后对 t1 的 `click` 不报 `tab-changed`。
  6. **全部可见**：会话 B `session start B --purpose "s78 reader"`。B 的 `tab list --all` 的 `others` 里有 A 的 t1 和 t2，`holder.session` 是 `A`；人的标签（测试经 `/json/new` 开到 `/s78/b`）`holder:null`。A 的 `tab list --all` 里 B 没有标签。`holder` 是 `{session:"a", tab:"t1", owned:true, purpose:null, isolated:false}`，`lastAction.action` 是 A 最近的动作命令。B 的 `snapshot --target <A 的 t1 前 8 位>` 含 A 当前页面的标记，`screenshot --target` 给出文件；之后 A 的 `tab list` 里 t1 仍是 A 的、A 的当前标签不变、B 没有标签；A 在 B 读之前拿到的 ref 仍能点击（靶场日志出现 `/s78/api`）；`--target` 与 `--tab` 同时给 → `usage`；`session list` 里 B 的 `purpose` 是 `s78 reader`。
  7. **跨会话接管**：B `tab adopt <A 的 t1>` → 成功，`from:"A"`、`owned:false`、`current` 等于新的 `tab`。A 对 `--tab t1` 的 `click` → `tab-taken`，`by:"B"`；第二次 → `no-tab`。A 的 `events.jsonl` 有 `tab {phase:"detach", reason:"taken", by:"B"}`。接管后 B 的 `snapshot` 含 A 页面的标记。A `tab adopt <同一 target>` 拿回来（`from:"b"`），B 之后不带 `--tab` 的 `snapshot`（当前标签就是它）→ `tab-taken`；A 再点击，靶场日志出现 `/s78/api`，A 的包里这个标签的 `tab` 事件 `phase:"attach"`、`reason:"borrowed"`、`from:"b"`。
  8. **上下文按需**：靶场站点（入口 `/s78/b`）存两个账号 a1、a2。窗口由测试经端口的浏览器级连接 `Browser.getWindowForTarget` 读，target 取自 `tab list --all` 的 `holder.session`。`session start X --site <站点> --account a1`：`isolated` 不为 true；X 开的标签与一个默认上下文标签 `windowId` 相同。`session start Y --site <站点> --account a2` → `conflict`，`next` 提到 `--isolate`。`session start Y --site <站点> --account a2 --isolate` → 成功、`isolated:true`；Y 开的标签 `windowId` 与 X 的不同。同账号 `session start Z --site <站点> --account a1` → 成功、不 isolated。
- 不在靶场里的【待验】：地址栏输入是否同样被记成 `external`（作者手动）；有界面时 `--isolate` 是否另开窗口（作者看一眼）。

## 20.3 组件库常见结构（11-12，P1）

### s79 ui-library-patterns（P1；`04` §53）
- 靶场（`test/e2e/site.ts` 的新站点函数，手写页面，不引入任何组件库）：结构照 11-12 在 Element UI 2.15.14 上实测到的样子写，oracle 是靶场日志、页面自己记下的事件（`window.__s79` 数组，经 `evaluate` 读）与 CDP 读到的值。
  - `/s79`：主页面。
    - **大列表下拉**：一个没有任何 ARIA 的输入框（同 el-select），点击后在 `body` 直下显示一个 `position:fixed` 的浮层，里面是一个可滚动的 `ul`（高 274 px），40 个没有 role 的 `li`，第 26 项文字 `S79_TARGET 1001`、第 4 项 `S79_DECOY 222123`；点 `li` 写回输入框并记 `__s79.push("pick:<文字>")`。
    - **ARIA 下拉**：`role=combobox` + `aria-controls` → `role=listbox` / `role=option`；另一个原生 `<select>`。
    - **弹窗**：`role=dialog aria-modal=true`，标题写在内部元素里、没有 `aria-label`，没有遮罩，挂在 `body` 末尾（同 `append-to-body` + `slot="title"` + `:modal="false"`）；里面有「S79 建账」按钮，另有一个 `display:none` 的子层和一个 `opacity:0` 的子层，各有同名「S79 建账」按钮，点到它们记 `hidden-build`；右上角关闭按钮只有一个图标（class 含 `close`，没有名字）。
    - **大表格**：30 行 × 12 列，左右固定列各一张 `<table>`（同 Element 的拆分），右固定表每行有「S79 删除」按钮，点了记 `del:<行名>`；另有 2400 项的菜单，整页超过 8000 个元素、`snapshot -i` 的树超过 12000 字符，弹窗在 `body` 最后。
    - **提示**：「S79 保存」按钮：表单为空时加一个 `role=alert` 的提示「S79 科目为空」（1.5 s 后删掉）和一个没有 role 的字段错误「S79 名称不能为空」。
    - **鉴权**：页面加载时 `sessionStorage.s79key = "acct-A"`、`localStorage["acct-A"] = "tok-A"`；按钮「S79 查询」发 `POST /s79/api/list`，带 `Authorization: Bearer <localStorage[sessionStorage.s79key]>`；另一个标签里打开的 `/s79?acct=B` 用 `acct-B` / `tok-B`。`/s79/api/list` 在 token 与请求体里的 `acct` 不一致时回 `{code:290102}`，一致时回列表；响应体整体 base64（给解码插件用：靶场带一个测试用解码插件，base64 解成 JSON）。
    - **命令触发的请求**：「S79 慢请求」按钮发一个 800 ms 才回的 `fetch('/s79/api/slow')`；页面另有一个一直挂着的 `/s79/api/longpoll`。
- 走法与 expected（`test/e2e/v11b.e2e.test.ts`）：
  1. **文字命中的 ref**（§53.1）：打开大列表下拉，`find "S79_TARGET 1001"` 的 `ref` 解析成 `li` 内的元素（`html <ref>` 的 tag 不是 `ul`）；`click <ref> --trusted` 后 `__s79` 末项是 `pick:S79_TARGET 1001`，回答 `landedOn.text` 含 `S79_TARGET`。对旧式的列表 ref（`snapshot` 里 `list` 那一行的 ref）`click` → `ambiguous-target`，`__s79` 没有新的 `pick:`。
  2. **浮层在前、截断不丢弹窗**（§53.2）：页面元素超过 8000 个；打开弹窗（用 `evaluate` 点，不走 `click`）；`snapshot -i`（默认 `--max-chars`）的头有 `overlays  o1 dialog` 与 `order  o1 first`，树里有「S79 建账」；背景折成 `… lines behind o1`；`--behind` 展开后背景的行出现。
  3. **看不见的不出 ref**（§53.3）：快照与 `find "S79 建账"` 里只有一个「S79 建账」；用 `snapshot --css` 给隐藏子层的按钮铸的 DOM ref 去 `click` → `not-visible`，`__s79` 没有 `hidden-build`。图标关闭按钮的行是 `button "(icon: close)"`。
  4. **select**（§53.4）：`select <大列表输入框> "S79_TARGET 1001"` → `via:"layer"`、`value` 含 `S79_TARGET`，`__s79` 末项是 `pick:S79_TARGET 1001`；ARIA 下拉 `via:"aria"`；原生 `<select>` `via:"native"`，`change` 事件触发了一次；`select … "不存在的项"` → `not-found` 并列出候选；页面被改成点任何项都写回 `S79_DECOY`（测试用 `evaluate` 打开这个开关）时 → `not-selected`，`got` 含 `S79_DECOY`。
  5. **notices**（§53.5）：清空表单，`click "S79 保存"` 的回答 `notices` 含 `{kind:"alert", text:"S79 科目为空"}` 与 `{kind:"text", text:"S79 名称不能为空"}`；3 s 后 `snapshot` 里已经没有那条 alert（说明只有回答里抓得到）。
  6. **表格行**（§53.6）：快照里右固定表第 3 行的 `row` 名称含第 3 行的名称列与编码列文字，其余两份带 `(same row as …)`；`find "S79 删除" --within <第 3 行名称>` 只返回一个命中，点它后 `__s79` 末项是 `del:<第 3 行名称>`。
  7. **`--wait requests`**（§53.7）：`click "S79 慢请求" --wait requests`：回答的 `wait.requests.finished` 为 1、没有 `pending`，录制中 `wait.requests.ids` 里是 `/s79/api/slow` 的 `r-N`；长轮询不在里面，命令不超时。不带 `--wait` 时回答在慢请求返回前就回来（`wait.ms` < 800）。
  8. **`fetch --like`**（§53.8）：`net start`，标签 A 点「S79 查询」得到 `r-A`；另开标签 B（`/s79?acct=B`）点一次查询。在 B 上 `fetch --like <r-A> --json '{"acct":"B"}' --tab <B>`：服务端收到 `Bearer tok-B`（靶场日志），回答 `auth.tab` 是 B、响应不是 290102；`--header-from-storage 'Authorization=Bearer {local:@session:s79key}'` 同样拿到 `tok-B`，输出与 `events.jsonl` 的 `cmd` 事件里都没有 `tok-B` 字样（请求事件照常记录实际发出的请求头，页面自己的请求也一样）；装了测试解码插件时回答是 JSON 明文、`decoded:"plugin:s79"`，`--raw` 给 base64 原文。
- 不在靶场里的【待验】：门户上 `overlays none` 的真实原因（§53.2）；qiankun 微前端下的样式与弹窗挂载。

## 20.4 真实使用报上来的小缺口（11-13，P1）

### s80 gaps-small（P1；`04` §54）
- 靶场（`test/e2e/site.ts` 的 `startGapsSite`）：`/s80` 一页，标题是中文「缺口页 s80」；顶部 1000 px 是红白竖条纹带（任何一块都不是单色），里面有一个 200×100 的绿框 `#box` 和「加载」按钮；下面 3000 px 是纯色带；隐藏滚动条。按钮发 `GET /s80/big`（约 30 KB 的 JSON，超过正文预览的 10000 字符）和 `POST /s80/login`（表单体 `user=u80&ecLoginPwd=<固定值>`）。oracle：页面自己（标题、条纹带 / 纯色带）、靶场记下的 `/s80/big` 响应字节的 sha256（`served`）、收到的登录请求体（`loginBodies`）、图片文件头里的宽高。
- 走法与 expected（`test/e2e/v12a.e2e.test.ts`）：
  1. **`evaluate --file`**（§54.1）：含中文注释与三种引号的 UTF-8 脚本文件，回答的值等于脚本最后一条表达式的值（含页面标题）；同一内容存成带 BOM 的 UTF-16 LE 再跑一次，值相同，且 `typeof t`（脚本里的顶层 `const`）是 `undefined`；用 `var` 与 `window.x` 留下的值之后读得到；第 2 行抛错的脚本，错误消息含抛出的文字与 `:2:<列>`。
  2. 相对路径按调用者的工作目录；GBK 字节的文件 → `bad-input`；同时给表达式与 `--file` → `usage`（退出码 2）；之后页面标题没变。
  3. **`screenshot --scale 0.5`**（§54.2）：页面滚进纯色带后，缩放图的宽高是不缩时的一半（±1 px），回答有 `scale: 0.5`（不缩的没有），图是单色；滚回顶部再截，图不是单色（说明 clip 是可见部分，不是固定的页面顶部）。
  4. `--ref <绿框> --scale 0.5` 与 `--full-page --scale 0.5` 的宽高各是不缩时的一半；`--scale 2` → `usage`。
  5. **预览截断提示**（§54.4）：`net body <big> --full` 的 `previewTruncated` 为 true、预览仍约 10000 字符、`previewHint` 含 `--out` 与「`--full` 不会加长」；`--out` 写出的文件 sha256 等于靶场的 `served`；登录响应（小）没有 `previewHint`。
  6. **打码提示**：`net show <login>` 含 `<redacted:ecLoginPwd>`、不含真实值、有 `redactedHint`；`--reveal` 含靶场收到的真实值、没有 `redactedHint`。
  7. **`--ascii`**（§54.3）：`evaluate 'document.title' --ascii` 的标准输出全是 ASCII，解析后值等于中文标题；`TABCAP_OUTPUT_ASCII=1` 同样；页面抛中文错误时的错误信封同样。
  8. **`lastUrl`**：关掉会话唯一的标签后，`snapshot` → `no-tab`，`error.lastUrl` 是 `/s80` 的 URL，`tab list` 为空（没有被自动重开）；`navigate <lastUrl>` 后标题回来。
- 不在靶场里的【待验】：Windows PowerShell 5.1 里 `--ascii` 的实际显示（本机没有 Windows）；接管提示的文字只有单测（接管本身是 s62 / v071a）。

### s81 page-hung（P1；`04` §55；提案，待作者审，未落地）
- 靶场（拟：`test/e2e/site.ts` 的 `startHungSite`）：`/s81` 一页，两个函数：`loop()` 是 `for(;;){}`；`block()` 对 `/s81/hang` 发同步 XHR，靶场把这个请求一直挂着（测试结束时放开）。另有 `/s81/form`：一个 POST 表单的结果页（靶场记 POST 次数）。oracle：靶场的请求日志（`hits`，含 `/s81/form` 的 POST 次数）、页面自己（标题、`window.__s81` 里页面加载时写的随机数：没变说明文档没换）。
- 走法与 expected（拟 `test/e2e/v12b.e2e.test.ts`）：
  1. **自己的表达式**：`evaluate 'for(;;){}' --timeout 1500` → `timeout`，消息说明表达式被终止；紧接着 `evaluate '1+1'` 在 1 s 内回 2。
  2. **认出卡死**：页面自己进 `loop()`（`setTimeout(loop)`）后，`evaluate '1+1' --timeout 2000` → `page-busy`；`tab list` 的这一行有 `unresponsive`。
  3. **快速失败**：再来一条 `snapshot`（默认 30 s 超时）在 2 s 内回 `page-busy`。
  4. **不送进死路**：`reload` → `page-busy`，靶场日志里没有新的 `/s81` 请求；`navigate <别的 URL>` 同样。
  5. **`recover`，JS 死循环**：`recover` → `how: "terminated"`；`__s81` 的随机数没变；之后 `evaluate` 正常，`tab list` 没有 `unresponsive`。
  6. **`recover`，同步阻塞**：页面进 `block()` 后 `recover --keep-page` → `page-busy`（终止不了）；`recover` → `how: "reloaded"`、`stateLost: true`，标签 id 不变，`__s81` 变了，靶场多一次 `GET /s81`。
  7. **不重复提交**：在 `/s81/form` 的 POST 结果页上卡死后 `recover` → 靶场的 POST 次数不变（回到的是 GET）。
  8. **已经被弄坏的标签**：经调试端口对卡死的标签直接发 `Page.reload`（模拟老版本 / 别的客户端）后 `recover` → `how: "reopened"`，回答有新旧标签 id，`tab list` 只有新标签，窗口数不变。
  9. **没卡**：正常页面上 `recover` → `how: "none"`，靶场没有新请求。
- 不在靶场里的【待验】：真实安全控件卡死属于哪一种；有界面时 Chrome 的「页面无响应」对话框与本流程的相互影响（需作者本机）。

### s82 os-input（P1；`16`；Windows）
- 靶场（`test/e2e/site.ts` 的 `startOsSite`）：`/s82` 一页，不滚动：文本框「用户」、密码框「密码」、按钮「提交」，一个固定在视口 (300,150)、60×40 的色块（`--at` 用），一个同源 iframe（`/s82/frame`）里的按钮「框内」。两个文档都把收到的 `keydown` / `keyup` / `pointerdown` / `mousedown` / `mouseup` / `click` 记进顶层的 `window.__s82`：`isTrusted`、在哪个文档、落在哪个元素、`code` / `key`（密码框里的不记）、Shift、客户区坐标。oracle：`__s82`、输入框的值、`browser status` 的 `inputs`（`cdp`：守护进程发出的 CDP `Input.*` 命令数；`os`：操作系统收下的输入记录数）。页面里有 trusted 事件而 `inputs.cdp` 没动 → 只能来自操作系统。
- 走法与 expected（`test/e2e/v12c.e2e.test.ts`）。第 1、10 步所有平台都跑，第 2 步只在非 Windows 上，第 3–9 步只在 Windows 上：
  1. **互斥的参数**：`click --at`（没有 `--os`）、`click <ref> --os --trusted`、`--os` 同时给 ref 和 `--at`、`--os --dbl-click`、`type --secret`（没有 `--os`）、`type <text> --os --secret`、`--os --insert`、`--os-text --trusted`、`--delay 99999` → 都是 `usage`；`click --os`、`type --os`（什么都没给）退出码 2。页面日志为空，`inputs` 不变。
  2. **非 Windows**：`click <ref> --os`、`click --os --at`、`type --os`、`type --os-text`、`type --os --secret`、`press-key --os` → 都是 `unsupported`，`error.platform` 是本平台，`next` 提到 `--trusted`；页面日志为空、两个框是空的、`inputs` 不变；随后 `fill --secret` 照常成功（被拒的那次没占登录次数）。
  3. **`click <ref> --os`**：回答 `input: "os"`、`eventShape: "os"`、`level: 3`、`delivered.pointerdown: true`、`pointer.moves ≥ 2`、`foreground.{taken,restored}` 是布尔值；日志里恰好一次 trusted `mousedown`、一次 trusted `click`，都落在「用户」上；`document.activeElement` 是它；`inputs.cdp` 不变、`inputs.os` 变大。
  4. **`type abcXYZ19 --os --delay 30`**：`keys: 8`、`keyMode: "scan"`、`layout` 是 4 位十六进制；框里是 `abcXYZ19`；`keydown` 的 `code` 依次是 `KeyA KeyB KeyC ShiftLeft KeyX ShiftLeft KeyY ShiftLeft KeyZ Digit1 Digit9`，全是 trusted，字母键的 `shiftKey` 是前三个假、后三个真；`inputs.os` 增加 22（8 个键与 3 次 Shift，各一按一抬），`inputs.cdp` 不变。`press-key Tab --os` 后焦点在密码框。
  5. **`type --os --secret s82.password`**：`masked: true`、`value: "<secret:s82.password>"`；`evaluate` 读密码框的值得到的也是 `<secret:s82.password>`（守护进程把等于库里那个值的输出换成引用，所以这就是相等的证明）；这一步的全部输出里没有明文；不带 `--confirm` 再来一次 → `guard.login-limit`，密码框长度不变。
  6. **打不出的字符与 `--os-text`**：布局是 `0409` 时 `type "aü" --os` → `usage`，消息说第 2 个字符（U+00fc），`inputs.os` 不变，框里的字没动。`press-key Control+a --os` 后 `type "中文ü" --os-text` → `keyMode: "unicode"`、`keys: 3`，框里是 `中文ü`；再全选后 `type "😀" --os-text` → `keys: 2`（两个 UTF-16 码元），框里是 `😀`。
  7. **`click --os --at 330,170`**：`landedOn.tag` 是 `div`；日志里一次 trusted `mousedown` 落在色块上，坐标与 (330,170) 各差不超过 2。`--at 60,250`（在 iframe 里）→ `unsupported`；`--at 5000,5000` → `usage`；两次都没有新的 `mousedown`。
  8. **frame ref 与按钮**：`snapshot --frames` 取「框内」的 ref（带 frame 路径），`click <ref> --os` 的回答有 `frame`；再点「提交」。日志里的 `click` 恰好两条：frame 文档里的「框内」、顶层的「提交」，都是 trusted、`detail` 为 1。
  9. **不算人**：等 800 ms 后 `handoff status` 的 `state` 不是 `waiting`。
  10. **不留明文**（所有平台；被拒的命令也进证据包）：`net stop` 后证据包的 `events.jsonl` 与 `raw/cdp.jsonl` 里没有密码明文；只凭引用打字的那些 `cmd` 开始事件（`action: "type"`、`os: true`、没有 `text`）至少一条，`input` 都带 `secret: "s82.password"`。
- 测试自己做的一件事：在 Windows 上开头记下真实鼠标指针的位置，结尾放回去（同一台 runner 上后面的文件不能发现指针停在页面上）。
- 不在靶场里的【待验】：真实安全控件认不认 `--os`、要多大的键间隔（只能在作者那台 Windows 上）；命令中途把前台切走（端到端造不出来，只有单测 `osinput`）；输入法开着时的行为；页面缩放不是 100 % 时 `click --os` 的第一估计。

## 20.5 12-17 使用反馈的五项（12-17，P1）

### s84 request-compare（P1；`04` §58）
- 靶场（`test/e2e/site.ts` 的 `startCompareSite`）：`/s84` 一页，按钮「查询」发 `POST /s84/f/list`，JSON 体 `{"acct":"6001","from":"","to":"","page":1}`，头 `x-flow: page`，带 cookie `sid`（进页时 `set-cookie`）。服务器：`/s84/f/list` 回 200 JSON；`/s84/b/list` 一律回 403（HTML）；`/s84/f/list` 的 `from` / `to` 不是空串时回 200 但 `rows: []`。靶场记下收到的每个请求（`seen`）。oracle：靶场的 `seen` 与它的两条规则。
- 走法与 expected（`test/e2e/v13a.e2e.test.ts`）：
  1. 浏览器录一次点击，得到包 B。用 `tabcap record -o <A1> -- curl …` 发「错路径」的请求（`POST /s84/b/list`，体相同，不带 `x-flow`、不带 cookie），得到 403。curl 的其余请求头从靶场 `seen` 里页面那条请求原样抄（`user-agent`、`origin`、`referer`、`sec-*` 也默认会比，不抄就会各出一行 `different` / `only-b`）。
  2. `analyze compare A1 B`：自动配到 B 里的 `/s84/f/list`（`match.request` 是它，`why` 含方法与主机）；`differences` 恰好含 `path` 段 1（`b` 对 `f`）、`header` `x-flow`（`only-b`）、`cookie` `sid`（`only-b`）；`body` 没有差异，`same.body` 是 4；`responses.a.status` 403、`responses.b.status` 200。
  3. 再录 A2：路径对了，体里 `"from":"00","to":"00"`、`"page":"1"`（字符串）。`analyze compare A2 B --b <r>`：`body` 的 `$.from`、`$.to` 是 `different`（`a` 为 `00`、`b` 为空串），`$.page` 是 `type`（`string` 对 `number`），没有 `path` 差异。
  4. `--text` 的报告里有同样的三行；`sid` 的值不出现（`<redacted:…>`），`--reveal` 时出现。
  5. `analyze compare B B`：每个请求不与自己配对；没有候选的请求 `match: null`。
- 单测 `compare`：表单 / multipart / 一边 JSON 一边表单、重复查询参数、空串 / `null` / 缺失三分、`--all-headers`、打分的同分规则、上限 `truncated`。

### s85 header-source（P1；`04` §59；分支 `1.3-b-header-source` 已落地，待作者审）
- 靶场（`startHeaderSourceSite`）：`/s85` 一页，按钮「批量」先发 `POST /s85/batch`，响应体 `{"ok":true}`，响应头 `x-trace-no: <每次新生成的 24 位十六进制>`；页面读这个头，再发 `GET /s85/poll?traceNo=<值>` 与头 `x-trace: <值>`。另有 `/s85/redirect` 回 302，`location: /s85/landed?ticket=<16 位十六进制随机>`，落地页的脚本把 `ticket` 作为 JSON 体字段发到 `/s85/use`（落地页的 HTML 里没有这个值）。oracle：靶场发出的头值（`issued`、`tickets`）与收回的值（`polls`、`uses`）。
- 走法与 expected（`test/e2e/v13b.e2e.test.ts`）：
  1. 录一次「批量」。`analyze deps <包> --request <poll>`：查询参数 `traceNo` 与头 `x-trace` 的 `primary` 都是 `{kind:"response-header", request:<batch>, header:"x-trace-no", match:"exact"}`（`match` 见 `04` §59 的「偏离」），不是 `computed-in-page`；`--reveal` 时 poll 的 URL 里的值等于靶场的 `issued`。
  2. `analyze chain --request <poll>`：`batch` 那一步 `provides` 里有 `response-header x-trace-no`。
  3. 走一次 `/s85/redirect`：`/s85/use` 的 `ticket` 的来源是 `response-header`、`header:"location"`、`match:"embedded"`（值出现在更长的头值里）。
  4. `replay export-python` 生成的客户端对 `replay serve` 跑通，`poll` 带的值来自 `batch` 响应的头（`verify_expected.json` 里两个参数的 `derived` 是 `{from:<batch>, as:"text", header:"x-trace-no"}`；回放服务器每次给的值与录制相同，所以用 `--order strict --order-include /s85/batch,/s85/poll` 的报告为零差异作判据：`ok`、`changed` 为空）。
- 单测 `deps`（`_deps.ts` 的 HEADER 合成包）：噪声表里的头不当来源（`server`、`content-security-policy`）；头与体同值时 `primary` 是头、两者都在；回声规则；`set-cookie` 仍是自己的种类；`Bearer ` 前缀；`location` 里的值（`embedded`）；畸形的头值跳过；`chain` 的 `provides`、`--write-findings` 的 `header:<名字>` 证据与分级。单测 `replay-chain`：`derived` 带 `header`，`location` 里的值用头值里的前后文；对 `replay serve` 跑 `verify()`。

### s86 dynamic-scripts（P1；`04` §60；分支 `1.3-c-scripts` 已落地，待作者审）
- 靶场（`startScriptsSite`）：`/s86` 一页，外链脚本 `/s86/outer.js`。外层脚本把一段每次请求都不同的内层源码（含标记串 `S86_INNER_<nonce>` 与一个留在 `window` 上的函数）用 `eval` 跑一次，再用 `new Function` 跑第二段（标记 `S86_FN_<nonce>`，跑完不留引用），第三段带 `//# sourceURL=s86-named.js`。页面另有一个内联脚本、一个 worker（`/s86/worker.js`，里面也 `eval` 一段），以及按钮「反调试」：循环 200 次 `debugger;` 并把耗时写到页面上。靶场记下每次发出的三段内层源码（`inner`）。oracle：靶场的 `inner` 与各静态脚本的字节。
- 走法与 expected（`test/e2e/v13c.e2e.test.ts`）：
  1. `net start` → `scripts start` → `navigate /s86` → `scripts list --dynamic`：有三条页面里的动态脚本，其中一条 `url` 是 `s86-named.js`；`parsedBy.url` 指向 `/s86/outer.js`；worker 里的那段 `context` 是 `worker`。
  2. `scripts save --out <目录>`：`mode: "recorded"`；三段动态脚本的文件内容与靶场的 `inner` 逐字节相同；`outer.js`、`worker.js`、内联脚本都在；`index.json` 的 `sha256` 与文件一致；没有 tabcap 自己的脚本（`index.json` 里没有 `context: "isolated"` 的行）。
  3. 点「反调试」：页面写出耗时（循环跑完了，没有停住）；`evaluate` 仍然能用。
  4. `status` 的 `instrumentation` 含 `debugger`；`scripts stop` 后不含；再点「反调试」仍然跑完。
  5. 一次性模式：新标签进 `/s86`，不开 `scripts start`，`scripts save --out <目录2>`：`mode: "snapshot"`；留在 `window` 上的那段（`S86_INNER_`）在；`S86_FN_` 那段在不在不作断言（可能已被回收）；回答有那句说明。命令结束后 `status` 不含 `debugger`。
  6. trace 与 scripts 同开：`trace start` → `scripts start` → `scripts stop` 后 `trace status` 仍是 `on`，signal 事件照常；反过来 `trace stop` 后 `scripts list` 仍在长。
  7. `net stop` 后证据包里 `script` 事件的 `blob` 都读得到，`sha256` 对得上。
- 不在靶场里的【待验】：真实站点上的体量与反调试；`debugger;` 在 `setSkipAllPauses` 下的耗时差（本场景量一次写进 NOTES，不作断言）。
- 实现时的细节（1.3-C）：靶场的 worker 用自己的 nonce（`workers`，与 outer.js 的请求先后无关）；`new Function` 的 oracle 是 ECMA-262 CreateDynamicFunction 的源码文本外加 V8 的一对括号（`fnSource`，spike 实测）；页面另有按钮「读信号」（读 `navigator.userAgent`），给第 6 步看 trace 仍在记。第 2 步加了一条：tabcap 自己的 `evaluate`（标记 `S86_TABCAP_EVAL`）不在文件里。第 7 步：三段动态脚本的 `nav` 与 `/s86/outer.js` 请求的 `nav` 相同（同一 scriptId 在后来的 `scripts start` 里会再记一次，按 scriptId 去重后为 3）。第 6 步之后再开 `scripts start` 时，当前文档还活着的脚本会再记一行（新的记录窗口）。
- 耗时【实测，1.3-C，不作断言】：200 次 `debugger;` 循环，不开 0–0.1 ms；只开 scripts（`setSkipAllPauses`）0–0.1 ms；trace + scripts（tracer 每次暂停都 resume）约 22–30 ms；trace 停后只剩 scripts 0–0.1 ms。

### s87 host-budget（P1；`04` §61）
- 靶场（`startBudgetSite`）：`/s87` 一页，按钮「取页」发 `POST /s87/api/list`，另有 `/s87/api/other`、静态图片 `/s87/a.png`，以及每 300 ms 自动发一次 `/s87/api/list` 的页面 `/s87/auto`。靶场数每条路径收到的请求数（`hits`）。测试在自己的 `TABCAP_HOME` 的 `config.json` 里写 `budgets: [{name:"s87-list", host:<靶场主机>, path:"/s87/api/list", limit:3, windowS:60, minIntervalMs:0}]`。oracle：靶场的 `hits`。
- 走法与 expected（`test/e2e/v13d.e2e.test.ts`）：
  1. 录制中 `fetch` 匹配的 URL 三次：回答的 `budget.remaining` 依次是 2、1、0；`fetch /s87/api/other` 的回答没有 `budget`；图片不计（预算带 path，图片本来就不匹配；类型过滤由单测 `budgets` 用只配主机的预算验证）。测试配置另写 `fetch.minIntervalMs: 0`，好让 1–4 步都落在 60 s 窗口里。
  2. 第四次 `fetch`：`guard.budget`，`error.until` 在 60 s 之内，靶场的 `hits` 仍是 3（什么都没发）。
  3. 此时 `click 取页`：`guard.budget`，`hits` 仍是 3；`snapshot` 照常。`navigate` 到 `/s87/api/list`：拒绝；`navigate` 到 `/s87/api/other`：标签不在受限状态之外的规则不拦它（主机匹配但路径不匹配的 `navigate` 放行）。
  4. `status` 有 `budgets`，`s87-list` 的 `used` 是 3；重启守护进程后仍是 3。
  5. 页面自己冲过头：把 `limit` 改成 100 清掉拒绝后再改回 3，进 `/s87/auto` 等 1.5 s：证据包里有 `decision: "over"` 的 `guard` 事件，`used` 大于 3。
  6. 没在录制时 `navigate /s87`：回答有 `budgetNote`。
  7. `config.json` 里 `budgets` 写错（缺 `name`、`limit: 0`）→ 相关命令 `bad-input`，说哪一项。
- 单测 `budgets`（假时钟）：滑动窗口的 `until`、`*.host` 与 `**` 的匹配、多个预算同时匹配、`minIntervalMs` 与 `fetch.minIntervalMs` 取大、与 `pool.budget` 并存。

### s88 paired-samples（P1；`04` §62）
- 靶场（`startSamplesSite`）：`/s88/` 第一次访问（没有 cookie `s88t`）回 412 的挑战页，带 `set-cookie: s88s=<服务器值>`、内联一段每次不同的 `<meta content>`，外链 `/s88/outer.js`（每次不同的内容）；外层脚本 `eval` 一段内层代码，内层代码按一个固定的、靶场也会算的函数从 `meta` 与 `s88s` 算出 `s88t` 写进 `document.cookie`，然后 `location.reload()`；带着正确 `s88t` 的请求回 200。靶场记下每轮的 `{meta, outer, inner, s88s, expectedT}`。算法是测试专用的玩具函数，不对应任何真实防护。oracle：靶场的每轮记录。
- 走法与 expected（`test/e2e/v13e.e2e.test.ts`）：
  1. 录三轮（三个会话各一次录制，`scripts start` 在 `navigate` 之前）。`bundle export samples <三个包> --cookie s88t,s88s --out <目录>`：`rounds: 3`；每轮的 `challenge.html` 与靶场发出的 412 页逐字节相同，`scripts/` 里有当轮的 `outer.js` 与内层代码，`cookies.json` 的 `s88t.value` 等于靶场的 `expectedT`、`source.kind` 是 `script`，`s88s` 的 `source.kind` 是 `set-cookie`；`meta.json` 里挑战后的状态码是 200。
  2. 命令的回答里没有任何 cookie 值（只有名字、长度、sha256）。
  3. 不开 `scripts start` 录一轮：`dynamicScripts: "not-recorded"`，挑战页与 cookie 都在；外层脚本要么逐字节相同，要么那一行 `file: null`、`bodyMissing: "navigated"`（页面立刻重载时录制偶尔拿不到它的正文【实测：约 8 轮 1 次】，见 `04` §62.1）。第 1 步开着 `scripts start`，外层脚本每轮都在（正文缺失时取自 `script` 事件）。
  - 录制说明（12-18）：开着 `scripts start` 的三轮里，`scripts stop` 回答 `gone` 大于 0 的那次录制作废重录（最多 3 次），预期按实际用上的那几轮在靶场里的记录对；预期本身没有变。
  4. `--cookie nosuch` → `rounds: 0` 与 `note`；`--out` 指向非空目录 → `conflict`。
  5. `tabcap guide paired-samples` 列出的命令都能被命令表解析（`guides` 单测已有的检查）。

## 21. 场景索引

10-21 建。场景编号 → 实现它的 `test/e2e/site.ts` 站点函数与主要路由 → 跑它的 e2e 文件。e2e 与单测两列是 grep 出来的：在 `test/e2e/*.e2e.test.ts`、`test/unit/*.ts` 里搜编号（前后不接字母数字，如 `s07`、`/s22/`、`S40_`），列出提到它的文件（省略目录与 `.e2e.test.ts` / `.test.ts` 后缀）；没有文件写编号的三个场景按路由搜（标「按路由」）。单测 `test/unit/scenario-index.test.ts` 读这张表：每个 `### sNN` 都要有一行，状态不是「未落地」「仅对照靶场」的，编号必须能在 `site.ts` 或某个测试文件里搜到；「未落地」的在 `site.ts` 里搜不到（落地了就要回来改表）；「仅对照靶场」的在 `docs/compare/range.ts` 里搜得到。

状态：**已落地** = `site.ts` 有这个场景的路由并有 e2e；**近似** = `site.ts` 里是等价页（注释写 `sNN-like`），路径、端口或数据与本文的描述不完全一样；**仅单测** = 没有靶场路由，只在单测里用合成包覆盖；**仅对照靶场** = 只在 `docs/compare/range.ts` 里有；**未落地** = 没有路由，也没有测试。

| 编号 | 名称 | 状态 | `site.ts` 站点与路由 | e2e（提到编号的文件） | 单测（提到编号的文件） |
|---|---|---|---|---|---|
| s01 | plain-json | 近似 | `startSite`：`/` 的列表 XHR `/api/items` | v03b | — |
| s02 | multipage-nav-race | 近似 | `startSite`：点击里 `POST /api/before-leave` 后立刻跳 `/two` | v03b | _fixtures、deps |
| s03 | spa-routes | 未落地 | — | — | — |
| s04 | encodings | 仅单测 | —（`test/unit/find.test.ts` 用合成包覆盖 12 条通道） | —（v04h 只在注释里引用 s04 的解码链写法） | embedded、find |
| s05 | encrypted | 仅单测 | —（`test/unit/find.test.ts` 的 s05-like 合成包） | — | find |
| s06 | diff-params | 近似 | `startSearchSite`：`/s06`、`/api/search` | v03b、v04a、v04j、v06c、v06g、v06h | deps、diff、har-mitmproxy、recon、shape |
| s07 | token-chain | 近似 | `startGuardSite`：`/s07/login`、`/api/login`、`/api/data` | v03a、v03c、v03e、v04a、v04j、v05c、v06a、v06c、v06e、v06f、v06h、v06r、v07b | _deps、har-mitmproxy、liveredact、session-export、state |
| s08 | popup-login | 未落地 | — | — | — |
| s09 | cross-origin-iframe | 未落地 | —（跨源 iframe 的挂接由 s22 覆盖） | — | — |
| s10 | service-worker | 未落地 | — | — | — |
| s11 | websocket | 近似 | `startLabSite`：`/ws-page`、`/ws` | v02（按路由 `/ws-page`） | — |
| s12 | big-and-binary | 未落地 | — | — | — |
| s13 | redirect-304-204 | 未落地 | —（POST 跟 302 由 s49 覆盖） | — | — |
| s14 | human-recorder | 未落地 | —（P2；人接管识别见 s62） | — | — |
| s15 | verify-wall | 近似 | `startGuardSite`：`/s15/`、`/api/limited`、`/api/verified` | v03a、v03e、v04j、v07b | daemon-helpers、flake-s15、guard、hooks |
| s16 | session-expiry | 未落地 | —（P2） | — | — |
| s17 | popup-focus | 已落地 | `startFieldSite`：`/popup`、`/popup-target` | v02d | front |
| s18 | vue-rerender-stale-ref | 已落地 | `startFieldSite`：`/rerender` | v02d | stale-find |
| s19 | custom-checkbox | 已落地 | `startFieldSite`：`/checkbox` | v02d | stale-find |
| s20 | port-scan-noise | 已落地 | `startFieldSite`：`/noise` | v02d、v05c | netquery |
| s21 | aes-json | 仅对照靶场 | 不在 `site.ts`；`docs/compare/range.ts` 为 `12` 的对照跑实现了 `/s21`、`/api/key`、`/api/secret`，不进测试 | — | — |
| s22 | frames | 已落地 | `startFrameSite`：`/s22`、`/s22/{menu,main,form,table,modal,search}` | v04i、v05f、v06d | frames、overlay |
| s40 | locale-numbers | 已落地 | `startLocaleSite`：`/s40`、`/api/rows` | v04c、v05f | normalize、where |
| s41 | embedded-state | 已落地 | `startEmbeddedSite`：`/s41` | v04h | embedded |
| s42 | decode-plugins | 已落地 | `startDecodeSite`：`/s42`、`/s42/api/{token,items,order}` | v06b、v06c | _decode、decode-plugins、decode-python、decode-views、fixtures-export、observe06l、plugin-init、replay-chain、replay-rules、shape |
| s46 | input-fidelity | 已落地 | `startProbeSite`：`/probe`、`/report` | v03e | eventshape、input-fidelity |
| s47 | hidden-controls | 已落地 | `startDaemonFixSite`：`/s47` | v06d | — |
| s48 | click-effects | 已落地 | `startDaemonFixSite`：`/s48`、`/s48/next`、`/s48/ping` | v06d | — |
| s49 | post-redirect | 已落地 | `startDaemonFixSite`：`/s49`、`/s49/submit`、`/s49/done`、`/s49/api`、`/s49/api/done` | v06d | post-redirect |
| s50 | image-captcha | 已落地 | `startDaemonFixSite`：`/s50`、`/s50/plain`、`/s50/captcha.png` | v06d | — |
| s51 | account-contexts | 已落地 | `startPoolSite`：`/pool/set`、`/pool/me` | v06d（按路由 `/pool/me`） | — |
| s52 | frame-dates | 已落地 | `startDaemonFixSite`：`/s52`、`/s52/frame` | v06d | — |
| s53 | token-bearer | 已落地 | `startTokenSite`：`/s53/`、`/api/s53/token`、`/api/s53/me` | v04a | _deps |
| s54 | big-script | 已落地 | `startBodiesSite`：`/s54`、`/s54/{big.js,site.css,logo.png,api}` | v06i | bodies06i |
| s55 | site-stop | 已落地 | `startBodiesSite`：`/s55`、`/s55/api` | v06i | — |
| s56 | click-landing | 已落地 | `startClickTargetSite`：`/s56` | v06j | ci-flakes |
| s59 | in-page-decode | 已落地 | `startInPageDecodeSite`：`/s59`、`/s59/worker.js` | v06l | observe06l |
| s60 | fetch-credentials | 已落地 | `startCredSite`：`/s60`、`/s60/api/{wild,double,private,login,me}` | v06p | fetch06a、session-export |
| s62 | human-takeover | 已落地 | `startTakeoverSite`：`/s62`、`/s62/ping` | v071a | takeover071a |
| s63 | overlay-wrapper | 已落地 | `startOverlaySite`：`/ov/wrapped`（反例 `/ov/shell`） | v03d（按路由 `/ov/wrapped`） | — |
| s64 | list-end | 已落地 | `startHandoffSite`：`/s64`、`/s64/api` | v075a | — |
| s65 | login-done | 已落地 | `startHandoffSite`：`/s65/login`、`/s65/done`、`/s65/home` | v075b | handoffwait075b |
| s66 | webdriver | 已落地 | `startWebdriverSite`：`/s66`、`/s66/frame`、`/s66/report` | v076a | — |
| s67 | passive | 已落地 | `startProtectionSite`：`/s67/{datadome,akamai,recaptcha,none}` | v08a | — |
| s68 | page | 已落地 | `startProtectionSite`：`/s68`、`/s68/stub.js`、`/s68/getter-ran` | v08a | — |
| s69 | trace | 已落地 | `startProtectionSite`：`/s69` | v08a | — |
| s70 | challenge | 已落地 | `startProtectionSite`：`/s70/cf`、`/s70/jsl` | v08a | — |
| s71 | chrome-args | 已落地 | `startChromeArgsSite`：`/s71`、`/s71/report` | v081a | — |
| s72 | nav-status | 已落地 | `startNavStatusSite`：`/s72/{ok,missing,boom,partial,moved,away,js,empty,forge}`（其余 `/s72/` 路径 404） | v09a | nav-status |
| s73 | permissions | 已落地 | `startPermissionSite`：`/s73`、`/s73/geo` | v09b | permission |
| s74 | sse-stream | 已落地 | `startStreamSite`：`/s74`、`/s74/{sse,cut,ndjson,es,json,other}` | v09c | recorder09c、sse09c |
| s75 | downloads | 已落地 | `startDownloadSite`：`/s75`、`/s75/{file,plain,big,nav}` | v09d | browser-downloads09d、downloads09d |
| s76 | client-order | 已落地 | `startClientSite`：https 源 `/s76/{login,list,item,static.js}`，http 源 `/s76/plain` | v09e | replay-order |
| s77 | tab-adopt | 已落地 | `startAdoptSite`：`/s77`、`/s77/before`、`/s77/api` | v10a | — |
| s78 | tab-visibility | 已落地 | `startVisibilitySite`：`/s78/{a,b,self,c,poll,api,ping}` | v11a | tab-drift52 |
| s79 | ui-library-patterns | 已落地 | `startPageOpsSite`：`/s79`、`/s79/api/{list,slow,longpoll}`；解码插件 `test/e2e/plugins/b64-decode` | v11b | page-ops53, fetch-like53 |
| s80 | gaps-small | 已落地 | `startGapsSite`：`/s80`、`/s80/big`、`/s80/login` | v12a | gaps54 |
| s81 | page-hung | 未落地 | —（提案，`04` §55 待作者审） | — | — |
| s82 | os-input | 已落地 | `startOsSite`：`/s82`、`/s82/frame` | v12c | osinput |
| s84 | request-compare | 已落地 | `startCompareSite`：`/s84`、`/s84/f/list`、`/s84/b/list` | v13a | compare |
| s85 | header-source | 已落地 | `startHeaderSourceSite`：`/s85`、`/s85/batch`、`/s85/poll`、`/s85/redirect`、`/s85/landed`、`/s85/use` | v13b | deps、replay-chain |
| s86 | dynamic-scripts | 已落地 | `startScriptsSite`：`/s86`、`/s86/outer.js`、`/s86/worker.js` | v13c | scripts |
| s87 | host-budget | 已落地 | `startBudgetSite`：`/s87`、`/s87/{auto,a.png}`、`/s87/api/{list,other}` | v13d | budgets |
| s88 | paired-samples | 已落地 | `startSamplesSite`：`/s88/`、`/s88/outer.js`、`/s88/api` | v13e | samples |

空号：
- s23–s39、s43–s45：`09` §12 的规划编号，本文不用（0.6-D 起本文从 s47 编，见 §7）。其中 s24 / s36 / s45 的遮挡页在 `site.ts` 的 `startOverlaySite`（`/ov/*`，0.3-D）里，按 `09` 的编号写在注释里，不是本文的场景。
- s57、s58：`09` §12 的规划编号（10-21 由 `09` 原来的 s41 chart-instance、s42 report-viewer 改号而来，那两个号与本文已落地的 s41、s42 撞了）。
- s61：没有用过（docs、NOTES、代码里都搜不到）。
- s83：留给本地分支 `1.2-b-page-busy` 上的提案（`04` §57 `tabcap query`，未推送）；`04` 的 §57 同样留空。
- s89 起：未分配。
