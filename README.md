# ssh-remote-core

The shared core of [pi-ssh-remote](https://github.com/arbitropy/pi-ssh-remote) (the pi extension) and
[cc-ssh-remote](https://github.com/arbitropy/cc-ssh-remote) (the Claude Code plugin). It is a library: it has no tools, commands
or UI of its own.

It provides:

- an OpenSSH transport: logins shared through ControlMaster sockets (one login serves every session and process), and the
  askpass prompt bridge that lets a host-key, password or passphrase question reach the user through the product's own UI or a desktop dialog;
- the project catalog (`ssh-remote-config.json`): named remote projects with an ssh command, a directory, a guard and notes;
- guards: the read-only command classifier and the confirm/readonly policies;
- remote exec, search (grep and find), file copy between projects, and git status for the local and remote projects;
- project memory and project instructions (AGENTS.md and CLAUDE.md discovery on the remote side).

## Modules

Import them as `ssh-remote-core/<name>`; each maps to `src/<name>.ts` for types and `dist/<name>.js` at run time.

| Module | What it holds |
|---|---|
| `ssh/openssh` | the OpenSSH transport, `createOpenSsh`, `SshLoginError` |
| `ssh/binary` | OpenSSH version check, control directory, desktop prompt detection |
| `ssh/config` | `parseSshCommand`, `poolKey` |
| `ssh/login-errors` | login failure classification and messages |
| `ssh/verify` | login and directory checks for saving a project |
| `ssh/askpass-helper.mjs` | the helper OpenSSH runs as SSH_ASKPASS (a file, not an importable module) |
| `catalog` | the project catalog, fields, guards, output limits, forwards |
| `memory` | per-project memory |
| `context` | AGENTS.md / CLAUDE.md discovery and the switch context text |
| `exec` | remote exec, SFTP helpers, atomic remote writes |
| `pool` | the connection pool and cwd resolution |
| `guard` | the read-only command classifier and guard messages |
| `remote-search` | grep and find scripts, output parsing and limits |
| `copy`, `transfer` | copy arguments and endpoints, and the copy itself |
| `gitstatus` | git status scripts and comparison |
| `truncate`, `shell`, `atomic-write` | small helpers |

`harness/` (shipped in the package) holds the mock sshds and test helpers the products reuse: see `harness/README.md`.

## How the products depend on it

Both products depend on a git tag of this repository, for example `"ssh-remote-core": "github:arbitropy/ssh-remote-core#v0.1.0"`.
`dist/` is committed, so installing needs no TypeScript compile. Sources stay in `src/` and `exports` points `types` at them.

## Development

    npm install
    npm run build          # src/**/*.ts -> dist/**/*.js (esbuild, unbundled); commit the result
    harness/mock-env.sh up
    npm test               # includes a test that dist/ is up to date
    harness/mock-env.sh down

To work on the core with a product: run `npm link` here, then `npm link ssh-remote-core` in the product (or use `file:../ssh-remote-core`).
To release: update `CHANGELOG.md`, bump the version in `package.json`, run `npm run build` and `npm test`, commit, then create the
annotated tag `v<version>`. Bump the tag in the products' `package.json` afterwards.
