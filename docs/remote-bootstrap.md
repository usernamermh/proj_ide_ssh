# Remote Bootstrap

## Goal

Start or reuse the remote Python language server for the selected environment and return enough metadata for the local IDE to attach.

## Responsibilities

- validate workspace path
- choose Python interpreter
- ensure language server binary exists
- allocate a loopback-only port
- launch the language server
- report structured metadata

## Input Contract

```json
{
  "workspacePath": "/data2/unisound/renminhui",
  "preferredPythonPath": "/data2/unisound/renminhui/.venv/bin/python",
  "preferredServer": "basedpyright",
  "envId": "config::22_10316::/data2/unisound/renminhui"
}
```

## Output Contract

```json
{
  "ok": true,
  "workspacePath": "/data2/unisound/renminhui",
  "pythonPath": "/usr/bin/python3",
  "languageServer": "basedpyright",
  "languageServerVersion": "x.y.z",
  "bindHost": "127.0.0.1",
  "bindPort": 20873,
  "pid": 12345,
  "logPath": "/tmp/remote-ide/22_10316/lsp.log"
}
```

## Bootstrap Steps

1. `cd` into workspace
2. verify path exists and is readable
3. resolve Python interpreter
4. resolve language server executable
5. choose free local port on `127.0.0.1`
6. launch server
7. wait for health signal
8. print JSON response

## Interpreter Resolution Order

1. explicit preferred interpreter from environment settings
2. workspace virtual environment if detected
3. `python3`
4. `python`

## Server Resolution Order

1. explicit configured server for this environment
2. `basedpyright-langserver`
3. `pyright-langserver`
4. `pylsp`
5. `jedi-language-server`

## Health Check

At minimum, bootstrap should confirm:

- process is alive
- bind port is listening on loopback

Later improvement:

- open a socket and validate an LSP initialize round trip

## Process Model

MVP recommendation:

- one language server process per active environment

Later options:

- reuse process for same environment between reconnects
- background cleanup for stale processes

## Logging

Capture:

- server stdout
- server stderr
- bootstrap stderr

Log location recommendation:

- `/tmp/remote-ide/<safe-env-id>/`

## Failure Output

```json
{
  "ok": false,
  "stage": "resolve-server",
  "message": "No supported Python language server found on remote host",
  "details": {
    "tried": ["basedpyright-langserver", "pyright-langserver", "pylsp", "jedi-language-server"]
  }
}
```

## Shell Compatibility

Primary target:

- Linux remote host with POSIX shell

MVP assumptions:

- `sh` is available
- Python is installed
- a supported language server is installed or installable

## Search Dependency Check

Bootstrap may also detect whether `rg` exists and report:

```json
{
  "search": {
    "rgAvailable": true
  }
}
```

This allows the UI to enable or disable remote search features cleanly.
