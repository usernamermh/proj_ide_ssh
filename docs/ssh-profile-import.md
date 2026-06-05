# SSH Profile Import

## Goal

Automatically import remote host definitions from a local SSH config-style file and turn them into IDE environments with minimal manual setup.

Current target input:

- `C:\Users\YZS\.ssh\config_common.txt`

## Why This Needs a Custom Importer

The referenced file is not only a standard OpenSSH config. It also includes app-specific fields:

- `StartDir`
- `Password`

That means the IDE should not treat it as a pure pass-through to the OpenSSH parser. It should parse and normalize the file into its own internal host profile format.

## Supported Input Fields

### Standard SSH-like fields

- `Host`
- `HostName`
- `User`
- `Port`
- `ProxyJump`
- `IdentityFile`

### Custom extension fields

- `StartDir`
- `Password`

## Example Source Entry

```sshconfig
Host 22_10316
    User renminhui
    HostName 10.10.20.22
    Port 10316
    StartDir "/data2/unisound/renminhui"
    Password "******"
```

## Internal Profile Shape

```ts
type ImportedSshProfile = {
  sourceConfigPath: string;
  hostAlias: string;
  hostName: string;
  user?: string;
  port?: number;
  proxyJump?: string;
  identityFile?: string;
  startDir?: string;
  importedPassword?: string;
  importedAt: string;
};
```

## Environment Record Shape

```ts
type EnvironmentRecord = {
  id: string;
  label: string;
  source: "imported" | "manual";
  sourceConfigPath?: string;
  hostAlias: string;
  hostName: string;
  user: string;
  port: number;
  proxyJump?: string;
  authMode: "password" | "ssh-key" | "agent" | "auto";
  defaultWorkspacePath?: string;
  preferredPythonPath?: string;
  credentialRef?: string;
  importedAt?: string;
  lastUsedAt?: string;
};
```

## Parsing Rules

- trim comments and empty lines
- a `Host` line starts a new record
- indented key-value lines belong to the current host
- quoted values should be unquoted
- field names should be treated case-insensitively
- repeated host aliases should be treated as last-write-wins for MVP

## Normalization Rules

- `Host` becomes `hostAlias`
- `HostName` becomes `hostName`
- missing `Port` defaults to `22`
- `StartDir` becomes `defaultWorkspacePath`
- `Password` is treated as an import-only secret source

## Credential Strategy

### Import behavior

- importer may read the custom `Password` field
- the app should try to store it into Windows Credential Manager immediately
- once stored successfully, the runtime should prefer the credential-manager reference

### UI behavior

- imported passwords must be masked
- the user should be told whether a credential was imported, missing, or migrated
- the UI should allow replacing password auth with key auth later

### Logging behavior

- do not log secret values
- logs may mention only:
  - host alias
  - hostname
  - auth mode
  - whether a secret was imported successfully

## Import Workflow

1. user chooses or confirms the config file path
2. importer reads the file
3. parser extracts host entries
4. importer normalizes them into environment records
5. credentials are migrated into OS secret storage where possible
6. imported environments appear in the host switcher
7. user can click one environment and connect immediately

## Error Handling

### Malformed entry

- skip the broken host entry
- surface host alias and line number if possible

### Missing password and no key

- import the profile anyway
- mark auth state as incomplete
- ask for a password only at connect time

### Missing `StartDir`

- allow connect
- prompt for workspace path after connection

### Unknown field

- preserve it in raw metadata only if useful later
- otherwise ignore it without failing import

## Security Notes

- plain text `Password` is tolerated for compatibility, not encouraged as the long-term storage model
- the product should gradually steer users toward SSH keys or OS secret storage
- importing a config file should never silently export secrets elsewhere

## Test Cases

- import one plain host entry
- import many host entries
- import host entries with `ProxyJump`
- import host entries with empty `Password`
- import quoted `StartDir`
- import duplicate host aliases
- import malformed spacing

## Sample Connect Resolution

When the user selects `22_10316`, the app resolves:

- host alias: `22_10316`
- hostname: `10.10.20.22`
- port: `10316`
- user: `renminhui`
- initial workspace: `/data2/unisound/renminhui`
- auth: Windows Credential Manager secret if available, otherwise imported password, otherwise prompt
