# Changelog

## 0.9.1

- Adds the **Qore: Restart Language Server** command (`qore-vscode.restartQLS`) to restart QLS on demand (#50).
- Watches the active `qore` executable and its `libqore` shared library (including symbolic links and parent
  directories) via file-system watches with no polling, and automatically restarts QLS once changes settle (10 s
  quiet window) and the new Qore starts and loads QLS cleanly; if the new Qore cannot start or times out, the
  existing language server stays running and a single warning is shown (#50).

## 0.9.0 (Qore 3.0 release)

- Requires Qore 3.0 or newer and validates the configured interpreter version asynchronously without blocking
  extension-host activation.
- Automatically probes standard install directories (`/opt/homebrew/bin/qore`, `/usr/local/bin/qore`,
  `/usr/bin/qore`) when `qore.executable` is left at `'qore'` and `PATH` has no Qore 3.0+ binary.
- Distinguishes missing Qore, Qore 2.x upgrades, missing `QLS` (`qore-stdlib`), and missing `qdbg-vsc-adapter`
  (`qore-debug-tools`), with actionable prompts to open `https://qore.org/install/` or select an executable.
- Declares `extensionKind: ["workspace"]` and limited Workspace Trust support (`capabilities.untrustedWorkspaces`)
  so Restricted Mode keeps syntax highlighting without spawning external processes.
- Adds a Qore status bar item and quick menu, `Restart Qore Language Server (QLS)`, `Qore: Show Environment &
  Diagnostics`, `Qore: Run Current Qore File` (with `--enable-debug` for `.qtest` files), `Qore: Debug Current
  Qore File`, `Qore: Select Qore Executable...`, and `Qore: Install Qore 3.0...` commands.
- Adds `qore.diagnostics` (`"qore"` or `"syntax"`), `qore.moduleDir`, `qore.env`, and launch `cwd`/`env`
  settings, plus `hashdecl`, `const`, `qtest`, and `module` snippets.
- Fixes `AskForFilename` and `AskForProgram` debug prompts (returning workspace file paths and remote
  program IDs, and cancelling cleanly), reconfigures the debugger live on `qore.executable` /
  `qore.debugAdapter` changes, logs the debug adapter command in a short form, and implies verbosity 1 when
  `logFilename` is set.
- Removes the unimplemented `programExplorer` debug view, fixes locale loading (`vscode.env.language`), and
  broadens `#!` shebang detection.
- Adds GitHub Actions CI (`npm test`, `npm run lint`, `npm run package`).
- Migrated from the bundled `qls` submodule to Qore's integrated `QLS` module, including its integrated
  `astparser` dependency.
- Launches `QLS::QLSServer` with the configured Qore interpreter directly, without a shell or a separate
  PATH-selected wrapper.
- Makes language-client startup, readiness, shutdown, API requests, and configuration restarts deterministic.
- Uses LSP notifications and canonical URIs for synthetic document-symbol requests.
- Adds `.qr` and synchronizes all 16 Qore/Qorus source extensions with QLS and astparser.
- Adds Qore 3 syntax highlighting and snippets for enums, typedefs, character and buffer types, Unicode
  escapes, streaming operators, `@assert`, and `@debug`.
- Updates the Node 24 build/test/package toolchain and adds unit and live Qore 3/QLS integration coverage.
- Removes the obsolete Qore 1.16 packaged-runtime installer.
- Registers the `qls.showReferences` command used by QLS reference-count code lenses (#36).
- The `getDocumentSymbols()` API closes documents that it opens in QLS and queries documents open in the editor
  directly, so QLS does not keep their syntax trees (#37).
- Adds the `qore.index.excludeDirs`, `qore.index.maxFileSize` and `qore.index.treeCacheSize` settings, sent to QLS
  as initialization options (#40).
- Declares the QLS `documentation` semantic token modifier (#46).
- Adds word, indentation, doc-comment continuation, folding-region and bracket-colorization rules, and does not
  auto-close quotes in strings and comments (#47).
- Activates when the workspace contains Qore source files (#48).
- Unit test scripts run on Node 24; adds `.nvmrc`.
- A launched program runs until it reaches a breakpoint, as in other debuggers; the `stopOnEntry` launch setting,
  which the Qore 3.0 debug adapter supports, stops it at its first statement.
- The debug adapter of the Qore installation of `qore.executable` is used before one found in `PATH`, such as the copy
  of another installation.
- When a thread stops, all threads stop, and `Continue` continues them all; the `stopAllThreads` launch and attach
  setting set to `false` stops only the thread that stops.

## 0.8.4

- fixed bugs when there were UNIX socket files in directories to be scanned

## 0.8.3

- fixed bugs in the Qore Language Server when there are unreadable files in the directory to be scanned

## 0.8.2

- (Really) fixed the bug where the extension reported that Qore was not available when installed manually by updating to use the latest internal VSCode APIs

## 0.8.1

- Updated the module to use a Qore package build for macOS Catalina for x86_64 for maximum backwards compatibility

## 0.8.0

- Fixed a bug where the extension reported that Qore was not available when installed manually
- Updated Qore packages to use v1.16.0

## 0.7.7

- Updated qls to avoid warnings with newer versions of Qore

## 0.7.6

- Added Qore language icon to all associated Qore files

## 0.7.4

* Bump y18n from 4.0.0 to 4.0.3 (dependabot)

## 0.7.3

* Fixed automatic installation of Qore language on Windows

## 0.7.1

* Added isLangClientAvailable() to the API.
* Added the timeout argument to the API function getDocumentSymbols() - it is no longer fixed.

## 0.7.0

* Updated NPM packages to newer versions.
* Internal changes.

## 0.6.0

* Internal updates to installation of Qore VSCode Package.
* Added Qore VSCode Package for Mac OS X.
* Updated Qore VSCode Package version to 0.9.4.1.
* Made "debug adapter not found" show up in log only, instead of as an error notification.

## 0.5.3

* Updated Windows Qore VSCode Package version to 0.9.4.

## 0.5.2

* Added `.qmc` as a Qore file extension.

## 0.5.1

* Make getDocumentSymbols exported API available even when debugging is unavailable.
* Correctly handle non-string URIs in getDocumentSymbols call parameters.

## 0.5.0

* Big refactoring.
* Fixed debugging when using Qore VSCode package for Windows.
* QLS is more robust now with added validation steps.
* Vulnerability fix in https-proxy-agent npm package.

## 0.4.3

* Fixed internal parameter name in QLS.

## 0.4.2

* Added user commands for (re)installing and updating Qore VSCode package for Windows.
* Added user commands for starting and stopping QLS.

## 0.4.1

* Added auto-install of Qore VSCode package for Windows.

## 0.4.0

* Debugging support
* Find Qore script in extension dir and environment PATH.

## 0.3.3

* Fixed handling of errors happening during reading of workspace root.

## 0.3.2

* Optimized Qore syntax file.

## 0.3.1

* Fixed path and URI handling on MS Windows.
* Qore language server updated.

## 0.3.0

* Path to Qore language interpreter can be specified in settings.
* Added support for MS Windows.

## 0.2.9

* Added support for `transient` keyword syntax highlighting.

## 0.2.8

* Added support for ranges and new immediate typed hash declarations.

## 0.2.7

* Basic code snippets added.

## 0.2.6

* Added syntax highlighting for the `auto` type.

## 0.2.5

* Fixed QLS crashes caused by VS Code trying to open non-local files.
* Along with new Qore 0.8.13.1 range operator is supported.

## 0.2.4

* Configuration settings now have `window` scope and therefore cannot be defined on a per-workspace basis.

## 0.2.3

* Fixed QLS crash when hovering superclass names.

## 0.2.2

* Removed left-over QLS debug prints.

## 0.2.1

* Fixed potential QLS crash.

## 0.2.0

* Added syntax highlighting for function names.
