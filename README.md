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

