/* qoreDiscovery.ts Copyright 2026 Qore Technologies, s.r.o. */

import { existsSync } from 'fs';
import { QoreLaunchOptions } from './QoreLaunchConfig';
import { QoreVersion } from './qore3';
import {
    DEFAULT_PROBE_TIMEOUT_MS,
    probeQoreExecutable,
    ProbeRunner,
    QoreExecutableProbe,
    runProbeAsync,
} from './qoreChecks';

//! Canonical Qore 3.0 installation documentation URL (live from Qore 3.0 / qore.org launch)
export const QORE_INSTALL_URL = 'https://qore.org/install/';

//! Global state key for suppressing automatic install prompts
export const DISMISS_INSTALL_PROMPT_KEY = 'qore.installPromptDismissed';

export type QoreDiscoveryResult =
    | {
        status: 'ok';
        executable: string;
        version: string;
        parsedVersion: QoreVersion;
        fromStandardPath: boolean;
        overriddenPathVersion?: string;
    }
    | {
        status: 'unsupported-version';
        executable: string;
        version: string;
        parsedVersion?: QoreVersion;
    }
    | {
        status: 'not-found' | 'timeout' | 'aborted' | 'error';
        executable: string;
        error?: string;
    };

export interface QoreDiscoveryDependencies {
    platform?: NodeJS.Platform;
    fileExists?: (path: string) => boolean;
    probeExecutable?: (
        qoreExec: string,
        launchOptions: QoreLaunchOptions,
        timeoutMs: number,
        signal?: AbortSignal,
    ) => Promise<QoreExecutableProbe>;
    runner?: ProbeRunner;
    log?: (message: string) => void;
    timeoutMs?: number;
}

//! Standard Qore 3.0 installation locations checked when 'qore' is not found (or < 3.0) on PATH
export function getStandardQoreCandidates(platform: NodeJS.Platform = process.platform): string[] {
    switch (platform) {
        case 'darwin':
            return ['/opt/homebrew/bin/qore', '/usr/local/bin/qore', '/usr/bin/qore'];
        case 'linux':
            return ['/usr/bin/qore', '/usr/local/bin/qore'];
        default:
            return [];
    }
}

//! Discovers a Qore 3.0+ executable, probing standard paths when the default 'qore' setting is used
export async function discoverQore3(
    configuredExecutable: string,
    launchOptions: QoreLaunchOptions = {shell: false},
    deps: QoreDiscoveryDependencies = {},
    signal?: AbortSignal,
): Promise<QoreDiscoveryResult> {
    const trimmed = configuredExecutable.trim() || 'qore';
    const isDefault = trimmed === 'qore';
    const platform = deps.platform ?? process.platform;
    const fileExists = deps.fileExists ?? existsSync;
    const timeoutMs = deps.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const runner = deps.runner ?? runProbeAsync;
    const log = deps.log ?? (() => undefined);
    const probe = deps.probeExecutable
        ?? ((exec, opts, timeout, sig) => probeQoreExecutable(exec, opts, timeout, sig, runner, log));

    const primary = await probe(trimmed, launchOptions, timeoutMs, signal);
    if (primary.status === 'aborted') {
        return {status: 'aborted', executable: trimmed};
    }
    if (primary.status === 'ok') {
        return {
            status: 'ok',
            executable: primary.executable,
            version: primary.version,
            parsedVersion: primary.parsedVersion,
            fromStandardPath: false,
        };
    }

    // If the user explicitly configured a path, respect it and do not silently fall back
    if (!isDefault) {
        if (primary.status === 'unsupported-version') {
            return {
                status: 'unsupported-version',
                executable: primary.executable,
                version: primary.version,
                parsedVersion: primary.parsedVersion,
            };
        }
        return {
            status: primary.status,
            executable: primary.executable,
            error: primary.error,
        };
    }

    let unsupportedFallback: {executable: string; version: string; parsedVersion?: QoreVersion} | undefined =
        primary.status === 'unsupported-version'
            ? {executable: primary.executable, version: primary.version, parsedVersion: primary.parsedVersion}
            : undefined;

    for (const candidate of getStandardQoreCandidates(platform)) {
        if (signal?.aborted) {
            return {status: 'aborted', executable: trimmed};
        }
        if (!fileExists(candidate)) {
            continue;
        }
        const res = await probe(candidate, launchOptions, timeoutMs, signal);
        if (res.status === 'aborted') {
            return {status: 'aborted', executable: trimmed};
        }
        if (res.status === 'ok') {
            if (unsupportedFallback) {
                log(`Selected Qore ${res.version} at '${candidate}' over Qore ${unsupportedFallback.version} on PATH.`);
            } else {
                log(`Discovered Qore ${res.version} at standard location '${candidate}'.`);
            }
            return {
                status: 'ok',
                executable: res.executable,
                version: res.version,
                parsedVersion: res.parsedVersion,
                fromStandardPath: true,
                overriddenPathVersion: unsupportedFallback?.version,
            };
        }
        if (res.status === 'unsupported-version' && !unsupportedFallback) {
            unsupportedFallback = {
                executable: res.executable,
                version: res.version,
                parsedVersion: res.parsedVersion,
            };
        }
    }

    if (unsupportedFallback) {
        return {
            status: 'unsupported-version',
            executable: unsupportedFallback.executable,
            version: unsupportedFallback.version,
            parsedVersion: unsupportedFallback.parsedVersion,
        };
    }

    if (primary.status === 'timeout') {
        return {status: 'timeout', executable: trimmed};
    }
    if (primary.status === 'error') {
        return {status: 'error', executable: trimmed, error: primary.error};
    }
    return {status: 'not-found', executable: trimmed};
}

export type QoreInstallIssue =
    | {kind: 'not-found'; executable: string; platform?: NodeJS.Platform}
    | {kind: 'unsupported-version'; executable: string; version: string; platform?: NodeJS.Platform}
    | {kind: 'timeout'; executable: string}
    | {kind: 'error'; executable: string; error?: string}
    | {kind: 'qls-missing'; executable: string; version?: string; platform?: NodeJS.Platform}
    | {kind: 'adapter-missing'; executable: string; debugAdapter: string; platform?: NodeJS.Platform};

//! Formats a user-facing message for a missing/incompatible Qore installation or component
export function formatInstallIssueMessage(issue: QoreInstallIssue): string {
    const platform = ('platform' in issue ? issue.platform : undefined) ?? process.platform;
    switch (issue.kind) {
        case 'not-found':
            if (platform === 'win32') {
                return 'Qore 3.0 or newer was not found. Native Windows packages are not supported; install Qore 3.0+ in WSL or select a Qore executable.';
            }
            return `Qore 3.0 or newer was not found ('${issue.executable}'). Install Qore 3.0+ or select an existing Qore executable.`;
        case 'unsupported-version':
            return `Found Qore ${issue.version} ('${issue.executable}'), but Qore 3.0 or newer is required. Upgrade to Qore 3.0+ or select a Qore 3.0+ executable.`;
        case 'timeout':
            return `Timed out checking Qore executable '${issue.executable}'. Verify 'qore.executable' or check your Qore installation.`;
        case 'error':
            return `Failed to run Qore executable '${issue.executable}'${issue.error ? `: ${issue.error}` : ''}. Configure 'qore.executable' or reinstall Qore 3.0+.`;
        case 'qls-missing': {
            const ver = issue.version ? ` ${issue.version}` : '';
            const hint = platform === 'linux'
                ? " On Debian/Ubuntu or RPM systems, ensure the 'qore-stdlib' package is installed."
                : '';
            return `Qore${ver} ('${issue.executable}') cannot load the integrated QLS module.${hint}`;
        }
        case 'adapter-missing': {
            const hint = platform === 'linux'
                ? " On Debian/Ubuntu or RPM systems, install the 'qore-debug-tools' package, or configure 'qore.debugAdapter'."
                : " Configure 'qore.debugAdapter' or ensure 'qdbg-vsc-adapter' is installed with Qore.";
            return `Qore debug adapter '${issue.debugAdapter}' is not available for '${issue.executable}'.${hint}`;
        }
    }
}
