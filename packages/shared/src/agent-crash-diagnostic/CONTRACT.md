# Agent 进程退出诊断契约

纯函数模块：输入 Agent runtime 的退出码、信号和 stderr 尾部，输出脱敏后的
`errorName / errorCode / errorMessage / errorStack / errorFingerprint / diagnosticClass`，
以及能由退出码确定的退出原因：

- `native_out_of_memory`：Windows `0xE0000008`（系统可提交内存耗尽）。
- `native_crash`：Windows Crashpad 自行终止码 `0xFFFF7001` / `0xFFFF7002` / `0xFFFF7003`。
  只表示原生层崩溃、dump 没交给 handler，不推断内存不足。

`parseAgentProcessExitDiagnostic` 仍只把 `0xE0000008` 判为 `diagnosticClass=oom`；
`native_crash` 沿用既有的通用解析，ARMS 分类与指纹不受影响。

不做 IO、不持有状态。调用方是 desktop 稳定性上报（`desktopStabilityTelemetry.ts`）与 Host 侧
运行时意外退出提示（`docs/ui/agent-runtime-exit-notice.md`），不各自维护规则。
`redactAgentDiagnosticSecrets` 是 stderr / 错误文本的凭据遮盖规则，services 收集 stderr 与
desktop main 上报前共用；对已处理过的文本幂等。

规则与字段见 [Agent 进程崩溃 ARMS 上报](../../../../docs/monitoring/agent-process-crash-arms.md)。
