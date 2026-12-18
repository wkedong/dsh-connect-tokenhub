# dsh-connect-tokenhub

把腾讯云 TokenHub 接入 DSH：模型目录来自 `/v1/models` 并接入模型选择器，标注官方免费体验
规则；配置腾讯云 `SecretId`/`SecretKey` 后可读取当前账号的真实免费额度余量，并提供连通性
测试与 `tokenhub_list_models` 查询工具。

## 使用

1. 在设置面板左侧导航打开「TokenHub」。
2. 保存 TokenHub API Key（`sk-…`，TokenHub 控制台 → API Key 管理）。保存后自动拉取模型目录，
   在线对话模型（带 `context_length` 与 `max_output_tokens` 的条目）会出现在 DSH 模型选择器里，
   提供方名称为「腾讯云 TokenHub」。
3. （可选）保存腾讯云 SecretId / SecretKey 与地域后，「模型与免费额度」表里的「账号免费额度」
   列会显示每个模型免费体验包的真实余量与到期时间；没有这两项时该列显示规则性提示，
   「免费体验」列退回官方文档的通用规则（语言/多模态理解模型各 100 万 Tokens、1 年）。
4. 「连通性测试」选择一个在线对话模型发送一条真实请求，验证 Key、地域与免费额度是否可用。

凭据保存在 DSH 凭据库，不写入任何配置文件；所有设置页请求仅接受本机同源来源。
