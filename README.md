# 联盟教案服务

`server.mjs` 在本机提供联盟 → 片区 → 学校的教案分节、校本采用、课堂发放和勘误回执。

```
npm start                    # 默认 127.0.0.1:8081
PORT=8080 npm start
DATA_FILE=./data/records.json PORT=8080 npm start   # 落盘，重启后保留
npm test                     # 原始记录 + 业务服务测试
```

身份用 `x-actor` 请求头（或查询参数/请求体 `actor`）。可写身份为 `lin`（联盟作者）、
`weng`（west 片区教研员）、`ye`（school-f 教师）。读取用 `GET`，登记用 `POST` + JSON。

## 数据模型（`records.json` 为初始样本）

- `groups`：`id`、`parent`、`kind`（`alliance`/`district`/`school`）、`active`。
  未在样本中列出的组别会按 `school-*` / 材料许可 / 采用关系补全，默认挂在 `west` 下。
- `authors`：`id`、`group`、`role`（`teacher`/`editor`）、`active`。
- `materials`：`id`、`owner`、`allowed`、`allow_derivative`、`topics`（按题材区分 `original`/`adapt`）、`body`。
- `sections`：`id`、`code`、`version`、`active`（起效学期）、`author`、`ref`、`uses`、
  `parent`、`school`（校本节）、`signed_by`、`pages`；`applicability` 记录教研员登记的
  年级/学期适用范围与撤回。
- `adoption`：`school`、`code` 或 `section`、`mode`（`follow`/`local`）、`term`、`grade`、
  `include`（只继承列举的节；`null` 表示整份教案）。
- `lessons`：`adoption`、`assigned_lesson`、`mode`、`copies`、`distributions`（每次实际
  发放的版本标识、日期、模式、份数、用途、是否可替换）、`switches`（换版记录）。
- `revisions`：`scope`（材料或节）、`kind`（`correction`/`withdrawal`）、`date`、`pages`。
- `receipts`：`lesson`、`corrections[]`、`handling`、`copies`、`proposed_section`、`state`。
- `assessments`：`revision`、`section`、`verdict`（`safe`/`pending`/`rejected`）。
- `reviews`、`notices`、`events` 保留联盟回执、学校已读和操作日志。

## 规则要点

- 材料许可 = `allowed` 覆盖学校所在组别 **且** 按节的题材核对 `topics`；`uses` 里写
  `adapt` 时还要求该题材允许改编。同一件材料在不同专题可以分别允许/禁止改编。
- 采用解析：`follow` 且指明 `section` 时跟着该节走（学校换版需另登记，便于说明本校
  实际用哪一版）；只给 `code` 的整份订阅领该教案当前最新、且按上课学期/年级可用的版本。
  `local` 一律用本校签发节。校本节许可暂不成立时仍留在计划里，标 `available: false` 和原因。
- 勘误按**实际引用的材料**判定影响，而不是按节标题。校本节引用了被纠错/收回的母版材料
  也要复核已发作业和允许的分发范围。
- 未来课次按**上课当天**解析版本：新节在后续学期生效不影响学期中已排的课次；已被作者
  收回的材料标为待评定，不再作为新发放。
- 学校换版不会改写已发记录；先换版再补报旧讲义时，`distributions` 追加保留旧课次，
  联盟 review 也把旧节列入。
- 替页先核对课次实际采用专题的材料许可，再按纸本/数字区分：纸本只能补发，数字版必须
  经学校确认实际替换后才算学生已拿到；`replace_proposed` 只是提议。
- 作者或教研组退出后，依赖其已收回内容的节进入待替换/待确认；本校自编且不依赖被收回
  材料的节继续可上，列在 `continuing_local_sections`。
- 联盟视角只能读修订事实（范围、日期、页号）和匿名课次汇总，看不到学校未授权正文。

## 主要接口

查询：

```
GET  /health  /groups  /authors  /terms
GET  /sections?code=PLAN-1            # 按发布范围脱敏
GET  /sections/:id                    # 含 materials、publications、pages、license
GET  /materials/:id
GET  /revisions  /revisions/:id       # 只给授权范围内的修订事实
GET  /schools/:school/plan?term=B&grade=G7&asOf=2026-11-30
GET  /schools/:school/future?from=2026-11-29&to=2027-01-31
GET  /schools/:school/lessons/:id
GET  /schools/:school/lessons/:id/replacement?section=S3
GET  /schools/:school/notices  /notices/:revision
GET  /reviews/:revision?school=school-f
GET  /alliance/overview               # 匿名汇总
GET  /alliance/coverage/:revision
GET  /events
```

登记：

```
POST /sections                          # 作者登记分节、材料引用、use 方式、发布范围
POST /sections/:id/publications         # 作者/本校教研员改发布范围
POST /sections/:id/applicability        # 教研员登记年级/学期适用或撤回
POST /materials/:id/publications        # 材料作者调整 allowed
POST /revisions                         # 勘误/收回（可带 pages）
POST /revisions/:id/assessments         # 教研员评定 safe/pending/rejected
POST /adoption                          # 整套或按节订阅、校本采用
POST /lessons                           # 学校登记课次
POST /lessons/:id/distributions         # 教务补报实际发放（纸本/数字、日期、份数、用途）
POST /lessons/:id/switch                # 换版（生成补页/待确认回执）
POST /lessons/:id/receipts              # 报补页、替换提议等回执
POST /receipts/:id/confirm              # 确认数字版实际替换完成
POST /schools/:school/lessons/:id/replacement   # 只做替页评估
POST /notices/:school/:revision/ack     # 学校确认已读
POST /authors/:id/withdraw              # 作者退出（本人需 confirm: true）
POST /groups/:id/withdraw               # 教研员登记教研组退出
```

`GET /reports/E1` 仍是原先的原始报文接口（`npm run reports`），不受本服务影响。
