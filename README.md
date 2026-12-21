# dsh-connect-tokenhub

把腾讯云 [TokenHub](https://tokenhub.tencentmaas.com)（大模型服务平台）接入 DeepSeek Harness：
模型目录走 OpenAI 兼容的 `GET /v1/models` 并接入 DSH 模型选择器；免费模型与免费额度有两条数据
来源——官方「新人免费体验包」规则（不需要额外凭据），以及配置腾讯云
`SecretId`/`SecretKey` 后从 `DescribeModelList` / `DescribeModelEndpointList` 读到的平台规则与
当前账号的真实余量。

插件本身不代理、不改写计费：对话请求直接从 DSH 发往 TokenHub，消耗你自己的 Key 与额度。

## 功能

| 功能 | 说明 |
| --- | --- |
| 模型目录 | `GET https://tokenhub.tencentmaas.com/v1/models`，只把「在线且带 `context_length` + `max_output_tokens`」的条目当作对话模型接入选择器；图像/视频/3D/语音/向量模型保留在列表里但不参与对话 |
| 免费体验标注 | 没有腾讯云凭据时按官方规则标注（语言与多模态理解模型各 100 万 Tokens、1 年有效）；配置腾讯云凭据后显示 `DescribeModelList.FreeTrialInfo` 的精确数值 |
| 免费额度实测 | 对每个在线对话模型发一次 1-token 最小请求（约 14 tokens/模型）：200 = 实测可用，402/401008 = 免费额度已耗尽，402/401007 = 未开通。API 自动领取的账号没有余量接口，实测状态是唯一可靠的逐模型判定；控制台激活过「在线推理」服务的账号额外显示 ChargeDetail 真实余量 |
| 连通性测试 | 设置页选一个在线对话模型，通过 `ctx.llm.stream` 真实发一条「请只回复两个字母：OK」，返回耗时与 token 用量 |
| Agent 工具 | `tokenhub_list_models`：在会话里按 `all / chat / free-trial / free-available` 筛选并查询 |
| 额度耗尽自动降级 | 当前模型免费额度耗尽（402 / 免费额度已用尽）且该条回复尚未输出任何内容时，自动切换备用模型继续并在回复开头注明；同品牌优先或任意有额度模型两种模式可选，切换后自动刷新额度。默认开启「同品牌优先」，设置页可改或关闭 |
| 状态广播 | 目录刷新后重建 adapter profile 并发 `llm/models-updated`，模型选择器无需重启即可更新 |
| 侧栏面板开关 | 设置页可开/关的侧边栏入口：开启后左侧栏面板列表出现「TokenHub」行，点开是带「返回会话」按钮的全屏设置页；开关状态持久保存，刷新页面或重启 DSH 后自动恢复 |

## 安装

DSH `0.3.0-rc.1` 及以上（`<0.4.0-0`）。安装后需要重启对应的 DSH 进程：

```sh
dsh plugin --profile desktop add <本目录路径>
```

配置入口在**设置面板左侧导航的「TokenHub」**。

## 配置

凭据一律保存在 DSH 凭据库（`ctx.credentials`），不写入插件配置文件：

| 凭据引用 | 必填 | 用途 |
| --- | --- | --- |
| `TOKENHUB_API_KEY` | 必填 | TokenHub 控制台创建的 API Key（`sk-…`），模型目录与对话都用它 |
| `TOKENHUB_SECRET_ID` / `TOKENHUB_SECRET_KEY` | 可选 | 腾讯云子账号密钥，用于读取免费体验规则与账号余量 |
| `TOKENHUB_REGION` | 可选 | 腾讯云 API 地域，默认 `ap-guangzhou`；要与 API Key 的地域一致 |

腾讯云 API 的鉴权是本地 TC3-HMAC-SHA256 签名，`SecretKey` 只参与本机 HMAC 计算，
不进请求头、不进日志、不出现在任何错误信息里。

## 免费额度口径

- 官方规则（[新人免费体验包](https://cloud.tencent.com/document/product/1823/130053)）：
  语言模型与多模态理解模型各 100 万 Tokens、1 年有效；视频 50 积分；Hy3D 系列按模型
  100–500 积分。界面会明确标注这是「官方规则」还是「账号实测」。
- 账号余量来自每个模型「默认推理服务」的 `ChargeDetail.FreeQuota`。未领取免费包或
  只开了后付费的模型查不到 FreeQuota，界面显示「未领取 / 未开通」，这不是错误。
- 免费额度优先于后付费消耗；额度用尽且未开启后付费时服务会自动停止。

## API 路由（本机只读）

| 路由 | 方法 | 说明 |
| --- | --- | --- |
| `/plugins/dsh-connect-tokenhub/api/status` | GET | 状态、目录、额度总览 |
| `/api/key`、`/api/key/delete` | POST | 保存 / 清除 `TOKENHUB_API_KEY` |
| `/api/cloud`、`/api/cloud/delete` | POST | 保存 / 清除腾讯云凭据（可选带 `region`） |
| `/api/refresh`、`/api/quota/refresh`、`/api/probe` | POST | 重新拉取模型目录 / 免费额度 / 实测全部对话模型（约 14 tokens/模型） |
| `/api/test` | POST | 真实发一条测试对话（`{ "model": "hy4-flash" }`） |

所有路由带 `Cache-Control: no-store`，并只接受本机同源请求（Host/Origin 校验，
与本机 DSH 的 `127.0.0.1` 绑定一致）。

## 已知限制

- 免费体验规则的精确数值（尤其是积分类模型）以控制台领取时为准，`DescribeModelList`
  未返回 `FreeTrialInfo` 的模型按官方文档的通用规则标注。
- `/v1/models` 不返回模态与计费字段，插件按「纯文本」声明模型输入；图片输入不走这条路由。
- 插件不做用量明细统计；如需账单口径，请看腾讯云控制台或 `DescribeUsageRankList`。

## 免责声明

本项目与腾讯云、TokenHub 无关联，未获其授权或认可。仅供个人学习和研究使用。
