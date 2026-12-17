# 设备借用台

老终端只处理借出和拒绝。库存不足时设备仍可排队，但 `lend` 会丢掉 `WAITLIST`，没有给借用人下一步指引。`lendFixed` 补齐了该状态，旧自助机 `kiosk` 有兜底处理。打印机保留旧协议，`forward` 的设备类型未知。

在此目录可用 Node 24 运行 `node --test test/desk.test.mjs`。测试同时记录旧行为和修复后的行为。
