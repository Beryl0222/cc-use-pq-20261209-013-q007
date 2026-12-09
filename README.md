# 流星观测夜班复核台

志愿站把相机记录带回观测站。台席需要知道哪些记录到齐、哪些时刻可按当地时段核对、哪些痕迹可能是不同站看到的同一次现象，以及现在的结论是否还能用原始字节复算。这里的地点、年月、设备、观测值和判据均为离线合成样本。跨站匹配是整理线索，不能用于天文定轨。

## 运行

使用 Node.js 22。首次开发安装锁定的编译依赖后，运行以下命令。

```sh
npm ci
npm test
npm run build
npm run acceptance
npm run accept:occlusion
```

生成三处观测站的输入流，分块读取后核对夜班观测。

```sh
work=$(mktemp -d)
npm start -- encode --entries samples/pine.json --out "$work/pine.wire"
npm start -- encode --entries samples/bluff.json --out "$work/bluff.wire"
npm start -- encode --entries samples/west.json --out "$work/west.wire"
npm start -- review --plan samples/night.json --capture "Pine=$work/pine.wire" --capture "Bluff=$work/bluff.wire" --capture "West=$work/west.wire" --chunk 1
```

- `compare` 同样接收计划和各站原件，用 `--widths 1,11,4096` 对照完整结果。
- `explain` 加 `--id Pine:3` 查看一条观测的资格判定、候选归属、原帧区间和原字节。
- `issue` 加 `--out` 指定新文件，为收齐的夜班签发可重算清单；加 `--registry history.jsonl` 时把本次公布的各区域时长追加到只增历史。
- `verify` 加 `--edition` 复算清单。内容或证据有偏差时显示原因并以退出状态 3 结束。
- 原始资料不齐仍可用 `review` 读取定位信息。缺件、缺封口或序号异常都会阻止签发。

## 分镜头遮挡与部分校正

两名值班员可能对同一物理站的不同镜头、同一时段送来互相矛盾的遮挡说明：一条写镜头已关，一条写可观测。之后的校正单只说明某条原说明在**某个镜头、某个子时段**无效，另一条仍有效。直接覆盖整条说明会让该站与旁站的共同可观测时长被算错，因此遮挡层是独立、可审计、按区间叠加的。

遮挡说明与校正单复用同一套 0x7e 定界帧：类型 6 为 `occlusion`（分镜头遮挡说明），类型 7 为 `correction`（针对某条说明的部分校正），JSON 形状见 `samples/occlusion/notes.json` 与 `samples/occlusion/corrections.json`，`encode` 可直接编码这两类条目；`intake --entries` 也可直接接收同类 JSON 数组。

```sh
work=$(mktemp -d)
npm start -- encode --entries samples/occlusion/pine-two.json --out "$work/pine2.wire"
npm start -- encode --entries samples/bluff.json --out "$work/bluff.wire"
npm start -- encode --entries samples/west.json --out "$work/west.wire"
npm start -- encode --entries samples/occlusion/notes.json --out "$work/notes.wire"
npm start -- encode --entries samples/occlusion/corrections.json --out "$work/corr.wire"

# 流式接收（--chunk 1 逐块分帧）；校正读完整并确认引用的原说明后才写入台账视图
npm start -- intake --plan samples/occlusion/night-lenses.json \
  --document "$work/notes.wire" --document "$work/corr.wire" --chunk 1 \
  --out "$work/ledger.json"

# 用已提交台账复核；也可给 review/explain/issue/verify 直接重复 --document，内部先完成 intake
npm start -- review --plan samples/occlusion/night-lenses.json \
  --capture "Pine=$work/pine2.wire" --capture "Bluff=$work/bluff.wire" --capture "West=$work/west.wire" \
  --chunk 1 --occlusion "$work/ledger.json" --out "$work/desk.json"

# 核对 Pine:3 改正前后为何可以/不能参与，并回查说明与校正单的原帧字节
npm start -- explain --plan samples/occlusion/night-lenses.json \
  --capture "Pine=$work/pine2.wire" --capture "Bluff=$work/bluff.wire" --capture "West=$work/west.wire" \
  --id Pine:3 --occlusion "$work/ledger.json"

npm start -- issue --plan samples/occlusion/night-lenses.json \
  --capture "Pine=$work/pine2.wire" --capture "Bluff=$work/bluff.wire" --capture "West=$work/west.wire" \
  --occlusion "$work/ledger.json" --out "$work/edition.json" --registry "$work/history.jsonl"
npm start -- verify --plan samples/occlusion/night-lenses.json \
  --capture "Pine=$work/pine2.wire" --capture "Bluff=$work/bluff.wire" --capture "West=$work/west.wire" \
  --edition "$work/edition.json" --occlusion "$work/ledger.json"
npm start -- history --registry "$work/history.jsonl"
npm start -- ledger --ledger "$work/ledger.json"
```

语义约束（均有 `tests/occlusion.test.ts` 与 `tests/occlusion-accept.ts` 覆盖，`npm run accept:occlusion` 跑黑盒验收）：

- **先完整、后确认、再生效**：校正帧必须通过成帧、CRC、JSON 与 schema；`intake` 在收尾时按 `target` 找到原说明，并核对物理站、镜头、子时段包含关系，可选 `targetSha256` 绑定原帧哈希。校正未读完整、目标缺失或确认不符时只登记为 `unresolved`/`rejected` 与故障，原有复核对象不被涂改。
- **部分校正不覆盖整条**：`withdraw` 只在校正声明的镜头与 `[tick,endTick)` 子时段内撤销原说明，子时段之外原说明继续有效；`replace` 可在子时段内替换说法。
- **无依据即待查**：同一镜头同一区间内“已关”与“可观测”仍冲突且无已确认校正时，判为 `occlusion_disputed`，相关观测不参与资格判定，该区间不计入有效时长。
- **共用照度报告不连坐**：两台镜头共用同一份 `sky` 照度/天气报告时，某一镜头单独关闭只挡住归属该镜头的痕迹；物理站有效区间取各镜头明确可观测区间的并集，另一镜头照常计算。
- **物理站去重**：痕迹带可选 `device` 字段归属镜头，缺省回退 open 主设备；不同镜头看到的同一流星在跨站匹配中只按物理站计数，同站多镜头竞争进入值班清单，不会被当成两个站。
- **共同统计随有效区间变化**：各站校正后的 tick 区间经时钟误差保守收缩为 UTC 区间，与设备天气/时窗口径求交，再由区域线合并只保留两个及以上不同站确实同时可见的部分。样例故事里 Pine/Bluff 的 ridge 共同时长由改正前的 9896ms 变为部分校正后的 990ms（仅 `tick 1500–2500` 子时段经两端误差收缩为 `1800000001505–1800000002495`）。
- **全程可查**：台账 JSON 保存全部原说明、校正内容、帧字节区间与 SHA-256、确认状态、改正前 `rawView`/改正后 `view` 和故障；`history.jsonl` 只增记录每次签发的清单摘要与各区域公布时长；清单把遮挡绑定摘要纳入 digest，`verify` 对台账或证据的任何偏差以退出码 3 列出原因。

## 通讯与台账

每帧用 0x7e 定界。帧体中的 0x7e、0x7d 以 0x7d 加上字节异或 0x20 表示。解转义后，帧体依次为一字节版本、一字节类型、两字节大端长度、最多 4096 字节 UTF-8 JSON，以及覆盖前述内容的大端 CRC-32。相邻帧可共享一个分界字节。区间按原始文件的字节从零算起，含起点、不含终点。CRC 检查偶然损伤，SHA-256 支持复算和原字节对照。类型 1 至 5 依次为 `open`、`sync`、`sky`、`streak` 和 `close`；类型 6、7 为遮挡 `occlusion` 说明与 `correction` 校正单，帧格式相同但不进入站设备序号流，由 `intake` 汇总为版本 1 台账。

同一站在同一夜班交一份设备记录。数据从序号 1 连续递增，设备毫秒刻度不回拨。原字节完全一致的序号重发只记一次；同号异文时对应记录不进入候选。时间校准只在有效锚点之间使用，端点有各自误差，窗口外不外推。整个误差范围必须落入计划观测时窗。合格的观测还需设备无遮挡、天气可用、像面长度足够。设备状态区间左闭右开，重叠观测状态存在分歧时进入复核。

同一区域内的不同场站按时钟范围和方向筛出候选。要标成同次观测，成员必须来自不同站、每对均能核对，且计入误差后仍满足时间门限。连带相邻、同站竞争和时间条件不确定的组进入值班清单。覆盖时间以每站测得的有效时段为基础，去除不可证实边缘和状态冲突，把两个或更多站的共同观测时段按时线合并。

遮挡说明与校正单在设备复核之后作为独立叠加层：台账先产出只含原说明的 `rawView` 与应用已确认校正的 `view`，台席核对与区域统计使用后者；任何未确认校正都不生效。公布历史（JSONL）与台账均为只增、可查的证据，不覆盖原始帧。
