# Qore for Visual Studio Code

Full [Qore](https://qore.org/) language support for Visual Studio Code, Cursor, VSCodium, and other Open VSX
editors — powered by Qore 3.0's integrated Qore Language Server (`QLS`) and debug adapter (`qdbg-vsc-adapter`).

> **Qore 3.0+ required:** Version 0.9.0 requires Qore 3.0 or newer. For Qore 2.x, install version **0.8.4**
> (*Extensions → Qore → Install Specific Version...*). See [CHANGELOG.md](CHANGELOG.md) for release notes.

![VS Code paused at a breakpoint in a Qore function: the variables show that one order's amount is the string 80, the editor shows the values inline, and the debug console confirms the type.](images/vscode-debug.png)

## Features

- **Editing**: Syntax highlighting and semantic tokens for Qore 3 (`enum`, `typedef`, `hashdecl`, `char`/`buffer`,
  streaming operators, `@assert`, `@debug`), completion, signature help, inlay hints, document/range/on-type
  formatting, snippets, folding, doc-comment continuation, and bracket/indentation rules.
- **Navigation**: Go to definition, type definition, and implementation; find references, reference-count code
  lenses, rename, call and type hierarchies, and document/workspace symbol search across all 16 Qore/Qorus
  source extensions (`.q`, `.ql`, `.qc`, `.qm`, `.qr`, `.qtest`, `.qclass`, `.qconn`, `.qwf`, `.qsd`, `.qfd`,
  `.qjob`, `.qconst`, `.qsm`, `.qstep`, `.qmc`).
- **Diagnostics**: Live parse and type diagnostics (`qore --parse-only` on standalone scripts, or fast AST-only
  syntax checks via `qore.diagnostics`) with hints and quick fixes.
- **Debugging**: Launch local Qore scripts or attach to remote debug servers (`qdbg-server` or Qorus) with
  breakpoints, call stacks, variable inspection (including hexadecimal integer display), inline values,
  multi-thread stop/continue control, and Debug Console evaluation.
- **Running**: One-click **Run Current Qore File** (automatically passes `--enable-debug` for `.qtest` files)
  and **Debug Current Qore File** directly from the editor without creating a `launch.json`.

![VS Code showing two Qore parse errors as you type: an int assigned to a string variable, and a misspelled function with the suggestion to call total instead.](images/vscode-diagnostics.png)

## Quick Start

1. Install **Qore 3.0 or newer** — see [qore.org/install](https://qore.org/install/).
2. Install the **Qore** extension from the VS Code Marketplace or Open VSX Registry.
3. Open a `.qr` (or `.q`, `.qtest`, `.qm`, etc.) file — the status bar shows **Qore 3.0.x** once QLS is ready.
4. Click the **Play** button in the editor title bar to run the file, or press **`F5`** to debug it immediately
   (no `launch.json` required).

## Requirements

- **Linux (Debian/Ubuntu, Fedora/RHEL/openSUSE)**: Install Qore 3.0+ from [qore.org/install](https://qore.org/install/).
  The `qore` package pulls `qore-stdlib` (including `astparser` and the integrated `QLS` module). For debugging,
  also install the separate **`qore-debug-tools`** package (provides `qdbg-vsc-adapter`, `qdbg-server`, and
  `qdbg-remote`).
- **macOS**: Install via Homebrew (`brew install qoretechnologies/qore/qore`; use `--HEAD` before the 3.0.0
  release) or build from source. When VS Code is launched from the Dock/Finder without shell `PATH` entries,
  the extension automatically checks `/opt/homebrew/bin/qore`, `/usr/local/bin/qore`, and `/usr/bin/qore`.
- **Windows**: Native Windows packages are not supported; use WSL with the Linux packages.

## Debugging

Press **`F5`** on any open Qore file to launch and debug it right away, or create a `launch.json` in the
**Run and Debug** view with `"type": "qore"`:

- **`"request": "launch"`**: Starts a local Qore script (`program`) with optional `args` (`ARGV`), `cwd`,
  `env`, `define`, `parseOptions`, `timeZone`, `stopOnEntry`, and `stopAllThreads`.
- **`"request": "attach"`**: Connects to a Qore debug server such as `qdbg-server` or Qorus (`connection`, e.g.
  `ws://localhost:8001/debug`, and `program` name or ID). Servers requiring a token (`qdbg-server -k`) accept
  `"headers": [{"name": "Authorization", "value": "Bearer <token>"}]`.

Interactive prompts are available as command variables: `${command:AskForFilename}` opens a workspace Qore file
picker for *launch* configurations, and `${command:AskForConnection}` / `${command:AskForProgram}` prompt for
the debug server and remote program ID of an *attach* configuration.

When a thread pauses at a breakpoint or is paused, the other threads pause at their next statement and
`Continue` resumes them all together; set `"stopAllThreads": false` to pause only the thread that stopped.
Stopping a launched script ends it (including threads waiting on locks or input); disconnecting from an attached
program leaves it running. Restarting relaunches the script with the same breakpoints. Integers can be displayed
in hexadecimal where VS Code offers it. In the Debug Console, lines starting with a `qdbg` command (such as
`thread list`) run that command.

```jsonc
{
    "version": "0.2.0",
    "configurations": [
        {
            "type": "qore",
            "request": "launch",
            "name": "Ask for file name",
            "program": "${command:AskForFilename}"
        },
        {
            "type": "qore",
            "request": "attach",
            "name": "Ask for connection and program",
            "connection": "${command:AskForConnection}",
            "program": "${command:AskForProgram}"
        },
        {
            "type": "qore",
            "request": "launch",
            "name": "Launch test-basic.qr",
            "program": "${workspaceFolder}/test-basic.qr",
            "args": ["--verbose"],
            "cwd": "${workspaceFolder}",
            "stopOnEntry": false
        },
        {
            "type": "qore",
            "request": "attach",
            "name": "Attach remote debug server",
            "connection": "ws://localhost:8001/debug",
            "program": "test-program"
        }
    ]
}
```

## Commands and Settings

### Commands

Click the **Qore** status bar item to open a quick menu, or run commands from the Command Palette:

| Command | Description |
| --- | --- |
| **Qore: Run Current Qore File** | Runs the active Qore file as a VS Code task (passes `--enable-debug` for `.qtest` files). Also available from the editor title play button and context menu. |
| **Qore: Debug Current Qore File** | Starts a `launch` debug session for the active Qore file. Also available from the editor context menu. |
| **Qore: Restart Language Server** | Restarts the Qore Language Server (QLS); also triggered automatically when Qore or `libqore` is reinstalled. |
| **Start / Stop Qore Language Server (QLS)** | Starts or stops the QLS language server process. |
| **Qore: Show Environment & Diagnostics** | Prints resolved Qore/adapter paths, version, QLS status, and effective environment to the **Qore** Output channel. |
| **Qore: Select Qore Executable...** | Validates and saves a Qore 3.0+ interpreter path to User settings. |
| **Qore: Install Qore 3.0...** | Opens [qore.org/install](https://qore.org/install/). |

### Settings

| Setting | Default | Description |
| --- | --- | --- |
| `qore.executable` | `"qore"` | Path to the Qore 3.0+ interpreter. Leave as `"qore"` to search `PATH` and standard install directories. Restricted in untrusted workspaces. |
| `qore.useQLS` | `true` | Enable or disable Qore Language Server (QLS). |
| `qore.diagnostics` | `null` (`"qore"`) | `"qore"` runs full `qore --parse-only` checks on standalone scripts; `"syntax"` runs fast AST syntax checks only. Restarts QLS on change. |
| `qore.index.excludeDirs` | `null` (QLS defaults) | Glob patterns (`*`, `?`) for directory names skipped during workspace indexing (defaults: `.git`, `.hg`, `.svn`, `.claude`, `.vscode-test`, `node_modules`, `build`, `build-*`). Restarts QLS on change. |
| `qore.index.maxFileSize` | `null` (8 MiB) | Maximum Qore source file size in bytes to index (`0` = no limit). Restarts QLS on change. |
| `qore.index.treeCacheSize` | `null` (8 MiB) | Source-byte budget for caching syntax trees of unopened files (`0` disables caching). Restarts QLS on change. |
| `qore.moduleDir` | `[]` | Extra directories prepended to `QORE_MODULE_DIR` for QLS, debugging, and running files. Restricted in untrusted workspaces; restarts QLS on change. |
| `qore.env` | `{}` | Extra environment variables for QLS, debugging, and run tasks (e.g. `LD_LIBRARY_PATH`, `QORE_CONNECTION_PROVIDERS`). Restricted in untrusted workspaces; restarts QLS on change. |
| `qore.debugAdapter` | `null` | Path to `qdbg-vsc-adapter`. If unset, searches beside the extension, beside `qore.executable`, then `PATH`. Restricted in untrusted workspaces. |
| `qore.logging` | `false` | Enable QLS file logging. |
| `qore.logFile` | `null` | QLS log file path (default `~/.qls.log` on Unix, `%AppData%\QLS\qls.log` on Windows). |
| `qore.logVerbosity` | `0` | QLS log verbosity (`0` to `2`). |
| `qore.appendToLog` | `false` | Append to the QLS log file instead of overwriting it on restart. |

## Troubleshooting

- **Environment check**: Run **Qore: Show Environment & Diagnostics** (or click the **Qore** status bar item) to
  inspect the resolved `qore` binary, Qore version, QLS status, and `qdbg-vsc-adapter` path in the **Qore**
  Output channel.
- **QLS logs**: Enable `qore.logging` and set `qore.logVerbosity` to `1` or `2` to capture QLS protocol logs.
- **Restricted Mode (Workspace Trust)**: In untrusted workspaces, syntax highlighting, snippets, and editor
  rules stay active, while QLS, debugging, and running files are disabled until the workspace is trusted.
- **macOS Dock / Finder `PATH`**: GUI-launched VS Code often omits Homebrew paths from `PATH`. Leave
  `qore.executable` as `"qore"` to let the extension auto-detect `/opt/homebrew/bin/qore` or
  `/usr/local/bin/qore`, or use **Qore: Select Qore Executable...**.

## Links

- [Qore website & installation](https://qore.org/)
- [QLS module in Qore 3](https://github.com/qoretechnologies/qore/tree/develop/qlib/QLS)
- [Issue tracker](https://github.com/qoretechnologies/qore-vscode/issues)
- [Changelog](CHANGELOG.md)
- [License (MIT)](LICENSE.txt)

## Development

Use Node 24 for builds and tests (`.nvmrc` selects it):

```bash
nvm use
npm ci
npm test
npm run package
```

To test against an uninstalled Qore 3 build in VS Code, configure `qore.executable`, `qore.moduleDir`, and
`qore.env` in User settings:

```json
{
    "qore.executable": "/path/to/qore/build/qore",
    "qore.moduleDir": [
        "/path/to/qore/build/modules/astparser",
        "/path/to/qore/build/modules/reflection",
        "/path/to/qore/build/modules/json",
        "/path/to/qore/qlib"
    ],
    "qore.env": {
        "LD_LIBRARY_PATH": "/path/to/qore/build"
    }
}
```

Run the live Qore 3 / QLS integration test with:

```bash
QORE_TEST_EXECUTABLE=/path/to/qore/build/qore \
LD_LIBRARY_PATH=/path/to/qore/build \
QORE_MODULE_DIR=/path/to/qore/build/modules/astparser:/path/to/qore/build/modules/reflection:/path/to/qore/build/modules/json:/path/to/qore/qlib \
npm run test:qore3
```
