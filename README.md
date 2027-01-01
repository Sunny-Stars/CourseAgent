# CourseAgent

CourseAgent 是面向 Windows x64 的命令行 Agent。项目在 Codex CLI 上加入课程网关适配、网页检索、附件处理、工具调用和答题轨迹导出。

## 项目目录

| 目录 | 用途 |
| --- | --- |
| [delivery/src](delivery/src) | TypeScript 运行逻辑、网关适配和 Rust 启动器 |
| [delivery/tests](delivery/tests) | 协议、输出校验和证据处理测试 |
| [lab/m5](lab/m5) | 浏览器、网页读取、运行环境和技能目录 |
| [overlay/codex-dev](overlay/codex-dev) | Codex 上游基线的 13 个修改或新增文件 |
| [licenses](licenses) | Codex 上游许可证和声明 |

## 源码与版本

本仓库保留项目自有代码和基于 [openai/codex 52baeae2](https://github.com/openai/codex/tree/52baeae2e1fde193e0f879f33ba5c5e39d385686) 的修改文件。完整的上游工作树在本机独立维护。检出本项目后，请参阅[开发说明](delivery/README.md)了解源文件布局和依赖。更新上游工作树中的修改后，提交前请同步核对 `overlay/`。

本地运行包、Runner、第三方依赖缓存、历史作答记录、账号配置和凭据不随仓库分发。运行说明见 [delivery/USAGE.md](delivery/USAGE.md)。技能的第三方许可见 [lab/m5/skills/licenses](lab/m5/skills/licenses)。
