---
description: "在主聊天与子代理中使用独立的 Codex 账号和 OpenAI API ACP 路由。"
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-codex-acp

[English](README.md) | 中文

## 概述

此本地插件注册 Codex 模型路由，并可注册 ACP 子代理。基础包挂载两个独立实例：`codex-acp` 使用已有 Codex 账号登录，`codex-api-acp` 使用 OpenAI API。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

<a id="use-this-package"></a>
## 使用本包

API 实例在每次操作时通过 DSH 凭据服务解析 `apiKeyEnv`。基础包使用引用名 `CODEX_API_KEY`；账号实例不配置 API Key 引用。在“设置 → 模型”中编辑 Codex API (ACP) 并填写 Key，或在启动环境中设置该引用。下次操作读取当前保存值。API 操作要求 Key 及独立的绝对路径 `codexHome`，基础包将它放在 DSH home 下。账号操作使用正常 Codex 登录目录。原生 Codex 进程可能在独立 home 中持久化 API 身份信息；该目录与 DSH 凭据存储都应保持私密。适配器依赖锁定为 `@agentclientprotocol/codex-acp@2.12.1`，工作区锁文件将其 Codex CLI 依赖解析为 `0.172.0`。默认启动器使用该依赖，升级全局 Codex CLI 不会更新此提供方。

模型和推理选项来自实时 ACP 会话。代理未报告容量时，`contextWindow` 与 `maxTokens` 提供 DSH 计量默认值。`requestTimeoutMs`、`turnTimeoutMs` 与 `disposeGraceMs` 分别约束协议等待、单轮请求和回收。模型发现创建 ACP 会话，不提交提示词。账号或 API 服务仍可能在生成时拒绝已列出的模型；即使 ACP 返回 `end_turn`，终态失败元数据也会映射为错误。

<a id="dev-note"></a>
## 开发备注

运行本包的定向 Vitest 测试，再执行 `pnpm run build:artifacts` 与 `pnpm run build:check`。真实 API 回复还需要配置 API Key。

<a id="model-experience"></a>
## 模型体验

### Codex ACP

#### What the model sees

主模型调用使用已有 WorkBuddy 适配器的 DSH 文本桥接，序列化当前对话与已注册工具 schema。模型返回文本、推理和已声明的 DSH 工具调用。每次调用启动新的只读 Codex 会话，禁用原生命令、网页、应用和插件功能，因此反复携带历史会增加请求上下文，也不共享跨请求 ACP 会话缓存。现有 Codex MCP 配置仍可能生效；只读预设与拒绝 ACP 权限请求不构成通用隔离边界。 委派调用使用提供的任务和工作目录启动原生 Codex ACP 会话，不继承父对话。`acpModel` 显式选择委派模型，空值使用原生默认模型。基础包选择已用本机账号验证的 `gpt-5.6-sol`，因为列出的模型也可能对账号不可用。`acpMode` 默认为 `read-only`，`acpPermission` 默认为 `reject`。提供方只在插件挂载时注册，卸载时回收其拥有的子进程。

#### Token effect

每次主聊天调用重新发送序列化历史和工具 schema，对话增长会增加输入上下文。ACP 未报告容量时，DSH 使用回退容量信息进行计量；这不代表已经获得精确的提供方用量。原生委派只携带给定任务，不继承父对话。

#### KV Cache effect

主聊天调用创建独立 ACP 会话，插件不保留跨调用 ACP 会话缓存。原生委派会话使用 Codex 运行时自己的缓存行为；插件不导入父会话缓存，也不保证缓存复用。

<a id="known-limitations-and-deferred-work"></a>
## 已知限制与延期工作

- 适配器接收文本任务，文本桥接不发送图片字节或二进制附件。
- 原生子代理不支持 DSH preset、输出 schema 或宿主模型选项覆盖。
- API 与 ChatGPT 账号身份独立；账号登录需要预先在 Codex CLI 中完成。
