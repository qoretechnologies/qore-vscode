/* environment.ts Copyright 2026 Qore Technologies, s.r.o. */

import { delimiter } from 'path';
import { QoreEnvironment } from './qore3';

const SENSITIVE_ENV_KEY_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|AUTH|CREDENTIAL|PRIVATE_?KEY)/i;

//! Builds custom environment overrides from `qore.moduleDir` and `qore.env` settings
export function buildConfiguredEnvironment(
    moduleDirs: unknown,
    customEnv: unknown,
    baseEnv: NodeJS.ProcessEnv = process.env,
    pathDelimiter: string = delimiter,
): QoreEnvironment | undefined {
    const overrides: QoreEnvironment = {};
    let hasOverride = false;

    if (customEnv && typeof customEnv === 'object' && !Array.isArray(customEnv)) {
        for (const [key, value] of Object.entries(customEnv as Record<string, unknown>)) {
            if (key && typeof value === 'string') {
                overrides[key] = value;
                hasOverride = true;
            }
        }
    }

    if (Array.isArray(moduleDirs)) {
        const validDirs = moduleDirs
            .filter((entry): entry is string => typeof entry === 'string')
            .map(entry => entry.trim())
            .filter(Boolean);
        if (validDirs.length > 0) {
            const existing = overrides.QORE_MODULE_DIR ?? baseEnv.QORE_MODULE_DIR ?? '';
            overrides.QORE_MODULE_DIR = existing
                ? `${validDirs.join(pathDelimiter)}${pathDelimiter}${existing}`
                : validDirs.join(pathDelimiter);
            hasOverride = true;
        }
    }

    return hasOverride ? overrides : undefined;
}

//! Merges launch-specific env overrides on top of configured environment overrides
export function mergeStringEnv(
    base?: Record<string, string>,
    extra?: unknown,
): QoreEnvironment | undefined {
    const merged: QoreEnvironment = {...(base ?? {})};
    let hasValue = Object.keys(merged).length > 0;
    if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
        for (const [key, value] of Object.entries(extra as Record<string, unknown>)) {
            if (key && typeof value === 'string') {
                merged[key] = value;
                hasValue = true;
            }
        }
    }
    return hasValue ? merged : undefined;
}

//! Formats an environment variable value for diagnostics output, redacting sensitive keys
export function formatDiagnosticEnvValue(key: string, value: string | undefined): string {
    if (value === undefined) {
        return '<unset>';
    }
    if (SENSITIVE_ENV_KEY_RE.test(key)) {
        return '<redacted>';
    }
    return value;
}

//! Quotes an argument for safe display/execution in a POSIX or Windows terminal command line
export function quoteShellArg(arg: string, platform: NodeJS.Platform = process.platform): string {
    if (platform === 'win32') {
        if (/^[A-Za-z0-9_./:\\-]+$/.test(arg)) {
            return arg;
        }
        return `"${arg.replace(/"/g, '\\"')}"`;
    }
    if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) {
        return arg;
    }
    return `'${arg.replace(/'/g, "'\\''")}'`;
}

//! Resolves the working directory for running a Qore file via a VS Code Task
/** In an empty (folderless) window, VS Code forbids setting a task's cwd to an arbitrary directory
    different from the user's home directory, so fall back to homeDir when no workspace folder owns the file.
*/
export function resolveRunFileCwd(
    workspaceFolderPath: string | undefined,
    homeDir: string,
): string {
    return workspaceFolderPath || homeDir;
}

export interface StatusBarStateInput {
    trusted: boolean;
    qlsReady: boolean;
    qlsStarted: boolean;
    initInProgress: boolean;
    hasQoreLaunchConfig: boolean;
    useQLS: boolean;
}

//! Computes the QLS/extension status for the status bar and diagnostics report
export function computeQlsState(
    input: StatusBarStateInput,
): 'ready' | 'starting' | 'stopped' | 'disabled' | 'unavailable' {
    if (!input.trusted) {
        return 'disabled';
    }
    if (input.qlsReady) {
        return 'ready';
    }
    if (input.qlsStarted || input.initInProgress) {
        return 'starting';
    }
    if (!input.hasQoreLaunchConfig) {
        return 'unavailable';
    }
    return input.useQLS ? 'stopped' : 'disabled';
}

//! Builds the argument array for running a Qore script via ProcessExecution (adds `--enable-debug` for `.qtest`)
export function buildRunFileArgs(filePath: string): string[] {
    return filePath.toLowerCase().endsWith('.qtest')
        ? ['--enable-debug', filePath]
        : [filePath];
}

//! Builds the terminal command line for running a Qore script (adds `--enable-debug` for `.qtest` files)
export function buildRunFileCommand(
    qoreExec: string,
    filePath: string,
    platform: NodeJS.Platform = process.platform,
): string {
    const args: string[] = [quoteShellArg(qoreExec, platform)];
    if (filePath.toLowerCase().endsWith('.qtest')) {
        args.push('--enable-debug');
    }
    args.push(quoteShellArg(filePath, platform));
    return args.join(' ');
}

export interface DiagnosticsSnapshot {
    trusted: boolean;
    configuredExecutable: string;
    resolvedExecutable?: string;
    qoreVersion?: string;
    qlsState: 'ready' | 'starting' | 'stopped' | 'disabled' | 'unavailable';
    debugAdapter: string;
    debuggerAvailable: boolean;
    diagnosticsMode?: string | null;
    moduleDirs?: string[];
    customEnvKeys: string[];
    effectiveModuleDir?: string;
    pathEnv?: string;
}

//! Formats a redacted, bug-report-friendly environment diagnostics report
export function formatDiagnosticsReport(snapshot: DiagnosticsSnapshot): string {
    const lines = [
        '=== Qore Extension Diagnostics ===',
        `Workspace trusted: ${snapshot.trusted ? 'yes' : 'no (Restricted Mode)'}`,
        `Configured qore.executable: ${snapshot.configuredExecutable}`,
        `Resolved Qore executable: ${snapshot.resolvedExecutable ?? '<not found>'}`,
        `Qore version: ${snapshot.qoreVersion ?? '<unknown>'}`,
        `QLS state: ${snapshot.qlsState}`,
        `QLS diagnostics mode: ${snapshot.diagnosticsMode ?? 'default (qore)'}`,
        `Debug adapter: ${snapshot.debugAdapter} (${snapshot.debuggerAvailable ? 'available' : 'unavailable'})`,
        `Configured qore.moduleDir: ${snapshot.moduleDirs && snapshot.moduleDirs.length > 0 ? snapshot.moduleDirs.join(', ') : '<none>'}`,
        `Effective QORE_MODULE_DIR: ${formatDiagnosticEnvValue('QORE_MODULE_DIR', snapshot.effectiveModuleDir)}`,
        `Custom qore.env keys: ${snapshot.customEnvKeys.length > 0 ? snapshot.customEnvKeys.join(', ') : '<none>'}`,
        `PATH: ${formatDiagnosticEnvValue('PATH', snapshot.pathEnv)}`,
    ];
    return lines.join('\n');
}
