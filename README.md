# 辅助器具服务站

供基层服务站办理器具适配与借用。受理人员登记申请，评估人员录入尺寸和承载需求，库管检查设备，工作人员可以用一笔预约同时锁定器具与试配时段。试配完成后登记交接回单。归还后的器具需通过检查才能再次预约。已发出停用通知的器具在退回后留在维修区，主管解除通知后还需由库管复检。

厂家跨站批次通知由区域值班台统一办理：一份通知可以分多次增补序列号，各站主管分别签收和清点。通知一经生效，匹配设备的新预约与交接立即受限，不必等待任一站完成清点。

## 运行

需要 Node.js 22 或更高版本。构建环境用锁文件安装依赖，执行 `npm run build` 后以 `npm start` 启动服务。服务默认只监听 `127.0.0.1:8080`。

- `STATION_STAFF_FILE` 指向部署者提供的 JSON 数组。每项有 `id`、`station`、`role` 和 `token`；同站编号唯一，令牌由部署者安全生成和保管。角色为 `intake`、`assessor`、`stock`、`dispatch`、`supervisor`、`regional`。`regional` 为区域值班角色，其 `station` 取部署约定的区域台标识；通知记录跨服务站共享，不按站点隔离。
- `STATION_JOURNAL` 指向站点数据文件，默认 `var/station.json`。将文件放在服务账户独占的本地磁盘上。一个数据文件由一个进程持有，运维时应使用一致的文件路径。
- 除 `GET /health` 外，各路径要求 `Authorization: Bearer …`。令牌绑定站点和角色，业务记录按站点隔离；区域值班台只办理批次通知，不能办理站点业务。

## 操作

所有写入使用 `POST /commands/<操作名>` 和 JSON 请求体。每个请求携带客户端生成的 `requestId`。同一工作人员以相同编号重试同一请求时收到原回执。带版本号的操作必须使用当前记录版本，冲突时重新读取业务记录。时间统一使用含毫秒的 UTC ISO 格式。创建申请和器具时的内部编号与实际交接回单编号可以分别管理。

| 业务 | 操作 | 主要字段 |
| --- | --- | --- |
| 受理申请 | `openCase` | `id`、`applicant`（`reference`、`contactChannel`、`district`）、`requestedKind`、`priority`、`targetAt` |
| 记录评估 | `assess` | `caseId`、`caseVersion`、`profile`（`kind`、`minWidthMm`、`maxWidthMm`、`loadKg`、`requiredFeatures`）、`evidence` |
| 登记与检查 | `registerAsset`、`inspect` | 登记时提供 `id`、`serial`、`kind`、`widthMm`、`loadKg`、`features`。检查时提供 `assetId`、`assetVersion`、`passed`、`note`。 |
| 开放时段 | `addSlot` | `id`、`specialist`、`kinds`、`startsAt`、`endsAt` |
| 办理预约 | `reserve` | 申请、器具和时段的编号及版本，即 `caseId`、`caseVersion`、`assetId`、`assetVersion`、`slotId`、`slotVersion`。 |
| 试配和交接 | `fit`、`handover` | 试配记录结果 `satisfactory` 和依据 `evidence`；交接记录 `serial`、`dueAt` 和 `receipt`。两者均携带申请编号和版本。 |
| 归还和清点 | `acceptReturn`、`clearReturn` | 归还核对 `serial`，登记 `receipt` 和 `condition`。清点填写 `passed` 和 `note`。 |
| 单件停用和解除 | `withdrawAsset`、`clearWithdrawal` | `assetId`、`assetVersion`、`notice`、`reason` |
| 批次通知 | `openNotice`、`supplementNotice`、`releaseNoticeEntries` | 区域值班使用。开通填 `id`、厂家通知号 `notice`、`reason` 与首批 `serials`；增补填 `noticeId`、`noticeVersion`、`supplementId` 和追加 `serials`；解除填 `noticeId`、`noticeVersion` 与本次撤下的 `serials`。 |
| 站点签收与清点 | `acknowledgeNotice`、`recordStocktake` | 主管使用。签收填 `noticeId` 和 `supplementSeq`；清点填 `noticeId`、`supplementSeq` 与 `findings`（每项含 `serial`、`disposition`、`note`）。 |
| 修改、转介和释放 | `correctCase`、`redirect`、`release`、`expire`、`cancelFitting` | 携带申请编号和版本。修改填新截止时间、优先级、联系渠道和原因。转介填接收站与原因。取消与释放记录原因。 |

器具类别为 `walker`、`wheelchair`、`bathing-chair`，优先级为 `routine` 和 `urgent`。本服务保存工作人员提交的适配参数，具体参数由站点人员确定。

### 批次通知的限制与清点规则

- 通知开通或增补生效时立即调和实物记录：仓内或维修中的匹配器具进入隔离（`maintenance` 并挂接通知限制）；已预约但未试配的申请回到 `assessed` 并释放时段；已试配待发放的申请同样回到可继续安排的状态，原试配结果保留在申请的历史试配记录中，换设备后须重新取得该设备的有效试配；已交付设备进入追收，当前借用与回单继续有效。
- 一件设备可同时命中多份通知，限制按通知条目叠加。解除某份通知的部分条目只撤下对应限制；实物仍在家庭手中、仍受其他通知约束或解除后尚未复检的设备都不能重新预约。复检通过后设备才回到可预约库存。
- 清点处置分为 `isolated-in-station`（站内隔离）、`awaiting-delivery`（试配后等待发放）、`with-family`（已发给家庭）、`returned-awaiting-check`（退回待检查）。清点必须与服务内实物记录一致；迟到的旧清点单若与较新的追收或检查判定冲突会被拒绝，不会冲掉新判定。
- 一次只签收当前已看到的增补内容（`supplementSeq` 从 0 起），签收记录保留当时覆盖的序列号，增补后仍可看出每次签收覆盖范围。增补期间补登的漏登设备会自动纳入所有仍有效、尚未解除的适用范围。
- 全部条目解除后通知关闭；已关闭通知不再约束之后登记的设备。停用、回收和复检一律以服务中可查询的实物记录为准，部分撤下时仍可据剩余限制验证设备为何继续受限。

## 查询与检查

`/desk` 按角色给出待办，主管待办额外包含 `noticeTasks`（待签收、待清点、追收中、可安排复检的通知任务）。`/cases/<id>` 查看申请，`/cases/<id>/plans` 查看适配候选，`/schedule/preview` 用当前库存与时段生成排班预览。预览不占用资源，预约通过写入命令确认。`/stock` 和 `/stock/capacity` 查看器具状态及数量，库存条目带 `noticeRestrictions` 标识生效中的通知和单件停用。`/calendar?from=…&until=…` 查看时段，`/exceptions` 查看逾期与待检查记录。`/custody` 按回单追踪交接和归还，并以 `inRecovery`、`noticeRestrictions` 标出追收中的设备；`/custody/receipts/<id>` 按编号查询。主管可回查申请或器具记录，以及 `/reports/activity?from=…&until=…` 的办理变化。

`GET /notices` 为批次通知核对台：区域值班返回全部通知、各站汇总（已签收条目、未找回的追收件、可安排复检数）和尚无实物记录的 `unmatchedSerials`；主管只返回本站持有的实物对应条目，含每条的最新清点处置与签收时间。报表区间左闭右开，当前待办按当前已提交数据计算。

执行 `npm test` 检查业务边界及冲突处理。完成构建后，`npm run accept` 使用临时站点数据走一遍 HTTP 流程，核对预约、停用、退回、跨站批次通知以及关停重开后的回执。
