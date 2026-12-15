# JMS Sub Converter（支持剩余流量与重置日显示的 Just My Socks 订阅转换）

一个部署在 **Cloudflare Workers** 上的零依赖单文件脚本，解决 **Just My Socks (JMS)** 官方订阅在各类代理客户端中**无法显示剩余流量与重置日期**、以及官方 `&format=clash` 默认只有 `MATCH,JMS`（缺少国内外分流）的问题。

## 为什么需要它？

- JMS 官方把「节点订阅（`getsub.php`）」和「流量统计（`getbwcounter.php`）」拆成了两个独立接口，订阅响应头里没有标准的 `Subscription-Userinfo`，导致 FlClash、Clash Verge Rev、Shadowrocket 等客户端无法显示流量条。
- JMS 官方 `&format=clash` 输出的配置仅有一条 `MATCH,JMS` 规则，如果直接导入使用，国内流量也会全部走代理并消耗 JMS 月流量。
- 本脚本运行在你自己的 Cloudflare 账号下（免费额度完全够用），**不经过任何第三方订阅转换服务器**，并发拉取节点和流量信息，自动注入标准 `Subscription-Userinfo` 响应头，并为 Mihomo/Clash 客户端补全轻量化国内外分流规则。

---

## 支持的常见代理客户端

同一条订阅链接 `https://<你的域名>/sub?token=<你的密码>` 会根据客户端 `User-Agent` 自动适配输出格式：

| 客户端类型 | 代表软件 | 自动适配模式 | 流量与重置日显示 | 说明 |
| --- | --- | --- | --- | --- |
| **Mihomo / Clash Meta 系** | FlClash、Clash Verge Rev、Mihomo Party、ClashMeta for Android | `clash`（完整分流 YAML + `.mrs` 规则集） | 支持 | 默认含故障转移、自动测速、AI 单节点锁定、Apple/Microsoft/Steam 国内下载直连、国内外分流 |
| **通用 Base64 订阅系** | Shadowrocket（小火箭）、v2rayN、v2rayNG、Karing、Hiddify、NekoBox / NekoRay、V2Box、Streisand、FoXray | `base64`（JMS 原生 Base64 节点列表） | 支持（视客户端是否渲染 `Subscription-Userinfo`） | 直接复用客户端自带的分流配置，完整支持 VLESS Reality / SS 节点 |
| **Stash / 旧版 Clash** | Stash、不支持 `.mrs` 的旧 Clash 客户端 | `clash-raw`（透传 JMS 原生 Clash YAML） | 支持 | 自动识别 `Stash` UA 或手动加 `&target=clash-raw`，避免 `.mrs` 格式不兼容 |

> 如需强制指定输出格式，可在订阅链接末尾追加：`&target=clash`、`&target=base64` 或 `&target=clash-raw`。

---

## 核心特性

- **实时剩余流量 + 下次重置倒计时**：自动按 JMS 的 `America/Los_Angeles`（含夏令时）精准换算每月重置日时间戳写入 `Subscription-Userinfo: upload=0; download=...; total=...; expire=...`。
- **上游多镜像自动容错**：同时为节点订阅和流量查询内置镜像轮询（优先 `justmysocks.net`，避免 `jmssub.net` 对 Cloudflare 节点触发 HTTP 429 限流）；若流量接口偶发超时，自动降级跳过响应头，**不影响节点正常更新**。
- **反代 + 边缘缓存 `.mrs` 二进制规则集**：9 个 MetaCubeX 官方二进制规则集（`.mrs`）通过你的 Worker 反代并边缘缓存 12 小时，国内直连不依赖 GitHub，且自动适配：
  - 绑定**自定义域名**时：`rule-providers` 自动走 `DIRECT`，并自动为你的域名添加直连规则；
  - 使用默认 **`*.workers.dev`** 时：`rule-providers` 自动走 `JMS` 代理，避免首次拉取规则集超时。
- **不覆盖客户端本地 DNS / TUN 设置**：生成的 Clash YAML 刻意省略 `dns` 和 `tun` 段，保留你在客户端里已调好的本地 DNS、Fake-IP、TUN 或 Tailscale 覆写配置。
- **零泄密设计**：所有凭据均保存在 Cloudflare Worker 的加密环境变量（Secrets）中，代码仓库不包含任何个人账号或订阅信息；访问需通过常量时间校验的 `token`，未授权请求统一返回 `404`。

---

## 快速部署（3 分钟）

### 方式一：Cloudflare 网页控制台（零命令行）

1. 登录 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Compute (Workers) → Workers & Pages** → **Create Worker**。
2. 创建完成后点击 **Edit code**，将本仓库 [`worker.js`](./worker.js) 完整粘贴进去，点击 **Deploy**。
3. 进入 Worker 的 **Settings → Variables and Secrets → Add**，添加以下 **3 个必填 Secret**：

| 变量名 | 类型 | 填写内容 |
| --- | --- | --- |
| `JMS_SERVICE` | Secret | JMS 官网订阅链接中的纯数字 `service=...` |
| `JMS_ID` | Secret | JMS 官网订阅链接中的 UUID `id=...` |
| `ACCESS_TOKEN` | Secret | 你自己生成的随机密码（建议 20 位以上字母+数字） |

4. （可选，强烈推荐）在 **Settings → Domains & Routes → Custom Domain** 绑定你自己的域名（如 `sub.example.com`），可在国内直连更新订阅。如果不绑自定义域名，使用默认 `*.workers.dev` 亦可，只需在更新订阅时保持代理开启。

### 方式二：Wrangler CLI

```bash
cp wrangler.toml.example wrangler.toml
npx wrangler deploy
npx wrangler secret put JMS_SERVICE
npx wrangler secret put JMS_ID
npx wrangler secret put ACCESS_TOKEN
```

---

## 可选环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `JMS_SUB_HOST` | 自动轮询 `justmysocks.net` 等镜像 | 手动指定优先使用的订阅上游域名 |
| `JMS_BW_HOST` | 自动轮询 `justmysocks.net` 等镜像 | 手动指定优先使用的流量接口域名 |
| `PROFILE_NAME` | `JMS` | 客户端导入时默认显示的订阅名称 |
| `CUSTOM_DIRECT` | 空 | 额外直连域名后缀，逗号分隔（例如 `ts.net,example.cn`） |
| `CUSTOM_PROXY` | 空 | 额外强制走代理的域名后缀，逗号分隔（例如 `trycloudflare.com`） |
| `DISABLE_EXPIRE` | `false` | 设为 `true` 时不输出 `expire` 字段（只显示流量进度条、不显示重置日期） |

---

## 接口说明与自检

1. **状态自检（推荐部署后先打开确认）**
   ```text
   https://<你的Worker域名>/status?token=<你的ACCESS_TOKEN>
   ```
   返回 JSON，包含节点数、已用/剩余流量（GB）、使用百分比、下次重置时间（北京时间）及响应头预览，不含任何私密凭据。

2. **客户端订阅地址**
   ```text
   https://<你的Worker域名>/sub?token=<你的ACCESS_TOKEN>
   ```
   直接导入 FlClash、Clash Verge Rev、Shadowrocket、v2rayN 等客户端即可；建议在客户端开启每 6~12 小时自动更新以定期刷新剩余流量。

---

## 安全提醒

- **切勿**将你的 `JMS_SERVICE`、`JMS_ID`、`ACCESS_TOKEN` 硬编码进代码或提交到任何公开仓库。
- **切勿**分享带有真实 `token` 的订阅链接。
- 如仅使用默认 `*.workers.dev` 域名，建议在客户端中保留一份 JMS 官方原始订阅作为备用，以防极端情况下无法通过代理更新订阅。

## License

[MIT](./LICENSE)
