# Environment Switching

## Goal

Let the user save many remote environments and switch the active IDE context with one click.

The first target use case is switching among several SSH-backed containers or servers on the same laptop.

## User Experience

The active environment should always be visible.

Recommended UI:

- top bar host switcher
- connection state badge
- active workspace path subtitle
- quick command for recent environments

Each saved environment row should show:

- host alias
- hostname
- port
- username
- last used time
- auth state
- default workspace path

## Switching Semantics

An environment switch replaces:

- file tree
- open tabs
- diagnostics
- search results
- active LSP session
- interpreter selection

An environment switch should not replace:

- global settings
- theme
- keybindings

## State Isolation

State must be scoped by `envId`.

Minimum isolated state:

- recent tabs
- current cursor positions
- dirty flags
- diagnostics
- expanded file tree nodes
- recent search queries
- selected interpreter

## Dirty Buffer Policy

Before switching:

- if no dirty files exist, switch immediately
- if dirty files exist, prompt with:
  - save and switch
  - discard and switch
  - cancel

MVP should not support carrying dirty buffers across environments.

## Session Parking vs Full Disconnect

### MVP

- fully close the current environment when switching

Benefits:

- simpler cleanup
- lower risk of state leakage

### Later optimization

- optionally keep one recently used SSH session warm

Benefits:

- faster switching between two active hosts

Cost:

- higher resource usage
- more complex tunnel lifecycle

## Switch State Machine

```text
idle
-> preflight
-> saving_or_confirming
-> disconnecting_current
-> resolving_target_profile
-> authenticating
-> connecting_ssh
-> starting_services
-> restoring_ui_state
-> ready
```

## Failure Handling

### Auth failure

- stay on current environment if switch has not committed
- otherwise land on a neutral "disconnected target" state with retry action

### Bootstrap failure

- allow file browsing if SSH and SFTP succeeded
- show code intelligence as unavailable

### Missing workspace path

- connect host
- ask user to choose a directory

## Performance Goals

Target feel for a normal switch:

- profile lookup: instant
- dirty-buffer prompt: instant
- SSH reconnect: a few seconds
- workspace tree render: under a second after listing starts
- LSP usable shortly after tree render

## Recent Environments

Support:

- most recently used list
- pinned environments
- keyboard quick switch

Recommended shortcuts later:

- switch to previous environment
- open environment palette

## Special Case: Similar Hosts, Different Ports

Your workflow includes many environments that share:

- same hostname
- same username
- same start directory
- different ports

This should be treated as a first-class scenario.

Display recommendation:

- prioritize `Host` alias and port prominently

Example labels:

- `22_10316 (10.10.20.22:10316)`
- `10015 (10.10.20.22:10015)`

## Persistence Rules

Persist:

- imported environments
- last selected environment
- last opened path per environment
- recent tabs per environment

Do not persist:

- in-memory tunnel handles
- temporary LSP process IDs

## Test Cases

- switch between two hosts with clean state
- switch with dirty tabs and choose save
- switch with dirty tabs and choose discard
- switch to host with missing password
- switch to host with bootstrap failure but valid SSH
- switch among three similar ports on the same machine
