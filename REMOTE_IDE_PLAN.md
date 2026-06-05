# Remote IDE over SSH Plan

## 1. Goal

Build a lightweight IDE that lets a local laptop edit code stored on a remote server over SSH, while using language intelligence running on the remote server for:

- go to definition
- find references
- hover information
- autocomplete
- diagnostics

The design should prioritize Python first, but keep the architecture generic enough to support other LSP-compatible languages later.

## 2. Product Summary

The system is a "local shell + remote brain" IDE:

- the local app renders the editor UI and accepts user input
- the remote server stores source code and runs language tooling
- SSH provides secure transport and port forwarding
- LSP provides code intelligence

This avoids syncing the whole project to the laptop and makes the remote environment the source of truth for code, dependencies, and indexing.

## 3. Scope

### In scope for the first version

- connect to a remote Linux server via SSH
- support multiple saved remote environments
- support one-click switching between remote environments
- browse remote project files
- open and save remote files
- edit text locally with low-latency typing
- run a remote language server for Python
- support go to definition
- support hover
- support autocomplete
- support diagnostics
- support find references
- support remote full-text search

### Out of scope for the first version

- debugging
- Git UI
- multi-user collaboration
- remote container orchestration
- advanced refactoring
- notebook support
- Windows remote host support
- mobile client

## 4. Core Requirements

### Functional requirements

- user can configure an SSH host, user, auth method, and remote workspace path
- user can import SSH host definitions from a local SSH config-style file
- user can select from multiple remote hosts and switch quickly
- user can remember a preferred workspace path per host
- user can browse the remote workspace tree
- user can open large code files without blocking the UI
- user can save edits back to the remote host
- user can jump to definitions across files
- user can inspect symbol info on hover
- user can view diagnostics from the language server
- user can search by filename and by text content
- user can reconnect after transient SSH disconnects

### Non-functional requirements

- typing latency should stay local and responsive
- connection setup should be simple and observable
- protocol boundaries should be explicit and replaceable
- remote services should run with least privilege possible
- failures should degrade gracefully instead of corrupting files

## 5. High-Level Architecture

### Local side

- environment switcher
- SSH config importer
- credential manager bridge
- editor UI
- file tree UI
- tab/session state
- local text buffer model
- LSP client adapter
- remote file client
- SSH session manager
- path mapping and navigation layer

### Remote side

- workspace files
- Python environment and dependencies
- language server process
- optional thin file service
- optional search/index service
- session bootstrap script

### Transport

- SSH control connection
- SSH port forwarding for LSP and optional service ports
- optional SFTP or custom RPC over SSH for file operations

## 6. Recommended Architecture Choice

Use a split design:

1. File access channel
2. Language intelligence channel

### File access channel options

Option A: SFTP-backed file operations

- simplest to implement
- reuses SSH auth
- good for open/save/list
- weaker for high-volume directory watching or custom semantics

Option B: custom remote file RPC over SSH-forwarded port

- more control over batching, metadata, and watching
- easier to optimize later
- more implementation work

Recommendation for MVP:

- start with SFTP for file read/write/list
- add a custom file service only if SFTP becomes a bottleneck

### Language intelligence channel options

Option A: direct LSP over stdio on the remote process through SSH

- conceptually clean
- may be awkward depending on the local app runtime

Option B: LSP process on remote host exposed through forwarded local TCP port

- simple mental model
- easy to debug
- easy to inspect with logs

Recommendation for MVP:

- run the remote language server as a managed process
- expose it on localhost on the remote host
- use SSH local port forwarding to connect from the laptop

## 7. Language Server Strategy

Do not hardcode the product around a single vendor-specific engine.

### Preferred strategy

- implement a generic LSP client on the local side
- define a remote bootstrap contract for starting a language server
- start with Python only
- allow future per-language adapters

### Python first-version options

- basedpyright
- python-lsp-server
- Jedi language server

Recommendation:

- prefer `basedpyright` or `pyright` style workflow for strong definition and type-navigation behavior
- keep the IDE side generic so the backend can be swapped

## 8. Detailed Module Plan

### 8.1 Local SSH session manager

Responsibilities:

- establish SSH connection
- manage auth and host verification
- create port forwards
- restart disconnected tunnels
- expose connection status to the UI

Key outputs:

- active SSH session handle
- forwarded local port for LSP
- SFTP client or equivalent file channel

### 8.1.1 Environment registry and fast switcher

Responsibilities:

- maintain a list of saved remote environments
- show aliases, hostnames, users, ports, and default workspace paths
- support one-click switching between servers
- restore recent tabs and workspace state per server
- tear down or park the previous remote session safely during switching

Recommended behavior:

- the top-level UI should have a persistent environment selector
- every saved host should have a friendly display name based on SSH `Host`
- switching should reopen the last workspace path used for that host
- connection history should remember the last successful interpreter and language server choice

Switch flow:

1. user selects another saved environment
2. local app prompts only if there are unsaved buffers tied to the current host
3. current LSP session is shut down or suspended
4. new SSH session and forwards are established
5. remote workspace tree and tabs for the target host are restored
6. a fresh LSP initialize sequence is sent

State to persist per environment:

- host alias
- hostname
- username
- port
- proxy jump settings
- default remote workspace path
- preferred interpreter path
- recent folders
- recent tabs
- auth strategy

### 8.1.2 SSH config importer

Responsibilities:

- parse one or more local SSH config-style files
- extract host aliases and connection fields automatically
- support both standard SSH fields and user-defined extension fields
- hydrate the environment registry from imported config entries

Known input requirement for this project:

- support reading `C:\Users\YZS\.ssh\config_common.txt`

Fields to parse:

- `Host`
- `HostName`
- `User`
- `Port`
- `ProxyJump`
- `IdentityFile` if present
- custom `StartDir`
- custom `Password`

Design recommendation:

- treat standard SSH keys as first-class fields
- treat custom fields like `StartDir` and `Password` as app-level metadata, not as values sent directly to the OpenSSH parser
- allow manual override inside the IDE after import

### 8.1.3 Credential handling

This area needs a stricter design than the rest.

Observation:

- the referenced config file includes a custom `Password` field in plaintext

Recommendation:

- the IDE may import that password field to reduce setup friction
- after import, credentials should be migrated into the OS credential store instead of being relied on from plaintext config forever
- the IDE should never display full passwords back in the UI after import
- the IDE should mask imported passwords and only use them during connection setup

Preferred credential order:

1. existing OS credential store entry for that host alias
2. SSH agent or key-based auth
3. imported custom `Password` field from config file
4. manual password prompt if none of the above works

Windows recommendation:

- persist secrets in Windows Credential Manager

Risk note:

- "auto fill password" is reasonable for your workflow, but storing or repeatedly reading plaintext passwords from a file is weaker than key-based auth or OS secret storage
- the MVP can support your current file format, but the product should guide users toward key auth or credential-manager-backed storage

### 8.2 Remote bootstrap manager

Responsibilities:

- verify Python and required server binaries exist remotely
- create or reuse a per-workspace runtime directory
- start the language server
- capture stdout/stderr logs
- stop or restart stale processes

Bootstrap steps:

1. validate remote workspace path
2. detect Python interpreter and virtual environment
3. detect installed language server
4. allocate a remote localhost port
5. launch the language server
6. report connection metadata back to the local app

### 8.3 Remote file client

Responsibilities:

- list directories
- read files
- write files atomically where possible
- stat files and detect changes
- support rename, create, delete later

Design note:

- keep the local editor buffer authoritative while a file tab is open
- only push writes on save or controlled autosave
- if an imported `StartDir` exists for the selected host, treat it as the initial workspace path

### 8.4 Local editor buffer model

Responsibilities:

- track text content, version, dirty state, encoding, and newline style
- publish incremental document changes to the LSP server
- resolve navigation targets returned by LSP

Important detail:

- use LSP document versioning carefully so diagnostics and definitions map to the right buffer state

### 8.5 LSP client adapter

Responsibilities:

- open/close/change documents
- send definition, hover, completion, references requests
- handle diagnostics notifications
- normalize protocol responses into UI actions

Required methods:

- initialize
- initialized
- textDocument/didOpen
- textDocument/didChange
- textDocument/didSave
- textDocument/definition
- textDocument/references
- textDocument/hover
- textDocument/completion
- shutdown
- exit

### 8.6 Search service

Responsibilities:

- filename search
- full-text search
- preview results

MVP suggestion:

- run `rg` remotely through SSH for search
- parse structured output on the local side

## 9. Data Flow

### Open file flow

1. user clicks a file in the local tree
2. local app fetches file contents from the remote host
3. local buffer is created
4. LSP `didOpen` is sent for that remote URI
5. diagnostics begin streaming back

### Environment switch flow

1. user clicks another environment in the host switcher
2. the app checks for unsaved changes on the current host
3. the app restores the target host connection profile from imported or saved metadata
4. SSH auth is resolved using credential-manager entry, key auth, or imported password
5. the app reconnects and opens the imported `StartDir` or last-used directory
6. remote LSP services are reattached and recent tabs are restored

### Go to definition flow

1. user triggers definition on a symbol
2. local app sends `textDocument/definition`
3. remote language server resolves the target using remote code and environment
4. local app opens the returned file and cursor position

### Save flow

1. user saves a dirty buffer
2. local app writes contents to remote storage
3. local app sends `didSave`
4. remote language server refreshes diagnostics as needed

## 10. URI and Path Design

This needs to be decided early because it affects navigation and diagnostics.

Recommendation:

- represent remote documents with stable `file://` URIs that match the remote filesystem path
- keep a connection-scoped workspace root mapping on the local side

Example:

- remote path: `/srv/app/src/main.py`
- document URI: `file:///srv/app/src/main.py`

Reason:

- most language servers expect real file URIs
- fewer translation layers means fewer navigation bugs

## 11. Failure Handling

### Expected failure modes

- SSH session drops
- forwarded port dies
- language server crashes
- remote file changes outside the editor
- remote virtual environment changes

### Recovery plan

- reconnect SSH automatically with bounded retries
- relaunch language server if health checks fail
- mark tabs stale if remote file mtime changes
- ask user before overwriting externally changed files
- re-send open buffer state after reconnect

## 12. Security Model

- use SSH as the only remote entry point for MVP
- bind remote language server only to `127.0.0.1`
- rely on SSH forwarding instead of public network exposure
- avoid running the server as root
- isolate runtime files in a user-owned temp/work directory
- never trust remote search results or file metadata blindly in the UI
- do not echo imported plaintext passwords back to logs, UI, or crash reports
- prefer OS-backed secret storage over persistent plaintext password reads

## 13. Performance Considerations

### Important latency sources

- initial SSH handshake
- environment switching across multiple hosts
- file reads over high-latency links
- language server cold start
- large workspace indexing
- repeated full-buffer syncs

### Mitigations

- reuse SSH connections
- cache environment metadata and recent session state per host
- optionally keep one warm standby SSH control connection for recently used hosts later
- use incremental LSP document updates
- lazy-load directory trees
- cache open file contents and metadata
- debounce expensive requests like search
- show indexing and reconnect status in the UI

## 14. Proposed Tech Stack

The exact stack can vary, but this is a pragmatic default:

### Local app

- Electron or Tauri desktop shell
- Monaco editor for text editing
- TypeScript for app logic

### Remote side

- shell bootstrap scripts
- Python language server
- optional small Node or Python helper service if SFTP is insufficient

### Protocols

- SSH
- SFTP
- LSP over forwarded TCP
- JSON-RPC as required by LSP

## 15. MVP Milestones

### Milestone 1: connection and file browsing

Deliverables:

- SSH connection config
- SSH config file import
- environment registry
- one-click host switching
- remote directory listing
- open file
- save file
- reconnect status UI

Exit criteria:

- user can reliably browse and edit a remote Python project

### Milestone 2: Python code intelligence

Deliverables:

- remote bootstrap for Python language server
- LSP connection from local app
- hover
- definition
- completion
- diagnostics

Exit criteria:

- user can navigate and edit a non-trivial Python project remotely

### Milestone 3: search and references

Deliverables:

- remote `rg` integration
- find references
- workspace symbol or file search

Exit criteria:

- user can explore unknown codebases productively

### Milestone 4: resilience

Deliverables:

- auto-reconnect
- server health monitoring
- stale file detection
- restart language server action

Exit criteria:

- common network failures do not force a full app restart

## 16. Suggested Build Order

1. Define connection config schema
2. Define imported SSH config schema including custom fields
3. Build SSH config importer and environment registry
4. Build SSH session manager
5. Implement SFTP file tree and file open/save
6. Add Monaco-based editor shell
7. Add local buffer model with dirty tracking
8. Add remote bootstrap script for Python language server
9. Add LSP transport and initialize handshake
10. Implement definition, hover, completion, diagnostics
11. Add remote search via `rg`
12. Add reconnect, host switching, and crash recovery

## 17. Interfaces to Define Early

### Connection config

- host alias
- host
- port
- username
- auth mode
- private key path or agent usage
- proxy jump
- remote workspace path
- preferred Python interpreter

### Imported SSH profile extensions

- `StartDir` as initial workspace path
- `Password` as import-only credential source
- source config path
- last imported timestamp

### Remote bootstrap response

- workspace root
- chosen Python interpreter
- language server name
- language server version
- remote bind port
- log path
- capabilities summary

### File service contract

- list directory
- read file
- write file
- stat file
- search text

## 18. Risks and Mitigations

### Risk: language server startup is inconsistent across servers

Mitigation:

- ship a small bootstrap script with explicit environment probing
- surface actionable diagnostics in the UI

### Risk: remote Python environments differ wildly

Mitigation:

- let users choose interpreter paths
- store per-workspace interpreter settings

### Risk: path/URI mismatches break jump-to-definition

Mitigation:

- standardize on remote absolute file URIs
- test definition flows across symlinks and workspace roots

### Risk: editing over flaky networks causes file conflicts

Mitigation:

- keep local dirty buffers until save succeeds
- add remote mtime conflict checks on save

### Risk: SFTP is too limited for good UX

Mitigation:

- treat SFTP as the MVP transport only
- leave room for a custom file RPC later

### Risk: switching between many servers leaks state across environments

Mitigation:

- scope tabs, diagnostics, terminals, and LSP sessions by environment ID
- clear or rebind state aggressively during host switch

### Risk: plaintext passwords in imported config become a security liability

Mitigation:

- import once, then move secrets to Windows Credential Manager
- allow users to disable password import
- log only host alias and auth method, never secret values

## 19. Test Plan

### Unit tests

- path to URI conversion
- URI to path conversion
- LSP request formatting
- diagnostics state handling
- reconnect state machine

### Integration tests

- SSH connect and disconnect
- SSH config import from local file
- connection using imported custom password metadata
- switch between two saved remote hosts
- remote file open/save
- language server bootstrap
- go to definition across files
- completion in a configured virtual environment

### Manual test scenarios

- open a small Python repo
- open a large Python repo
- import multiple hosts from SSH config and switch among them
- jump across modules
- disconnect network and reconnect
- change virtual environment and restart analysis

## 20. First Deliverable Recommendation

The best first deliverable is not a full IDE. It is a thin prototype with:

- multiple saved remote workspaces
- imported SSH config entries
- one Python language server
- one editor tab model
- remote open/save
- go to definition
- hover

If that works smoothly, the rest of the IDE can be layered on with much lower risk.

## 21. Implementation Notes for This Project

Recommended repository structure:

- `docs/` for architecture and protocol notes
- `app/` for the local desktop client
- `remote/` for bootstrap scripts and helper services
- `shared/` for protocol types and utility code

Recommended first docs to add after this plan:

1. `docs/architecture.md`
2. `docs/lsp-transport.md`
3. `docs/remote-bootstrap.md`
4. `docs/mvp-checklist.md`
5. `docs/ssh-profile-import.md`
6. `docs/environment-switching.md`

## 22. Final Recommendation

Proceed with a generic remote-LSP IDE, not a Pylance-specific design.

The most practical MVP is:

- local desktop editor UI
- multi-environment host switcher
- SSH config importer for local host definitions
- SSH connection manager
- SFTP-based file operations
- remote Python language server over SSH-forwarded port
- Monaco + LSP integration for navigation and completion

That gives you the core value quickly while keeping the design extensible.
