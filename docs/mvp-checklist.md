# MVP Checklist

## Goal

Ship the smallest useful version of the remote IDE for Python over SSH.

## Product Slice

The MVP is successful if one user can:

- import several SSH environments
- click one environment to connect
- open the default remote workspace
- edit and save Python files
- jump to definition
- use hover and completion
- switch to another environment quickly

## Checklist

### Environment import

- parse `config_common.txt`
- import standard SSH fields
- import custom `StartDir`
- import custom `Password`
- migrate imported passwords to Windows Credential Manager
- list imported hosts in switcher UI

### Connection

- resolve selected environment profile
- authenticate with password or key
- support `ProxyJump`
- show connecting and connected states
- show actionable error states

### File operations

- list remote directories
- open remote text file
- save remote text file
- preserve encoding and newline mode reasonably

### Editor

- Monaco integrated
- dirty state visible
- tabs supported
- cursor and scroll state restored per environment

### Python intelligence

- remote bootstrap works
- local port forwarding works
- LSP initialize works
- definition works
- hover works
- completion works
- diagnostics render in UI

### Search

- remote `rg` integration
- content search results are clickable
- filename search or simple filter exists

### Switching

- one-click environment switch
- unsaved change prompt
- recent tabs restore per environment
- diagnostics cleared and rebound correctly

### Resilience

- reconnect after temporary SSH drop
- restart LSP after crash
- detect remote save conflicts on changed files

## Exit Criteria

- user can move between at least two remote Python environments in one session
- code navigation works in a real project
- no secrets are printed in logs
- failure states are understandable without reading source code
