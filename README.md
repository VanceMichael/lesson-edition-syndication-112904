# 联盟教案分节、校本采用、课堂发放和勘误回执

业务样本由合成记录组成，`records.json` 按收件来源分组，每条原始记录有 `id`。各组会保留晚到、部分确认或有争议的原始来件。

发布对象可为某区、校或联盟，`allow_derivative` 为是否能改编。`adoption` 中 `follow` 是继续继承联盟或片区提供的该节，`local` 使用学校签发的节，`ref` 保留它实际引用的素材。学期按 A、B、C 顺序，`assigned_lesson` 和 `distributed` 为课堂安排与实际发放；`scope` 对勘误只列受影响的素材或节。`paper` 和 `digital` 收到某版后均保留历史发放记录，纸本不支持撤回，校方可补发；数字版可换，但需有实际已替换确认。

- `authors` 包含 `id`, `group`, `role`。
- `materials` 包含 `id`, `owner`, `allowed`, `allow_derivative`。
- `sections` 包含 `id`, `code`, `version`, `active`, `author`, `ref`。
- `adoption` 包含 `id`, `school`, `section`, `mode`, `term`。
- `lessons` 包含 `id`, `adoption`, `assigned_lesson`, `mode`, `copies`, `distributed`。
- `revisions` 包含 `id`, `scope`, `kind`, `date`。
- `receipts` 包含 `id`, `lesson`, `correction`, `handling`, `copies`。

使用 Node.js 22.23.4。`npm run records` 查看资料类别和数量，`npm run records -- authors` 查看一组原始内容，`npm test` 检查记录编号及引用。

`npm run reports` 在本机 8081 端口提供回报资料。`GET /reports/E1` 读取一条 `receipts` 原始报文。`PORT` 可改监听端口。接口逐条提供原始事实，编号不存在时返回 404。

学期末日不含在学期内。素材额外列出 `topics` 时，该题材的许可限定为原件引用（`original`）或可改编（`adapt`），仍同时受 `allowed` 限制。节的 `uses` 列出实际使用的方式，未列时为原件引用。`parent` 是原节，`actual_section` 是课堂实发版，`reported` 是收件日。`replace_proposed` 表示校方提出的替换，尚未得到发放确认。
