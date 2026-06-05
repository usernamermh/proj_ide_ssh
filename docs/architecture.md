# Architecture

## Overview

The product is a local desktop IDE that controls code and language tooling on remote servers over SSH.

Primary design goal:

- keep typing and UI local
- keep code, Python environment, and indexing remote
- allow fast switching among multiple remote environments

## System Model

There are four major layers:

1. local presentation layer
2. local connection/runtime layer
3. SSH transport layer
4. remote workspace/runtime layer

## Local Presentation Layer

Components:

- host switcher
- workspace explorer
- Monaco-based editor surface
- search panel
- diagnostics panel
- connection status bar

Responsibilities:

- render active environment identity clearly
- isolate tabs and diagnostics per environment
- warn before switching away from unsaved buffers
- keep navigation fast even while remote requests are in flight

## Local Connection/Runtime Layer

Components:

- environment registry
- SSH config importer
- credential manager integration
- SSH session manager
- SFTP file adapter
- LSP client adapter
- search runner
- local cache/session store

Responsibilities:

- import host definitions from local config files
- resolve credentials securely
- establish SSH and forwarded ports
- manage one active environment for MVP
- cache enough per-host state to switch quickly

## SSH Transport Layer

MVP transport choices:

- SSH for command execution and tunneling
- SFTP for file operations
- forwarded localhost TCP for LSP

Reasons:

- minimum custom protocol work
- easy to debug manually
- compatible with jump hosts and common enterprise workflows

## Remote Workspace/Runtime Layer

Components:

- project files
- Python interpreter and environment
- language server process
- optional helper scripts
- optional `rg` binary for search

Responsibilities:

- store the source of truth
- resolve imports using the real remote environment
- answer LSP requests using remote absolute paths

## Single Active Environment Model

For the first implementation, one environment is active at a time.

Environment means:

- one SSH host alias
- one remote workspace root
- one resolved interpreter
- one active language server session
- one set of open tabs and diagnostics

This keeps complexity down while still supporting quick switching among many saved hosts.

## Environment Identity

Recommended environment key:

- `envId = sourceConfigPath + "::" + hostAlias + "::" + workspacePath`

Reason:

- one SSH alias may be reused with different workspace roots
- diagnostics and cached tabs must not bleed between logically different workspaces

## Session Lifecycle

### Open environment

1. resolve host metadata from registry
2. resolve credential source
3. connect SSH
4. start SFTP
5. bootstrap remote language server
6. forward remote port locally
7. initialize LSP
8. restore tabs and recent state

### Switch environment

1. check dirty tabs
2. persist current environment UI state
3. stop or suspend current LSP session
4. disconnect or park current SSH session
5. connect target environment
6. rebuild file tree, tabs, diagnostics

### Close environment

1. flush pending saves if requested by user
2. send LSP shutdown
3. close tunnels
4. close SSH resources
5. persist session metadata

## Path and URI Rules

Use remote absolute filesystem paths as canonical identifiers.

Rules:

- file tree stores remote absolute paths
- document URIs are remote `file://` URIs
- LSP responses are never rewritten into local temp paths
- local cache keys are derived from remote absolute paths

Example:

- path: `/data2/unisound/renminhui/pkg/a.py`
- URI: `file:///data2/unisound/renminhui/pkg/a.py`

## File Access Model

MVP behavior:

- list directory through SFTP
- read file through SFTP
- save file through SFTP
- search through remote shell command

Non-goals for MVP:

- continuous remote file watching
- binary diff sync
- collaborative merge

## Search Model

Filename and content search should be remote-first.

Recommended command:

```bash
rg --json --line-number --column --hidden --glob '!.git' "<query>" "<workspace>"
```

Benefits:

- no extra search daemon
- predictable performance
- easy preview rendering

## LSP Model

The local app is a generic LSP client. The remote server runs the actual language server.

Required LSP capabilities for Python MVP:

- definition
- references
- hover
- completion
- diagnostics
- document symbols

Preferred sync mode:

- incremental document sync

## Failure Domains

Separate these failures in code and UI:

- auth failure
- SSH tunnel failure
- SFTP failure
- remote bootstrap failure
- language server crash
- save conflict

This makes recovery actions specific instead of forcing a full reset each time.

## Persistence Model

Persist locally:

- imported host profiles
- host alias to credential-manager key mapping
- recent environment list
- last opened workspace path per host
- recent tabs per environment
- interpreter choice per environment

Do not persist in plaintext:

- raw passwords after initial import

## Recommended Repository Structure

- `docs/`
- `app/`
- `remote/`
- `shared/`
- `tests/`

Suggested contents:

- `app/desktop/` local shell and UI
- `app/core/` session, SSH, LSP, storage logic
- `remote/bootstrap/` server startup scripts
- `shared/types/` protocol and model definitions
- `tests/integration/` connection and navigation tests
