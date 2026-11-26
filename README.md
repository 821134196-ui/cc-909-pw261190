# Adaptive Join Switch Lab

一个无外部依赖的纯前端实验页：本地引擎先按估算统计选择 **Broadcast Hash Join**，当构建端真实内存占用超过可控预算时，在检查点 fence 到 **Partitioned Hash Join**。

页面会确定性复现切换瞬间的竞态：

- `S0/S1`：已收到 ACK，形成有效检查点前缀；
- `S2`：本地执行完成、结果已发出，但 ACK 丢失；
- `S3`：仍在运行，只有部分结果可能已到 Sink；
- Fence 后还可能到达旧 Epoch 的迟到输出；
- 消息总线可能重投同一条结果。

## 运行

```bash
npm start
# 打开 http://localhost:4173
```

也可以用任意静态服务器托管当前目录，例如 `python3 -m http.server 4173`。

## 测试

```bash
npm test
```

测试使用 Node 内置 test runner，覆盖：

- 参考 Join 与校验和；
- 均衡/热点/极端热点样例的倾斜差异；
- 预算触发与不触发切换两条路径；
- Epoch fence 拒绝迟到写入；
- 稳定结果键抑制重复；
- 已 ACK 前缀不会在 Epoch 2 重算；
- 关闭故障注入后仍可核对通过。

## 有效性与防重复协议

### 1. 稳定结果身份

结果键由输入行的稳定身份决定，不包含 Epoch：

```text
result_key = H(build_row_id, probe_row_id)
```

页面中直接使用可读唯一键 `Bxxx::Pxxx`，并额外显示 32-bit FNV `result_id`。如果输入行没有稳定 ID，应使用 `(source_split, position, match_ordinal)` 等可重放身份。

### 2. Epoch fence

切换时将 Sink 的接受 Epoch 从 1 提升到 2：

```text
if record.epoch < sink.fence_epoch:
    reject STALE_EPOCH
```

因此 Fence 后到达的 Epoch 1 僵尸任务输出会被拒绝。

### 3. 只承认持久化检查点

“任务完成”或“已经 emit”不等于“输出可恢复”。只有收到 ACK/写入检查点的 `S0/S1` 是权威有效前缀，可以跳过。`S2` 与 `S3` 中已经到达幂等 Sink 的副本只是待定记录，Epoch 2 会重算 `S2–S7`；相同 `result_key` 不会产生第二行。

### 4. 精确核对

`src/engine.js` 中的参考 Join 独立生成规范结果集合。最终核对：

- 期望键集合与 Sink 唯一键集合完全相等；
- `missing = 0`、`extra = 0`；
- 数量一致；
- 排序键的 FNV 校验和一致。

页面同时计算“朴素追加 Sink”的反事实行数，用来说明没有唯一键和 Fence 时会多出多少行。

## 代码结构

```text
index.html        页面骨架与控制项
src/styles.css    响应式布局、浅色/深色主题、图表状态样式
src/engine.js     确定性数据、内存模型、Join、切换与对账模拟
src/app.js        阶段渲染、账本、图表、提示和交互
test/engine.test.js
server.js         无依赖本地静态服务器
```

所有样例数据均在浏览器/Node 中确定性生成，没有网络请求。
