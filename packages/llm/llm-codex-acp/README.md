---
description: "Use independent Codex account and OpenAI API ACP routes in main chat and subagents."
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-codex-acp

English | [中文](README.zh.md)

## Summary

This local plugin registers a Codex model route and an optional ACP subagent provider. The base bundle mounts two independent instances, `codex-acp` for the existing Codex account login and `codex-api-acp` for the OpenAI API.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

The API instance resolves `apiKeyEnv` through DSH credentials for each operation. The base bundle names `CODEX_API_KEY`; the account instance has no API key reference. In Settings > Models, edit Codex API (ACP) and enter the key, or set its reference in the launch environment. The next operation resolves the current stored value. API operations require the key and a dedicated absolute `codexHome`, supplied by the base bundle under DSH home. Account operations use the normal Codex login directory. The native Codex process can persist API authentication inside its dedicated home; keep that directory private as well as the DSH credential store. The adapter package is pinned to `@agentclientprotocol/codex-acp@2.12.1`; the workspace lockfile resolves its Codex CLI dependency to `0.172.0`. The default launcher uses this package dependency, so upgrading a global Codex CLI does not update this provider.

Model and reasoning choices come from the live ACP session. `contextWindow` and `maxTokens` supply DSH accounting defaults where the agent omits capacity metadata. `requestTimeoutMs`, `turnTimeoutMs`, and `disposeGraceMs` bound protocol waits and teardown. Model discovery creates an ACP session without submitting a prompt. An advertised model can still be rejected by the account or API service at generation time; terminal failure metadata is mapped to an error even when ACP returns `end_turn`.

<a id="dev-note"></a>
## Dev Note

Run the package's focused Vitest tests, then `pnpm run build:artifacts` and `pnpm run build:check`. A real API reply also requires a configured API key.

<a id="model-experience"></a>
## Model Experience

### Codex ACP

#### What the model sees

Main model calls serialize the current DSH conversation and registered tool schemas using the existing WorkBuddy adapter's DSH text bridge. The model returns text, reasoning and declared DSH tool calls. Each call starts a fresh read-only Codex session with native shell, web, app and plugin features disabled, so repeated history increases request context and has no cross-request ACP session cache. Existing Codex MCP server configuration can still apply; the read-only preset and rejected ACP permission requests are not a general isolation boundary. Delegated calls start a native Codex ACP session with the supplied task and working directory. They inherit no parent conversation. `acpModel` explicitly selects the delegated model; an empty value uses the native default. The base bundle selects `gpt-5.6-sol`, which was verified with the local account, because advertised models can be unavailable to an account. `acpMode` defaults to `read-only`; `acpPermission` defaults to `reject`. The provider registers only while its plugin is mounted and disposes owned subprocesses on unload.

#### Token effect

Each main-chat call resends its serialized history and tool schemas, increasing input context as the conversation grows. Fallback capacity metadata is used for DSH accounting when ACP does not advertise limits; it does not establish exact provider usage. Native delegated calls contain their supplied task without parent history.

#### KV Cache effect

Main-chat calls start independent ACP sessions, so this plugin retains no ACP session cache across calls. Native delegated sessions use the Codex runtime cache behavior; the plugin neither imports the parent cache nor guarantees cache reuse.

<a id="known-limitations-and-deferred-work"></a>
## Known Limitations and Deferred Work

- This adapter accepts text tasks. Image bytes and binary attachments are not sent through the textual bridge.
- Native subagents do not support DSH presets, output schemas or host model-option overrides.
- API authentication is independent of ChatGPT account authentication. Account login must already be available through Codex CLI.
