/* extension.ts Copyright 2026 Qore Technologies, s.r.o. */

import { spawnSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import * as gettext_parser from 'gettext-parser';
import { homedir } from 'os';
import { basename, join } from 'path';
import { t, addLocale, useLocale } from 'ttag';
import {
    CancellationToken,
    commands,
    ConfigurationTarget,
    debug,
    DebugAdapterDescriptor,
    DebugAdapterDescriptorFactory,
    DebugAdapterExecutable,
    DebugConfiguration,
    DebugConfigurationProvider,
    DebugSession,
    env,
    ExtensionContext,
    Position,
    ProcessExecution,
    ProviderResult,
    StatusBarAlignment,
    StatusBarItem,
    Task,
    tasks,
    TaskScope,
    ThemeColor,
    Uri,
    window,
    workspace,
    WorkspaceFolder
} from 'vscode';

import {
    buildProgramQuickPickItems,
    getExecutableArguments as buildExecutableArguments,
    pickDebugFilename,
    pickDebugProgramId,
    promptDebugConnection,
    redactDebugArgs,
    redactUrlCredentials,
    resolveAttachConnection,
} from './debugHelpers';
import {
    DocumentSymbolReturnType,
    getDocumentSymbolsImpl,
    QoreTextDocument,
} from './documentSymbols';
import {
    buildConfiguredEnvironment,
    buildRunFileArgs,
    computeQlsState,
    formatDiagnosticsReport,
    mergeStringEnv,
    resolveRunFileCwd,
} from './environment';
import { QLS_DIAGNOSTICS_SETTING, QLS_INIT_SETTINGS } from './initializationOptions';
import { QLSManager } from './QLSManager';
import { QoreLaunchConfig } from './QoreLaunchConfig';
import { QORE_SOURCE_EXTENSIONS } from './qore3';
import {
    DEBUG_COMMAND_MAX_OUTPUT_BYTES,
    DEFAULT_PROBE_TIMEOUT_MS,
    probeDebuggerAsync,
    probeQLSAsync,
    probeQoreExecutable,
    runProbeAsync,
} from './qoreChecks';
import {
    discoverQore3,
    DISMISS_INSTALL_PROMPT_KEY,
    formatInstallIssueMessage,
    QORE_INSTALL_URL,
    QoreInstallIssue,
} from './qoreDiscovery';
import {
    formatRestartFailureMessage,
    QoreInstallWatcher,
} from './qoreInstallWatch';
import * as msg from './qore_message';
import { SHOW_REFERENCES_COMMAND, showReferences } from './showReferences';
import { findScript } from './utils';

const MAX_WORKSPACE_FILE_PICKS = 1000;

let qlsManager: QLSManager = new QLSManager();
let qoreLaunchCfg: QoreLaunchConfig | undefined = undefined;
let qoreVersion: string | undefined = undefined;
let debugAdapter: string = 'qdbg-vsc-adapter';
let debuggerAvailable: boolean = false;
let extensionPathGlobal: string = '';
let activeProbeAbort: AbortController | undefined = undefined;
let probeGeneration: number = 0;
let qlsProbeAbort: AbortController | undefined = undefined;
let qlsGeneration: number = 0;
let debuggerProbeAbort: AbortController | undefined = undefined;
let debuggerProbeGeneration: number = 0;
let activeDiscoveryPromise: Promise<void> | undefined = undefined;
let activeInitPromise: Promise<void> | undefined = undefined;
let installPromptShownInSession: boolean = false;
let pendingInstallIssue: QoreInstallIssue | undefined = undefined;
let lastInstallIssue: QoreInstallIssue | undefined = undefined;
let statusBarItem: StatusBarItem | undefined = undefined;
let qoreInstallWatcher: QoreInstallWatcher | undefined = undefined;
let installRestartWarningShown: boolean = false;

/*
    Fallback connection value passed between AskForConnection and AskForProgram
    when launch.json uses ${command:AskForConnection} and ${command:AskForProgram}.
*/
let currentConnection: string | undefined;

function setLocale(): void {
    const defaultLocale = 'en';
    let useDefaultLocale = false;
    let poFile: string | undefined = undefined;
    let locale = '';
    try {
        locale = (env.language || '').trim();
    } catch {
        locale = '';
    }

    const resolvePoFile = (candidate: string): string | undefined => {
        const file = join(__dirname, '..', 'lang', `${candidate}.po`);
        return existsSync(file) ? file : undefined;
    };

    if (locale) {
        poFile = resolvePoFile(locale) ?? resolvePoFile(locale.split('-')[0]);
        if (!poFile && locale !== defaultLocale) {
            useDefaultLocale = true;
            locale = defaultLocale;
            poFile = resolvePoFile(defaultLocale);
        }
    } else {
        useDefaultLocale = true;
        locale = defaultLocale;
        poFile = resolvePoFile(defaultLocale);
    }

    if (!poFile) {
        msg.log('Language file not found; using built-in strings');
        return;
    }

    try {
        const translationObject = gettext_parser.po.parse(readFileSync(poFile));
        addLocale(locale, translationObject);
        useLocale(locale);
        if (useDefaultLocale) {
            msg.log(t`UsingDefaultLocale ${locale}`);
        } else {
            msg.log(t`UsingLocaleSettings ${locale}`);
        }
    } catch (err) {
        msg.log(`Failed to load locale '${locale}': ${String(err)}`);
    }
}

function getConfiguredQoreExecutable(): string {
    const configured = workspace.getConfiguration('qore').get<string>('executable', 'qore');
    return (configured || '').trim() || 'qore';
}

function getConfiguredLaunchEnv(): Record<string, string> | undefined {
    const qoreConfig = workspace.getConfiguration('qore');
    return buildConfiguredEnvironment(
        qoreConfig.get<string[]>('moduleDir'),
        qoreConfig.get<Record<string, string>>('env'),
    );
}

function getCurrentQlsState(): 'ready' | 'starting' | 'stopped' | 'disabled' | 'unavailable' {
    return computeQlsState({
        trusted: workspace.isTrusted,
        qlsReady: qlsManager.languageClientReady(),
        qlsStarted: qlsManager.started(),
        initInProgress: activeInitPromise !== undefined,
        hasQoreLaunchConfig: qoreLaunchCfg !== undefined,
        useQLS: workspace.getConfiguration('qore').get<boolean>('useQLS', true),
    });
}

function updateStatusBar(): void {
    if (!statusBarItem) {
        return;
    }
    if (!workspace.isTrusted) {
        statusBarItem.text = '$(shield) Qore (Restricted)';
        statusBarItem.tooltip = 'Qore Language Server and debugging are disabled in Restricted Mode.';
        statusBarItem.backgroundColor = undefined;
        statusBarItem.show();
        return;
    }
    const state = getCurrentQlsState();
    if (state === 'starting') {
        statusBarItem.text = '$(sync~spin) Qore...';
        statusBarItem.tooltip = 'Checking Qore 3.0 environment and starting QLS...';
        statusBarItem.backgroundColor = undefined;
    } else if (state === 'ready') {
        statusBarItem.text = `$(check) Qore ${qoreVersion ?? '3.0'}`;
        statusBarItem.tooltip = `Qore ${qoreVersion ?? ''} (${qoreLaunchCfg?.getQoreExec() ?? 'qore'}) — QLS ready, debugger ${debuggerAvailable ? 'available' : 'unavailable'}. Click for options.`;
        statusBarItem.backgroundColor = undefined;
    } else if (state === 'unavailable' || lastInstallIssue) {
        statusBarItem.text = '$(warning) Qore';
        statusBarItem.tooltip = lastInstallIssue
            ? formatInstallIssueMessage(lastInstallIssue)
            : 'Qore 3.0+ not configured. Click for options.';
        statusBarItem.backgroundColor = new ThemeColor('statusBarItem.warningBackground');
    } else {
        statusBarItem.text = `$(circle-slash) Qore ${qoreVersion ?? '3.0'} (QLS off)`;
        statusBarItem.tooltip = `Qore ${qoreVersion ?? ''} (${qoreLaunchCfg?.getQoreExec() ?? 'qore'}) — QLS is stopped. Click for options.`;
        statusBarItem.backgroundColor = undefined;
    }
    statusBarItem.show();
}

function showDiagnosticsCommand(): void {
    const qoreConfig = workspace.getConfiguration('qore');
    const customEnv = qoreConfig.get<Record<string, string>>('env') ?? {};
    const effectiveEnv = qoreLaunchCfg?.getLaunchOptions().env ?? process.env;
    const report = formatDiagnosticsReport({
        trusted: workspace.isTrusted,
        configuredExecutable: getConfiguredQoreExecutable(),
        resolvedExecutable: qoreLaunchCfg?.getQoreExec(),
        qoreVersion,
        qlsState: getCurrentQlsState(),
        debugAdapter: resolveDebugAdapterPath(),
        debuggerAvailable,
        diagnosticsMode: workspace.getConfiguration().get<string | null>(QLS_DIAGNOSTICS_SETTING) ?? null,
        moduleDirs: qoreConfig.get<string[]>('moduleDir') ?? [],
        customEnvKeys: Object.keys(customEnv).sort(),
        effectiveModuleDir: effectiveEnv.QORE_MODULE_DIR,
        pathEnv: effectiveEnv.PATH,
    });
    msg.output.appendLine(report);
    msg.output.show(true);
}

async function showStatusMenuCommand(): Promise<void> {
    const items: Array<{label: string; description?: string; command: string}> = [];
    if (workspace.isTrusted) {
        if (qlsManager.started()) {
            items.push({label: '$(refresh) Restart Language Server', command: 'qore-vscode.restartQLS'});
            items.push({label: '$(debug-stop) Stop QLS', command: 'qore-vscode.stopQLS'});
        } else {
            items.push({label: '$(play) Start QLS', command: 'qore-vscode.startQLS'});
        }
    }
    items.push({label: '$(output) Show Environment & Diagnostics', command: 'qore-vscode.showDiagnostics'});
    items.push({label: '$(folder-opened) Select Qore Executable...', command: 'qore-vscode.selectQoreExecutable'});
    items.push({label: '$(cloud-download) Install Qore 3.0...', command: 'qore-vscode.installQore'});

    const picked = await window.showQuickPick(items, {placeHolder: 'Qore Language Support'});
    if (picked) {
        await commands.executeCommand(picked.command);
    }
}

async function runCurrentFileCommand(): Promise<void> {
    if (!workspace.isTrusted) {
        msg.warning('Running Qore files requires a trusted workspace.');
        return;
    }
    const editor = window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'qore') {
        msg.warning('Open a Qore file to run it.');
        return;
    }
    if (editor.document.isUntitled) {
        msg.warning('Save the Qore file before running it.');
        return;
    }
    if (editor.document.isDirty) {
        const saved = await editor.document.save();
        if (!saved) {
            return;
        }
    }
    await waitForPromiseSlot(() => activeDiscoveryPromise);
    const qoreExec = qoreLaunchCfg?.getQoreExec() ?? getConfiguredQoreExecutable();
    const launchEnv = getConfiguredLaunchEnv();
    const filePath = editor.document.uri.fsPath;
    const folder = workspace.getWorkspaceFolder(editor.document.uri);
    const cwd = resolveRunFileCwd(folder?.uri.fsPath, homedir());
    const execution = new ProcessExecution(
        qoreExec,
        buildRunFileArgs(filePath),
        {
            cwd,
            ...(launchEnv ? {env: launchEnv} : {}),
        },
    );
    const task = new Task(
        {type: 'qore', file: filePath},
        folder ?? TaskScope.Workspace,
        `Run ${basename(filePath)}`,
        'qore',
        execution,
    );
    await tasks.executeTask(task);
}

async function debugCurrentFileCommand(): Promise<void> {
    if (!workspace.isTrusted) {
        msg.warning('Qore debugging requires a trusted workspace.');
        return;
    }
    const editor = window.activeTextEditor;
    if (!editor || editor.document.languageId !== 'qore') {
        msg.warning('Open a Qore file to debug it.');
        return;
    }
    if (editor.document.isUntitled) {
        msg.warning('Save the Qore file before debugging it.');
        return;
    }
    if (editor.document.isDirty) {
        const saved = await editor.document.save();
        if (!saved) {
            return;
        }
    }
    const folder = workspace.getWorkspaceFolder(editor.document.uri);
    await debug.startDebugging(folder, {
        type: 'qore',
        request: 'launch',
        name: 'Debug Current Qore File',
        program: editor.document.uri.fsPath,
    });
}

function resolveDebugAdapterPath(): string {
    const configuredAdapter = workspace.getConfiguration('qore').get<string>('debugAdapter');
    const adapterName = (configuredAdapter || '').trim() || 'qdbg-vsc-adapter';
    return findScript(extensionPathGlobal, adapterName, qoreLaunchCfg?.getQoreExec());
}

function hasOpenQoreDocument(): boolean {
    return workspace.textDocuments.some(doc => doc.languageId === 'qore');
}

async function waitForPromiseSlot(
    getSlot: () => Promise<void> | undefined,
    timeoutMs?: number,
): Promise<boolean> {
    const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
    while (true) {
        const pending = getSlot();
        if (!pending) {
            return true;
        }
        if (deadline !== undefined) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
                return false;
            }
            let timer: NodeJS.Timeout | undefined;
            const finished = await (async () => {
                try {
                    return await Promise.race([
                        pending.then(() => true, () => true),
                        new Promise<boolean>(resolve => {
                            timer = setTimeout(() => resolve(false), remaining);
                        }),
                    ]);
                } finally {
                    if (timer) {
                        clearTimeout(timer);
                    }
                }
            })();
            if (!finished) {
                return false;
            }
        } else {
            await pending.catch(() => undefined);
        }
        // If a newer run superseded `pending`, loop and wait for it too
        if (getSlot() === pending) {
            return true;
        }
    }
}

async function waitForInitialization(timeoutMs?: number): Promise<boolean> {
    return waitForPromiseSlot(() => activeInitPromise, timeoutMs);
}

async function selectQoreExecutableCommand(context: ExtensionContext): Promise<boolean> {
    const selected = await window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        openLabel: 'Select Qore 3.0+ Executable',
        title: 'Select Qore 3.0+ Executable',
    });
    if (!selected || selected.length === 0) {
        return false;
    }
    const candidatePath = selected[0].fsPath;
    const probe = await probeQoreExecutable(candidatePath, {shell: false}, DEFAULT_PROBE_TIMEOUT_MS);
    if (probe.status !== 'ok') {
        const issue: QoreInstallIssue = probe.status === 'unsupported-version'
            ? {kind: 'unsupported-version', executable: candidatePath, version: probe.version}
            : probe.status === 'timeout'
                ? {kind: 'timeout', executable: candidatePath}
                : {kind: 'error', executable: candidatePath, error: probe.status === 'error' ? probe.error : undefined};
        msg.warning(formatInstallIssueMessage(issue));
        return false;
    }

    const qoreConfig = workspace.getConfiguration('qore');
    const inspected = qoreConfig.inspect<string>('executable');
    const previousEffective = getConfiguredQoreExecutable();

    await context.globalState.update(DISMISS_INSTALL_PROMPT_KEY, false);
    installPromptShownInSession = false;
    pendingInstallIssue = undefined;
    // Save to User (Global) settings so it never modifies a repository's .vscode/settings.json
    await qoreConfig.update('executable', candidatePath, ConfigurationTarget.Global);

    const workspaceOverride = inspected?.workspaceFolderValue ?? inspected?.workspaceValue;
    if (workspaceOverride && workspaceOverride !== candidatePath) {
        msg.warning(
            `Saved '${candidatePath}' to User settings, but this workspace overrides 'qore.executable' with '${workspaceOverride}'.`,
        );
        return true;
    }

    msg.info(`Configured Qore ${probe.version} at '${candidatePath}'.`);
    // If the setting value did not change, onDidChangeConfiguration will not fire; re-initialize explicitly
    if (previousEffective === candidatePath) {
        await startQoreEnvironmentInit(context, {explicit: true, stopFirst: true});
    }
    return true;
}

async function showInstallGuidance(
    context: ExtensionContext,
    issue: QoreInstallIssue,
    explicit: boolean,
): Promise<void> {
    if (!explicit) {
        if (installPromptShownInSession) {
            return;
        }
        if (context.globalState.get<boolean>(DISMISS_INSTALL_PROMPT_KEY, false)) {
            return;
        }
        if (!hasOpenQoreDocument()) {
            pendingInstallIssue = issue;
            return;
        }
        installPromptShownInSession = true;
    }

    pendingInstallIssue = undefined;
    const message = formatInstallIssueMessage(issue);
    msg.log(message);

    const actions: string[] = ['Install Instructions'];
    if (issue.kind === 'not-found' || issue.kind === 'unsupported-version'
            || issue.kind === 'timeout' || issue.kind === 'error') {
        actions.push('Select Qore Executable...');
    }
    if (!explicit) {
        actions.push("Don't Ask Again");
    }

    const choice = await window.showWarningMessage(message, ...actions);
    if (choice === 'Install Instructions') {
        await env.openExternal(Uri.parse(QORE_INSTALL_URL));
    } else if (choice === 'Select Qore Executable...') {
        await selectQoreExecutableCommand(context);
    } else if (choice === "Don't Ask Again") {
        await context.globalState.update(DISMISS_INSTALL_PROMPT_KEY, true);
    }
}

async function refreshDebuggerAvailability(parentSignal?: AbortSignal): Promise<void> {
    debuggerProbeAbort?.abort();
    const controller = new AbortController();
    debuggerProbeAbort = controller;
    const generation = ++debuggerProbeGeneration;

    const onParentAbort = () => controller.abort();
    if (parentSignal) {
        if (parentSignal.aborted) {
            controller.abort();
            return;
        }
        parentSignal.addEventListener('abort', onParentAbort, {once: true});
    }

    try {
        const adapterPath = resolveDebugAdapterPath();
        debugAdapter = adapterPath;
        if (!workspace.isTrusted || !qoreLaunchCfg) {
            debuggerAvailable = false;
            return;
        }
        const probe = await probeDebuggerAsync(
            qoreLaunchCfg.getQoreExec(),
            adapterPath,
            qoreLaunchCfg.getLaunchOptions(),
            DEFAULT_PROBE_TIMEOUT_MS,
            controller.signal,
        );
        if (generation !== debuggerProbeGeneration || probe.aborted) {
            return;
        }
        debugAdapter = adapterPath;
        debuggerAvailable = probe.ok;
        if (!probe.ok) {
            msg.logPlusConsole(formatInstallIssueMessage({
                kind: 'adapter-missing',
                executable: qoreLaunchCfg.getQoreExec(),
                debugAdapter: adapterPath,
            }));
        }
    } finally {
        if (parentSignal) {
            parentSignal.removeEventListener('abort', onParentAbort);
        }
    }
}

function stopInstallWatcher(): void {
    qoreInstallWatcher?.dispose();
    qoreInstallWatcher = undefined;
    installRestartWarningShown = false;
}

function startInstallWatcher(
    launchCfg: QoreLaunchConfig,
    version: string | undefined,
    expectedGen: number,
    expectedQlsGen: number,
): void {
    stopInstallWatcher();
    const watcher = new QoreInstallWatcher({
        executable: launchCfg.getQoreExec(),
        launchOptions: launchCfg.getLaunchOptions(),
        currentVersion: version,
        log: message => msg.logPlusConsole(message),
        onRestartReady: async info => {
            if (!workspace.isTrusted || !qlsManager.started()
                    || expectedGen !== probeGeneration || expectedQlsGen !== qlsGeneration) {
                return false;
            }
            const qlsProbe = await probeQLSAsync(
                launchCfg.getQoreExec(),
                launchCfg.getLaunchOptions(),
                DEFAULT_PROBE_TIMEOUT_MS,
            );
            if (!workspace.isTrusted || !qlsManager.started()
                    || expectedGen !== probeGeneration || expectedQlsGen !== qlsGeneration) {
                return false;
            }
            if (!qlsProbe.ok && !qlsProbe.timedOut) {
                if (!installRestartWarningShown) {
                    installRestartWarningShown = true;
                    msg.warning(
                        `Qore installation changed to ${info.version} at '${info.resolvedExecutable}', `
                        + 'but the QLS module could not load. Keeping the existing Qore Language Server running.',
                    );
                }
                return false;
            }
            installRestartWarningShown = false;
            msg.logPlusConsole(
                `Qore installation changed (${info.previousVersion ?? 'unknown'} -> ${info.version}); `
                + 'restarting Qore Language Server.',
            );
            try {
                await qlsManager.stop();
                if (!workspace.isTrusted || expectedGen !== probeGeneration || expectedQlsGen !== qlsGeneration) {
                    return false;
                }
                qoreVersion = info.version;
                await qlsManager.startWithLaunchConfig(launchCfg);
                void refreshDebuggerAvailability().then(() => updateStatusBar()).catch(() => undefined);
                updateStatusBar();
                return true;
            } catch (error) {
                msg.error(`Failed to restart QLS after Qore installation change: ${String(error)}`);
                updateStatusBar();
                return false;
            }
        },
        onRestartFailed: info => {
            if (!installRestartWarningShown) {
                installRestartWarningShown = true;
                msg.warning(formatRestartFailureMessage(info));
            }
        },
    });
    qoreInstallWatcher = watcher;
    void watcher.start().then(() => {
        if (qoreInstallWatcher !== watcher || expectedGen !== probeGeneration || expectedQlsGen !== qlsGeneration) {
            watcher.dispose();
        }
    }).catch(err => {
        msg.logPlusConsole(`Failed to start Qore installation watcher: ${String(err)}`);
    });
}

async function initializeQoreEnvironment(
    context: ExtensionContext,
    options: {useQLS?: boolean; explicit?: boolean; stopFirst?: boolean} = {},
): Promise<void> {
    if (options.stopFirst) {
        stopInstallWatcher();
        qlsProbeAbort?.abort();
        ++qlsGeneration;
        await qlsManager.stop();
        qoreLaunchCfg = undefined;
        qoreVersion = undefined;
    }

    if (!workspace.isTrusted) {
        stopInstallWatcher();
        msg.log('Workspace is not trusted; Qore Language Server and debugging are disabled in Restricted Mode.');
        qoreLaunchCfg = undefined;
        qoreVersion = undefined;
        debuggerAvailable = false;
        lastInstallIssue = undefined;
        updateStatusBar();
        return;
    }

    // Cancel any earlier in-flight discovery/probing pass
    activeProbeAbort?.abort();
    const discoveryController = new AbortController();
    activeProbeAbort = discoveryController;
    const generation = ++probeGeneration;
    // Capture QLS generation at the start of the run so stopQLS called during discovery cancels QLS startup
    const myQlsGen = qlsGeneration;
    updateStatusBar();

    const configuredExecutable = getConfiguredQoreExecutable();
    const launchEnv = getConfiguredLaunchEnv();
    const probeLaunchConfig = new QoreLaunchConfig(configuredExecutable, launchEnv);

    // Track discovery + debugger probe separately so F5 / Run File are never blocked by QLS startup or stopQLS
    let resolveDiscovery: () => void = () => undefined;
    const discoveryGate = new Promise<void>(resolve => {
        resolveDiscovery = resolve;
    });
    activeDiscoveryPromise = discoveryGate;

    let dbgPromise: Promise<void> | undefined;
    try {
        const discovery = await discoverQore3(
            configuredExecutable,
            probeLaunchConfig.getLaunchOptions(),
            {log: message => msg.logPlusConsole(message)},
            discoveryController.signal,
        );
        if (generation !== probeGeneration || discovery.status === 'aborted') {
            return;
        }

        const useQLS = options.useQLS ?? workspace.getConfiguration('qore').get<boolean>('useQLS', true);

        if (discovery.status !== 'ok') {
            qoreLaunchCfg = undefined;
            qoreVersion = undefined;
            debuggerAvailable = false;
            debugAdapter = resolveDebugAdapterPath();

            const issue: QoreInstallIssue = discovery.status === 'unsupported-version'
                ? {kind: 'unsupported-version', executable: discovery.executable, version: discovery.version}
                : discovery.status === 'timeout'
                    ? {kind: 'timeout', executable: discovery.executable}
                    : discovery.status === 'error'
                        ? {kind: 'error', executable: discovery.executable, error: discovery.error}
                        : {kind: 'not-found', executable: discovery.executable};
            lastInstallIssue = issue;
            updateStatusBar();
            if (useQLS || options.explicit) {
                // Do not await user interaction on the notification inside initialization
                void showInstallGuidance(context, issue, Boolean(options.explicit)).catch(() => undefined);
            }
            return;
        }

        qoreLaunchCfg = new QoreLaunchConfig(discovery.executable, launchEnv);
        qoreVersion = discovery.version;
        pendingInstallIssue = undefined;
        lastInstallIssue = undefined;

        if (discovery.fromStandardPath && discovery.overriddenPathVersion) {
            msg.logPlusConsole(
                `Using Qore ${discovery.version} at '${discovery.executable}' instead of Qore ${discovery.overriddenPathVersion} on PATH.`,
            );
        }

        // Probe debugger availability in the background alongside QLS startup
        dbgPromise = refreshDebuggerAvailability(discoveryController.signal);
    } finally {
        if (dbgPromise) {
            void dbgPromise.finally(() => {
                resolveDiscovery();
                if (activeDiscoveryPromise === discoveryGate) {
                    activeDiscoveryPromise = undefined;
                }
                updateStatusBar();
            }).catch(() => undefined);
        } else {
            resolveDiscovery();
            if (activeDiscoveryPromise === discoveryGate) {
                activeDiscoveryPromise = undefined;
            }
        }
    }

    const useQLS = options.useQLS ?? workspace.getConfiguration('qore').get<boolean>('useQLS', true);
    if (useQLS && qoreLaunchCfg && myQlsGen === qlsGeneration) {
        qlsProbeAbort?.abort();
        const qlsController = new AbortController();
        qlsProbeAbort = qlsController;

        const qlsProbe = await probeQLSAsync(
            qoreLaunchCfg.getQoreExec(),
            qoreLaunchCfg.getLaunchOptions(),
            DEFAULT_PROBE_TIMEOUT_MS,
            qlsController.signal,
        );
        if (generation !== probeGeneration || myQlsGen !== qlsGeneration || qlsProbe.aborted) {
            return;
        }
        if (!qlsProbe.ok && !qlsProbe.timedOut) {
            const qlsIssue: QoreInstallIssue = {
                kind: 'qls-missing',
                executable: qoreLaunchCfg.getQoreExec(),
                version: qoreVersion,
            };
            lastInstallIssue = qlsIssue;
            void showInstallGuidance(context, qlsIssue, Boolean(options.explicit)).catch(() => undefined);
        } else {
            if (qlsProbe.timedOut) {
                msg.logPlusConsole('QLS pre-check timed out; attempting to start QLS anyway.');
            }
            if (generation !== probeGeneration || myQlsGen !== qlsGeneration) {
                return;
            }
            try {
                await qlsManager.startWithLaunchConfig(qoreLaunchCfg);
                if (generation === probeGeneration && myQlsGen === qlsGeneration && qlsManager.started()) {
                    startInstallWatcher(qoreLaunchCfg, qoreVersion, generation, myQlsGen);
                }
            } catch (error) {
                msg.error(`Failed to start QLS: ${String(error)}`);
            }
        }
    }

    if (dbgPromise) {
        await dbgPromise;
    }
    updateStatusBar();
}

function startQoreEnvironmentInit(
    context: ExtensionContext,
    options: {useQLS?: boolean; explicit?: boolean; stopFirst?: boolean} = {},
): Promise<void> {
    const promise = initializeQoreEnvironment(context, options);
    activeInitPromise = promise;
    updateStatusBar();
    void promise.finally(() => {
        if (activeInitPromise === promise) {
            activeInitPromise = undefined;
        }
        updateStatusBar();
    }).catch(() => undefined);
    return promise;
}

function registerCommands(context: ExtensionContext): void {
    // stop QLS command (cancels only QLS startup/running client, leaving Qore discovery & debugger intact)
    context.subscriptions.push(commands.registerCommand('qore-vscode.stopQLS', async _config => {
        stopInstallWatcher();
        qlsProbeAbort?.abort();
        ++qlsGeneration;
        await qlsManager.stop();
        updateStatusBar();
    }));

    // start QLS command
    context.subscriptions.push(commands.registerCommand('qore-vscode.startQLS', async _config => {
        if (!workspace.isTrusted) {
            msg.warning('Qore Language Server requires a trusted workspace.');
            return;
        }
        if (qlsManager.started()) {
            msg.info(t`QLSAlreadyStarted`);
            return;
        }
        await context.globalState.update(DISMISS_INSTALL_PROMPT_KEY, false);
        await startQoreEnvironmentInit(context, {useQLS: true, explicit: true});
    }));

    // restart QLS command
    context.subscriptions.push(commands.registerCommand('qore-vscode.restartQLS', async _config => {
        if (!workspace.isTrusted) {
            msg.warning('Qore Language Server requires a trusted workspace.');
            return;
        }
        await context.globalState.update(DISMISS_INSTALL_PROMPT_KEY, false);
        await startQoreEnvironmentInit(context, {useQLS: true, explicit: true, stopFirst: true});
    }));

    // select Qore executable command
    context.subscriptions.push(commands.registerCommand('qore-vscode.selectQoreExecutable', async () => {
        await selectQoreExecutableCommand(context);
    }));

    // install Qore 3.0 guidance command
    context.subscriptions.push(commands.registerCommand('qore-vscode.installQore', async () => {
        await context.globalState.update(DISMISS_INSTALL_PROMPT_KEY, false);
        installPromptShownInSession = false;
        await env.openExternal(Uri.parse(QORE_INSTALL_URL));
    }));

    // diagnostics & status bar menu commands
    context.subscriptions.push(commands.registerCommand('qore-vscode.showDiagnostics', () => {
        showDiagnosticsCommand();
    }));
    context.subscriptions.push(commands.registerCommand('qore-vscode.showStatusMenu', async () => {
        await showStatusMenuCommand();
    }));

    // run and debug current Qore file commands
    context.subscriptions.push(commands.registerCommand('qore-vscode.runCurrentFile', async () => {
        await runCurrentFileCommand();
    }));
    context.subscriptions.push(commands.registerCommand('qore-vscode.debugCurrentFile', async () => {
        await debugCurrentFileCommand();
    }));

    // shows the references of a QLS reference-count code lens
    context.subscriptions.push(commands.registerCommand(SHOW_REFERENCES_COMMAND, (...args: unknown[]) =>
        showReferences<Uri, Position>({
            parseUri: uri => Uri.parse(uri, true),
            makePosition: (line, character) => new Position(line, character),
            executeCommand: (command, ...commandArgs) => commands.executeCommand(command, ...commandArgs),
            showWarning: message => msg.warning(message),
        }, ...args)));
}

function pushDebugSubscriptions(context: ExtensionContext): void {
    // debug commands
    context.subscriptions.push(commands.registerCommand('extension.qore-vscode.getFilename', async _config => {
        const pattern = `**/*.{${QORE_SOURCE_EXTENSIONS.join(',')}}`;
        const uris = await workspace.findFiles(pattern, '**/node_modules/**', MAX_WORKSPACE_FILE_PICKS);
        const includeWorkspaceFolder = (workspace.workspaceFolders?.length ?? 0) > 1;
        const files = uris.map(uri => ({
            label: workspace.asRelativePath(uri, includeWorkspaceFolder),
            filePath: uri.fsPath,
        }));
        const placeHolder = uris.length >= MAX_WORKSPACE_FILE_PICKS
            ? `${t`FilenamePlaceHolder`} (showing first ${MAX_WORKSPACE_FILE_PICKS} files)`
            : t`FilenamePlaceHolder`;
        const selected = await pickDebugFilename(
            files,
            items => window.showQuickPick(items, {
                canPickMany: false,
                placeHolder,
            }),
            defaultValue => window.showInputBox({
                placeHolder: t`FilenamePlaceHolder`,
                value: defaultValue,
            }),
        );
        if (selected) {
            msg.log(`Selected debug file: ${selected}`);
        }
        return selected;
    }));

    context.subscriptions.push(commands.registerCommand('extension.qore-vscode.getConnection', async _config => {
        const conn = await promptDebugConnection(
            defaultValue => window.showInputBox({
                placeHolder: t`ConnectionPlaceHolder`,
                value: defaultValue,
            }),
        );
        if (conn) {
            currentConnection = conn;
        }
        return conn;
    }));

    context.subscriptions.push(commands.registerCommand('extension.qore-vscode.getProgram', async config => {
        await waitForPromiseSlot(() => activeDiscoveryPromise);
        const resolvedConnection = resolveAttachConnection(config?.connection, currentConnection);
        const effectiveConfig: DebugConfiguration = {
            ...(config ?? {}),
            request: 'attach',
            connection: resolvedConnection,
            program: config?.program || 'pgmlist',
        };
        let pgms: Record<string, {scriptName?: string; debugging?: boolean}>;
        try {
            pgms = await execDebugAdapterCommandAsync(effectiveConfig, 'pgmlist');
        } catch (err) {
            msg.error(`Failed to list programs from debug server: ${redactUrlCredentials(String(err))}`);
            return undefined;
        }
        if (buildProgramQuickPickItems(pgms).length === 0) {
            msg.info('No debuggable programs found on the debug server.');
            return undefined;
        }
        const selectedId = await pickDebugProgramId(
            pgms,
            items => window.showQuickPick(items, {
                canPickMany: false,
                placeHolder: t`ProgramPlaceHolder`,
            }),
        );
        if (selectedId) {
            msg.log(`Selected debug program ID: ${selectedId}`);
        }
        return selectedId;
    }));

    // debug configuration classes
    context.subscriptions.push(debug.registerDebugConfigurationProvider('qore', new QoreConfigurationProvider()));
    context.subscriptions.push(debug.registerDebugAdapterDescriptorFactory('qore', new QoreDebugAdapterDescriptorFactory()));

    // debug events
    context.subscriptions.push(debug.onDidStartDebugSession(session => {
        if (session.type == 'qore') {
            msg.info(t`SessionStarted ${session.configuration.program}`);
        }
    }));
    context.subscriptions.push(debug.onDidTerminateDebugSession(session => {
        if (session.type == 'qore') {
            msg.info(t`SessionTerminated ${session.configuration.program}`);
        }
    }));
    context.subscriptions.push(debug.onDidChangeActiveDebugSession(session => {
        if (session !== undefined && session.type == 'qore') {
            // msg.info(t`SessionChanged ${session.configuration.program}`);
        }
    }));
    context.subscriptions.push(debug.onDidReceiveDebugSessionCustomEvent(_event => {
        // ignored
    }));
}

//! returns true if the document is open in the editor and synchronized with QLS by the language client
function isSyncedWithQLS(uri: string): boolean {
    const target = Uri.parse(uri, true).toString();
    return workspace.textDocuments.some(doc =>
        doc.uri.scheme === 'file'
        && doc.languageId === 'qore'
        && doc.uri.toString() === target);
}

async function waitForLangClientReady(timeout: number): Promise<boolean> {
    const startedAt = Date.now();
    const initDone = await waitForInitialization(timeout);
    if (!initDone) {
        return false;
    }
    const elapsed = Date.now() - startedAt;
    const remaining = Math.max(0, timeout - elapsed);
    return qlsManager.waitUntilReady(remaining);
}

function getExportApi() {
    return {
        execDebugAdapterCommand(configuration: DebugConfiguration, command: string): any {
            return execDebugAdapterCommand(configuration, command);
        },

        getQoreExecutable(): string {
            if (qoreLaunchCfg !== undefined) {
                return qoreLaunchCfg.getQoreExec();
            }
            return getConfiguredQoreExecutable();
        },

        getExecutableArguments(configuration: DebugConfiguration): string[] {
            return getExecutableArguments(configuration);
        },

        async getDocumentSymbols(
            doc: QoreTextDocument,
            retType: DocumentSymbolReturnType = 'symbols',
            timeout = 8000,
        ): Promise<unknown> {
            if (!await waitForLangClientReady(timeout)) {
                return null;
            }
            return getDocumentSymbolsImpl(qlsManager, doc, retType, isSyncedWithQLS);
        },

        async isLangClientAvailable(timeout = 8000): Promise<boolean> {
            return waitForLangClientReady(timeout);
        },
    };
}

export async function activate(context: ExtensionContext) {
    extensionPathGlobal = context.extensionPath;
    setLocale();

    // Register commands, status bar, and debug providers immediately so activation never blocks the extension host
    statusBarItem = window.createStatusBarItem(StatusBarAlignment.Right, 100);
    statusBarItem.command = 'qore-vscode.showStatusMenu';
    context.subscriptions.push(statusBarItem);

    registerCommands(context);
    pushDebugSubscriptions(context);

    // Show deferred install guidance once the user actually opens a Qore file
    context.subscriptions.push(workspace.onDidOpenTextDocument(doc => {
        if (doc.languageId === 'qore' && pendingInstallIssue && workspace.isTrusted) {
            const issue = pendingInstallIssue;
            void showInstallGuidance(context, issue, false).catch(() => undefined);
        }
    }));

    // React to configuration changes without requiring a window reload
    context.subscriptions.push(workspace.onDidChangeConfiguration(event => {
        const affectsQls = event.affectsConfiguration('qore.executable')
            || event.affectsConfiguration('qore.useQLS')
            || event.affectsConfiguration(QLS_INIT_SETTINGS)
            || event.affectsConfiguration(QLS_DIAGNOSTICS_SETTING)
            || event.affectsConfiguration('qore.moduleDir')
            || event.affectsConfiguration('qore.env');
        if (event.affectsConfiguration('qore.debugAdapter') && !affectsQls) {
            void refreshDebuggerAvailability().then(() => updateStatusBar()).catch(error =>
                msg.error(`Failed to reconfigure Qore debugger: ${String(error)}`));
            return;
        }
        if (!affectsQls) {
            return;
        }
        const enabled = workspace.getConfiguration('qore').get<boolean>('useQLS', true);
        void startQoreEnvironmentInit(context, {useQLS: enabled, stopFirst: true}).catch(error =>
            msg.error(`Failed to reconfigure QLS: ${String(error)}`));
    }));

    // Start QLS and probe Qore once workspace trust is granted
    context.subscriptions.push(workspace.onDidGrantWorkspaceTrust(() => {
        void startQoreEnvironmentInit(context).catch(error =>
            msg.error(`Failed to initialize Qore after workspace trust was granted: ${String(error)}`));
    }));

    // Launch discovery and QLS asynchronously so activate() returns immediately
    void startQoreEnvironmentInit(context).catch(error =>
        msg.error(`Failed to initialize Qore environment: ${String(error)}`));

    return getExportApi();
}

// called when the extension is deactivated
export function deactivate() {
    stopInstallWatcher();
    activeProbeAbort?.abort();
    qlsProbeAbort?.abort();
    debuggerProbeAbort?.abort();
    return qlsManager.stop();
}

// debugger stuff
class QoreConfigurationProvider implements DebugConfigurationProvider {
    resolveDebugConfiguration(_folder: WorkspaceFolder | undefined, config: DebugConfiguration, _token?: CancellationToken): ProviderResult<DebugConfiguration> {
        // if launch.json is missing or empty
        if (!config.type && !config.request && !config.name) {
            const editor = window.activeTextEditor;
            if (editor && editor.document.languageId === 'qore') {
                config.type = 'qore';
                config.name = 'Launch';
                config.request = 'launch';
                config.program = '${file}';
            }
        }
        // Reset cached connection when config.connection is absent or an unresolved variable
        currentConnection = resolveAttachConnection(config.connection, undefined);
        return config;
    }
}

function getExecutableArguments(configuration: DebugConfiguration): string[] {
    debugAdapter = resolveDebugAdapterPath();
    return buildExecutableArguments(configuration, debugAdapter, {
        connectionNotSpecified: t`ConnectionNotSpecified`,
        programNotSpecified: t`ProgramNotSpecified`,
        programFileNotSpecified: t`ProgramFileNotSpecified`,
        wrongHeader: hdrs => t`WrongHeader ${hdrs}`,
    });
}

class QoreDebugAdapterDescriptorFactory implements DebugAdapterDescriptorFactory {
    async createDebugAdapterDescriptor(session: DebugSession, _executable: DebugAdapterExecutable | undefined): Promise<DebugAdapterDescriptor> {
        if (!workspace.isTrusted) {
            throw new Error('Qore debugging requires a trusted workspace.');
        }
        await waitForPromiseSlot(() => activeDiscoveryPromise);
        if (qoreLaunchCfg === undefined) {
            throw new Error("Qore 3.0 or newer is not available. Configure 'qore.executable' or install Qore 3.0+.");
        }
        debugAdapter = resolveDebugAdapterPath();
        if (!debuggerAvailable && !existsSync(debugAdapter)) {
            throw new Error(formatInstallIssueMessage({
                kind: 'adapter-missing',
                executable: qoreLaunchCfg.getQoreExec(),
                debugAdapter,
            }));
        }
        const s = session.configuration.request == 'attach'
            ? t`Connecting ${redactUrlCredentials(String(session.configuration.connection || ''))} ${session.configuration.program}`
            : t`Launching ${session.configuration.program}`;
        msg.info(s);
        const args = getExecutableArguments(session.configuration);
        msg.log(`Debug adapter command: ${qoreLaunchCfg.getQoreExec()} ${redactDebugArgs(args).join(' ')}`);
        const baseOptions = qoreLaunchCfg.getLaunchOptions();
        const launchEnv = mergeStringEnv(baseOptions.env, session.configuration.env);
        const cwd = typeof session.configuration.cwd === 'string' && session.configuration.cwd.trim()
            ? session.configuration.cwd.trim()
            : baseOptions.cwd;
        return new DebugAdapterExecutable(
            qoreLaunchCfg.getQoreExec(),
            args,
            {
                ...(cwd ? {cwd} : {}),
                ...(launchEnv ? {env: launchEnv} : {}),
            },
        );
    }
}

async function execDebugAdapterCommandAsync(configuration: DebugConfiguration, command: string): Promise<any> {
    if (!workspace.isTrusted) {
        throw new Error('Qore debugging requires a trusted workspace.');
    }
    debugAdapter = resolveDebugAdapterPath();
    if (!debugAdapter) {
        throw new Error(t`DebuggingIsDisabled`);
    }
    if (!command) {
        throw new Error(t`CommandNotSpecified`);
    }
    if (qoreLaunchCfg === undefined) {
        throw new Error('Qore environment is not setup properly. Cannot launch Qore debugger.');
    }
    const args = getExecutableArguments(configuration);
    args.push('-X');
    args.push(command);

    const connTimeout = Number(configuration.connTimeout) || 0;
    const respTimeout = Number(configuration.respTimeout) || 0;
    const commandTimeout = Math.max(30000, connTimeout + respTimeout + 10000);

    const result = await runProbeAsync(
        qoreLaunchCfg.getQoreExec(),
        args,
        qoreLaunchCfg.getLaunchOptions(),
        commandTimeout,
        undefined,
        DEBUG_COMMAND_MAX_OUTPUT_BYTES,
    );
    if (result.timedOut) {
        throw new Error(`Timed out running debug adapter command '${command}'.`);
    }
    if (result.error) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(result.stderr || `Debug adapter exited with status ${String(result.status)}`);
    }
    return JSON.parse(result.stdout).result;
}

/**
 * Execute adapter command and return parsed result. Use "qdbg-vsc-adapter -h" to see list of commands
 */
export function execDebugAdapterCommand(configuration: DebugConfiguration, command: string): any {
    if (!workspace.isTrusted) {
        throw new Error('Qore debugging requires a trusted workspace.');
    }
    debugAdapter = resolveDebugAdapterPath();
    if (!debugAdapter) {
        throw new Error(t`DebuggingIsDisabled`);
    }
    if (!command) {
        throw new Error(t`CommandNotSpecified`);
    }
    const args = getExecutableArguments(configuration);
    args.push('-X');
    args.push(command);

    if (qoreLaunchCfg === undefined) {
        throw new Error('Qore environment is not setup properly. Cannot launch Qore debugger.');
    }

    const results = spawnSync(
        qoreLaunchCfg.getQoreExec(),
        args,
        qoreLaunchCfg.getLaunchOptions(),
    );

    if (results.error) {
        throw results.error;
    }
    if (results.status != 0) {
        throw new Error(results.stderr ? results.stderr.toString() : `Debug adapter exited with status ${String(results.status)}`);
    }
    return JSON.parse(results.stdout ? results.stdout.toString() : '{}').result;
}
