# ssh-remote-core test harness

Shared by this repository's tests and by the products built on it (pi-ssh-remote, cc-ssh-remote), which use it
from `node_modules/ssh-remote-core/harness/`. It builds three local mock SSH servers and everything around them; it
knows nothing about pi or Claude Code (products wrap it for their own setup, such as pi's `models.json`).

## Mock environment

    harness/mock-env.sh up [--no-known-hosts]   # start sshds, (re)build fixtures; idempotent
    harness/mock-env.sh status
    harness/mock-env.sh down
    harness/mock-env.sh reset-state             # drop ssh-remote-config.json, memories, sessions in $MOCK_STATE_DIR
    harness/mock-env.sh flow                    # rebuild the bug-flow fixture from scratch (needs `up` first)
    harness/mock-env.sh prod-sum                # checksum of the prod app tree (without .git)
    harness/mock-env.sh logout-all DIR...       # end every shared login whose socket is under DIR (or DIR/ssh-remote)
    eval "$(harness/mock-env.sh env)"           # export HOME, MOCK_ROOT, MOCK_STATE_DIR, SSH_REMOTE_SSH_CONFIG, MOCK_LOCAL_PROJECT

Defaults: `MOCK_ROOT=/tmp/pi-ssh-mock`, `MOCK_STATE_DIR=$MOCK_ROOT/agent`.

Servers (127.0.0.1, non-root sshd as the current user, pubkey only): `prod:2231`, `staging:2232`,
`bench:2233`. `echo $MOCK_HOST` on a remote prints the server name (sshd `SetEnv`). The remote
login home is your real home dir; project trees live under `$MOCK_ROOT/hosts/<name>/app`.

SSH aliases in the fake HOME (`$MOCK_ROOT/home/.ssh/config`): `mock-prod`, `mock-staging`,
`mock-bench` (key `keys/client`), and `mock-prod-enc` (same server as prod, key `keys/client_enc`,
passphrase `testpass`).

Known hosts: the OpenSSH client config in the fake HOME gives each alias `UserKnownHostsFile $MOCK_ROOT/home/.ssh/known_hosts`
(`GlobalKnownHostsFile /dev/null`, `IdentityAgent none`); `up` writes the three host keys there. `up --no-known-hosts`
leaves it empty so the first connection asks the host-key question (answered through SSH_ASKPASS). The legacy
`$MOCK_STATE_DIR/ssh-remote-known-hosts.json` is still written; it only feeds the legacy auto-trust now. OpenSSH ignores
`$HOME` for its config, so every run exports `SSH_REMOTE_SSH_CONFIG=$MOCK_ROOT/home/.ssh/config` (`mock-env.sh env`
prints it) and uses a temp `XDG_RUNTIME_DIR` for the shared-login sockets; `mock-env.sh logout-all DIR...` ends any left
over. The sshds run with `PerSourcePenalties no` (when supported) because tests fail logins on purpose.
No `ssh-remote-config.json` is created; tests add projects themselves.

## Hiding the mock trees from the local side

`isolate.sh CMD...` runs a command with an empty tmpfs mounted over `$MOCK_ROOT/hosts` (unprivileged user
namespaces; the uid/gid are mapped back so files keep their owner). The mock sshds run outside that mount
namespace and still see the real trees, so inside it remote files can be reached only over SSH, and an agent that
forgets to use the remote tools sees an empty directory instead of silently working on the local copy.

## Other files

- `ssh-helpers.mjs`: `MOCK`, `SSH_CONFIG`, `KNOWN_HOSTS`, `probe(port)`, `exitMasters(dir)`, `sshEnv()` and
  `startPrivateSshd(dir)` (a key-only sshd on an ephemeral port that counts authentications).
- `password-sshd.mjs`: `startPasswordSshd()`, a password-only test server built on ssh2.

## Fixtures

| Tree | Marker |
|---|---|
| `hosts/prod/app` | `PROD-MARKER-7731` (AGENTS.md); also `CLAUDE.md`: "Production rules: never restart services without approval." |
| `hosts/staging/app` | `STAGING-MARKER-7731` |
| `hosts/bench/app` | `BENCH-MARKER-7731` |
| `local/project` (the products' cwd) | `LOCAL-MARKER-4410` |

Each remote app is a git repo (one commit) with `src/app.py` (has `def handle_payment(`),
`src/api/{__init__,views}.py`, `node_modules/junk.js` (must be excluded by find/grep), `big.txt` (~40 KB),
and `logs/error.log` (2000 lines; line 1500 = `ERROR PaymentGateway timeout ref=<name>-1500`).

### Bug-flow fixture

`mock-env.sh flow` always rebuilds it into the pre-fix state (running it twice gives the same result):

- origin: bare repo `flow/origin.git` (HEAD `main`)
- local repo: `local/project` (`origin` = that bare repo; HEAD "add payments", `src/payments.py` has `GATEWAY_TIMEOUT = 5`)
- staging clone: `hosts/staging/flow` (clone of origin, committer configured)
- clue: prod `hosts/prod/app/logs/error.log` line 2001, which says the gateway needs timeouts of at least 20s
