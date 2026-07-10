# proj_ide_ssh

Multi-server IDE prototype over SSH.

## Current prototype

This repository currently includes:

- SSH config import from `C:\Users\YZS\.ssh\config_common.txt`
- environment registry for many remote hosts
- local encrypted secret storage for imported passwords
- one-click environment selection
- environment search across host alias, host, user, port, and workspace
- recent-environment quick-switch chips with resume hints
- recent-environment keyboard switching with `Alt+1..5` and `Alt+[ / Alt+]`
- lightweight environment reachability badges backed by SSH probe caching
- active environment summary for host, user, workspace, current dir, probe, and LSP state
- batch environment-status refresh from the environments panel
- top-first layout with environments above, then remote files and editor side by side
- file-open flow now renders editor content before waiting for remote LSP synchronization
- page refresh now restores the environment list and last-used summary without auto-connecting to remote hosts
- TCP and SSH probe for imported environments
- remote directory listing over SFTP
- remote text file read over SFTP
- remote text file write over SFTP
- Monaco-based browser editor shell
- multi-tab editor strip with dirty-file markers
- tab activation with cursor/view-state restore
- editor-state reset when switching remote environments
- service-backed per-environment session restore for recent path, open tabs, active file, and cursor positions
- dirty-file prompt before switching environments, with save/discard/cancel flow
- remote save conflict detection based on file modification time
- in-editor conflict panel with local-vs-remote preview plus reload / overwrite / keep-local actions
- Python hover, definition, and completion endpoints
- per-file Python workspace-root detection before LSP requests
- `pyright-langserver` bootstrap plus Jedi fallback for unstable environments
- live LSP connection status pills in the editor shell
- diagnostics panel for the active file, with click-to-jump positions
- automatic frontend LSP recovery when the active session drops
- simulated SSH transport drops now keep the session object alive and rely on in-place LSP reconnection
- minimal browser UI served from a local Node app

## Run

Install dependencies:

```powershell
npm install
```

Run the prototype:

```powershell
npm run dev
```

Or build and run the compiled server:

```powershell
npm run build
node dist/server.js
```

Open:

- [http://localhost:3060](http://localhost:3060)

## Validation targets

The first verified environment is:

- host alias: `22_10316`
- host: `10.10.20.22`
- port: `10316`
- user: `renminhui`
- workspace: `/data2/unisound/renminhui`

Recent validation on June 4, 2026:

- `npm run check` passes
- `npm run build` passes
- `22_10316` TCP and SSH login both succeed
- remote file save/read succeeds for `/data2/unisound/renminhui/_ide_probe_nav.py`
- Python workspace root for `workflow/main.py` now resolves to `/data2/unisound/renminhui/exp/music-gen_exp`
- Python hover can now resolve through native `pyright` on `22_10316`
- Python definition can now resolve through native `pyright` on `22_10316`
- Python completion can resolve through native `pyright` on `22_10316` for member-access positions, though some cursor positions still fall back to Jedi
- UI refresh now restores `22_10316`, `/data2/unisound/renminhui/exp/music-gen_exp/workflow`, and the `main.py` tab from the server-backed session store
- UI now shows live `lsp / analysis / backend / diagnostics` pills and active-file diagnostics after restore
- remote save conflict now returns HTTP `409` with the latest remote file payload, and the UI shows an in-editor conflict panel
- simulated LSP reset now recovers back to `connected / ready` on `22_10316` through the frontend auto-recovery path
- simulated LSP transport drops on `22_10316` can now recover without deleting the underlying session object


## New Features Added

- Environment validation and filtering
- Session management (delete, clear, list)
- Secret management (delete, clear, list)
- File operations: delete, create directory, check existence
- Python Intel warm-up function
- Remote workspace path utilities
- Probe cache management (invalidate, clear, force refresh)
- Perf log management (read, clear)
- SSH config validation and host lookup
- CORS 中间件支持
- 请求日志中间件
- 环境查找辅助函数 (findEnvironmentById, getOr404)
- 统一错误处理辅助函数 (sendErrorResponse, sendBadRequest, sendNotFound, sendServerError)
- 工具函数 (formatDateTime, parseBoolean, isValidPort, truncate 等)

## Available API Routes (Extended)

- `GET /api/status`
- `POST /api/import`
- `GET /api/environments`
- `GET /api/sessions`
- `POST /api/environments/:id/select`
- `GET /api/environments/:id/session`
- `PUT /api/environments/:id/session`
- `GET /api/environments/:id/probe`
- `GET /api/environments/:id/files?path=<remoteDir>`
- `GET /api/environments/:id/file?path=<remoteFile>`
- `PUT /api/environments/:id/file`
- `DELETE /api/environments/:id/file?path=<remoteFile>`
- `DELETE /api/environments/:id/directory?path=<remoteDir>`
- `POST /api/environments/:id/directory`
- `GET /api/environments/:id/exists?path=<remotePath>`
- `POST /api/environments/:id/lsp/bootstrap`
- `POST /api/environments/:id/lsp/open`
- `POST /api/environments/:id/lsp/change`
- `GET /api/environments/:id/lsp/diagnostics?path=<remoteFile>`
- `GET /api/environments/:id/lsp/status?path=<remoteFile>&workspacePath=<workspaceRoot>`
- `POST /api/environments/:id/lsp/reset`
- `POST /api/environments/:id/lsp/disconnect`
- `POST /api/environments/:id/lsp/hover`
- `POST /api/environments/:id/lsp/definition`
- `POST /api/environments/:id/lsp/completion`
- `POST /api/environments/:id/terminal/exec`
- `POST /api/environments/:id/exec`


- POST /api/environments/:id/probe/invalidate - 使指定环境的探针缓存失效
- POST /api/probe/cache/clear - 清除所有探针缓存
- GET /api/probe/cache/status - 获取探针缓存状态
- GET /api/environments/:id/probe/force - 强制重新探针
- GET /api/perf/log - 获取性能日志条目
- POST /api/perf/log/clear - 清除性能日志
- GET /api/perf/log/path - 获取性能日志路径
- POST /api/ssh-config/validate - 验证 SSH 配置文件路径
- GET /api/ssh-config/hosts - 获取 SSH 配置中的主机列表
- GET /api/ssh-config/host/:alias - 获取特定主机的配置信息

- GET /api/lsp/stats - 获取 LSP 会话统计信息
- GET /api/lsp/sessions - 获取所有活跃 LSP 会话 ID 列表

- GET /api/cache/definition/stats - 获取 definition cache 统计信息
- POST /api/cache/definition/clear - 清除 definition cache
- GET /api/cache/definition/keys - 获取 definition cache keys
- GET /api/cache/directory/stats - 获取 directory cache 统计信息
- POST /api/cache/directory/clear - 清除所有 directory cache
- POST /api/environments/:id/cache/directory/clear - 清除指定环境的 directory cache

- GET /api/health - 服务器健康检查
- GET /api/version - 服务器版本信息
- GET /api/server/stats - 服务器统计信息

## Remote-Agent Refactor Plan

Goal: move this project as close as practical to the `VS Code Remote SSH` model by replacing one-off remote commands with a long-lived remote agent, long-lived sessions, and push-first state synchronization.

### Executive summary

Current shape:

`browser -> local HTTP server -> SSH -> one-off remote command / local-managed remote subprocess`

Target shape:

`browser -> local control server -> remote resident agent -> file service / PTY service / LSP service / cache / watcher / event bus`

This refactor is mainly about changing the execution model, not just tuning timeouts. The biggest gap versus `VS Code Remote SSH` is that too many user actions still cross an expensive request boundary and still rebuild remote state repeatedly.

### Why VS Code feels faster

The practical differences we should copy:

- VS Code keeps a remote server process alive instead of spawning ad hoc commands for every operation.
- VS Code keeps terminal PTY state on the remote side instead of treating each terminal action as a new request.
- VS Code keeps language servers attached to a workspace and reuses them across file opens.
- VS Code aggressively separates `cheap first paint` from `expensive background enrichment`.
- VS Code pushes events from the remote side instead of asking the client to poll for everything.

### Current bottlenecks to eliminate

- first directory expand is still sensitive to metadata probing and large directory scans
- terminal latency is inflated by request-response boundaries even when the remote command itself is fast
- terminal failures still surface as transport-level fetch errors instead of session-level shell errors
- LSP lifecycle is fragile because local code still directly coordinates remote `pyright-langserver --stdio`
- repeated reconnect, probing, and bootstrap paths still create extra SSH/session churn

### Design principles

1. One remote agent owns remote state; the local server becomes an orchestrator.
2. User-visible first paint must be cheap even if full metadata is not ready yet.
3. Push beats poll; long-lived session beats one-shot command.
4. Every new path rolls out as `agent-first, legacy-fallback`.
5. Logging must be designed in from the start for terminal, LSP, agent lifecycle, and cache timing.

### Scope boundaries

Remote agent owns:

- directory listing and metadata cache
- file read/write
- PTY-backed terminal sessions
- workspace-scoped LSP processes
- file watching and event fan-out
- local retry and restart for remote subprocesses
- structured telemetry for slow operations

Local control server owns:

- browser-facing API surface
- environment selection and session restore
- SSH bootstrap and agent install/start/reconnect
- feature flags and fallback routing
- auth/secret handling
- UI-oriented aggregation, shaping, and throttling

Browser/UI owns:

- rendering
- optimistic interaction state
- subscription lifecycle
- shallow cache only for UX smoothing

### Target remote-agent protocol

Control methods:

- `ping`
- `health`
- `stats`
- `logLevel`
- `shutdown`

File methods:

- `listDir`
- `readFile`
- `writeFile`
- `stat`
- `exists`
- `watchPath`

Terminal methods:

- `createTerminal`
- `terminalInput`
- `terminalResize`
- `terminalRead`
- `terminalSubscribe`
- `terminalClose`

LSP methods:

- `ensureLsp`
- `lspStatus`
- `lspOpen`
- `lspChange`
- `lspSave`
- `lspDiagnostics`
- `lspHover`
- `lspDefinition`
- `lspCompletion`
- `lspReset`

Event types:

- `terminal.output`
- `terminal.exit`
- `terminal.cwd`
- `lsp.diagnostics`
- `lsp.status`
- `lsp.exit`
- `fs.watch`
- `agent.warn`
- `agent.error`

### Logging and observability requirements

Before continuing deeper implementation, add complete logs for every slow or unstable path:

- SSH bootstrap start/end with elapsed time
- agent spawn/reuse decision with reason
- per-request agent method timing
- terminal create/input/read/stream timing
- LSP bootstrap/open/change/diagnostics timing
- remote subprocess stderr capture for shell and LSP
- cache hit/miss and directory item counts
- fallback trigger reason when a legacy path is used

Recommended log fields:

- `envId`
- `workspacePath`
- `requestId`
- `agentSessionId`
- `terminalId`
- `lspWorkspaceKey`
- `remotePath`
- `itemCount`
- `elapsedMs`
- `result`
- `fallbackReason`

### Implementation roadmap

### Phase 1: Stabilize the remote agent control plane

Goals:

- ensure one reusable remote agent per environment/workspace
- make agent startup idempotent
- make reconnect cheaper than respawn
- make health checks explicit instead of inferred from transport failures

Deliverables:

- agent handshake with protocol version
- agent reuse detection
- heartbeat and idle policy
- structured startup logs
- explicit `online / degraded / offline` states

Acceptance:

- repeated file opens and terminal actions no longer create repeated remote bootstrap bursts
- agent startup/reuse reason is visible in logs

### Phase 2: Make file navigation cheap-first and lazy-deep

Goals:

- optimize the first directory expand, especially for large directories
- avoid eagerly traversing expensive child directories

Behavior model:

- opening directory `X` immediately fetches full metadata for `X`
- for each direct child directory of `X`:
  - if entry count is under `100`, prefetch that child directory summary
  - if entry count is `100` or more, return only shallow info and mark it as deferred
- file size/stat should be fetched lazily when not needed for first render
- child counts and deeper stats should continue in background and update incrementally

Deliverables:

- agent-owned directory cache keyed by path
- shallow directory payload for first render
- background enrichment queue with budget
- large-directory thresholds and perf logs

Acceptance:

- first expand no longer blocks on recursive metadata work
- logs clearly show `first paint` time versus `background enrich` time

### Phase 3: Finish the terminal conversion to true remote sessions

Goals:

- make the terminal behave like an attached remote shell, not like command RPC
- remove fetch-boundary failures from normal terminal use

Deliverables:

- one PTY-backed shell per terminal tab
- push stream as primary path, polling only as fallback
- buffered output replay on reconnect
- clean close, idle cleanup, and stderr logging
- explicit terminal state machine: `connecting / ready / degraded / closed`

Acceptance:

- normal commands like `pwd` and `ps aux` do not depend on one-request-one-command execution
- transport hiccups are logged as stream issues, not exposed as opaque terminal command failures

### Phase 4: Move LSP fully behind the remote agent

Goals:

- make workspace LSP sessions long-lived and local to the remote machine
- stop treating `didOpen` and diagnostics as ad hoc setup work

Deliverables:

- workspace-to-LSP session map in agent
- document state store with version tracking
- remote handling for `hover`, `definition`, `completion`, and diagnostics
- restart-on-exit policy with cause logging
- detailed stderr and exit-code logs for `pyright`

Acceptance:

- opening a second file in the same workspace does not trigger a full LSP bootstrap
- LSP disconnect reasons become visible in logs instead of looking like generic connection drops

### Phase 5: Push-first synchronization

Goals:

- reduce polling overhead
- keep UI state fresh without repeated status reads

Deliverables:

- terminal stream subscriptions
- LSP diagnostics push
- agent health/status push
- file watch notifications for opened directories/files

Acceptance:

- steady-state background traffic drops
- diagnostics and terminal output appear without explicit polling loops

### Phase 6: Large-workspace ergonomics

Goals:

- get closer to VS Code behavior on heavy trees

Deliverables:

- directory paging or chunked child delivery
- watch-driven cache invalidation
- lightweight workspace index for hot paths
- path-level hot cache for recently used folders/files

Acceptance:

- repeated navigation in large workspaces becomes predictably warm

### Rollout strategy

Keep all new paths behind flags:

- `REMOTE_IDE_USE_AGENT_FILES`
- `REMOTE_IDE_USE_AGENT_TERMINAL`
- `REMOTE_IDE_USE_AGENT_LSP`

Rollout order:

1. agent control plane
2. file navigation
3. terminal sessions
4. full LSP ownership
5. push-first events
6. large-workspace optimization

Each phase ships only when:

- logs are sufficient to diagnose failures without adding ad hoc prints
- the feature works on `22_10316`
- legacy fallback still works

### Immediate next implementation steps

1. Finish wiring all LSP routes through `remoteAgent.ts` so the agent path is real end-to-end, not partial.
2. Expand logs around agent LSP bootstrap, document open/change, diagnostics, and process exit.
3. Unify terminal errors so stream/transport failures and shell failures are logged separately.
4. Split directory listing into `first paint payload` and `background enrichment payload`, with explicit thresholds.
5. Add timing summaries to logs for `probe`, `connect`, `first directory expand`, `open file`, `first diagnostics`, and `first terminal output`.

### Success criteria

We can call this refactor successful when all of the following are true on `22_10316`:

- connecting does not create repeated unnecessary remote `sshd` churn
- first directory expand is noticeably faster and its slow part is visible in logs
- terminal interaction no longer frequently fails with transport-level fetch errors
- LSP sessions survive normal file switching inside one workspace
- new directory opens no longer reset UI scroll position unexpectedly
- logs are rich enough that the next performance issue can be diagnosed without a blind guess-and-test loop

