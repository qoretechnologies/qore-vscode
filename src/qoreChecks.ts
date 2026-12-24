/* qoreChecks.ts Copyright 2026 Qore Technologies, s.r.o. */

import { spawn } from 'child_process';
import { QoreLaunchOptions } from './QoreLaunchConfig';
import { isQore3OrNewer, MINIMUM_QORE_VERSION, parseQoreVersion, QoreVersion } from './qore3';

export const DEFAULT_PROBE_TIMEOUT_MS = 10000;
export const DEFAULT_MAX_PROBE_OUTPUT_BYTES = 64 * 1024;
export const DEBUG_COMMAND_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface AsyncProbeResult {
    status: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
    error?: Error;
    timedOut: boolean;
    aborted: boolean;
}

export type QoreExecutableProbe =
    | {
        status: 'ok';
        executable: string;
        version: string;
        parsedVersion: QoreVersion;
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
        stdout?: string;
        stderr?: string;
    };

export interface ComponentProbeResult {
    ok: boolean;
    timedOut: boolean;
    aborted: boolean;
    error?: string;
    stdout?: string;
    stderr?: string;
}

export type ProbeRunner = (
    exec: string,
    args: string[],
    launchOptions: QoreLaunchOptions,
    timeoutMs?: number,
    signal?: AbortSignal,
) => Promise<AsyncProbeResult>;

function defaultLog(message: string): void {
    try {
        require('./qore_message').logPlusConsole(message);
    } catch {
        // Allow qoreChecks to be unit-tested outside the VS Code extension host.
    }
}

function logProbeFailure(
    label: string,
    result: {status: number | null; error?: Error; stdout?: string; stderr?: string; timedOut?: boolean},
    log: (msg: string) => void = defaultLog,
): void {
    if (result.timedOut) {
        log(`${label} timed out`);
    } else {
        log(`${label} failed (status ${String(result.status)})`);
    }
    if (result.error) {
        log(`Error: ${result.error.message}`);
    }
    const stdout = (result.stdout ?? '').trim();
    const stderr = (result.stderr ?? '').trim();
    if (stdout) {
        log(`Stdout: ${stdout}`);
    }
    if (stderr) {
        log(`Stderr: ${stderr}`);
    }
}

//! Run a subprocess asynchronously without blocking the extension host, with timeout and optional abort signal
export function runProbeAsync(
    exec: string,
    args: string[],
    launchOptions: QoreLaunchOptions = {shell: false},
    timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
    signal?: AbortSignal,
    maxOutputBytes: number = DEFAULT_MAX_PROBE_OUTPUT_BYTES,
): Promise<AsyncProbeResult> {
    if (signal?.aborted) {
        return Promise.resolve({
            status: null,
            signal: null,
            stdout: '',
            stderr: '',
            timedOut: false,
            aborted: true,
        });
    }

    return new Promise<AsyncProbeResult>(resolve => {
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let stdout = '';
        let stderr = '';
        let timer: NodeJS.Timeout | undefined;

        const finish = (result: AsyncProbeResult) => {
            if (settled) {
                return;
            }
            settled = true;
            if (timer) {
                clearTimeout(timer);
            }
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            resolve(result);
        };

        let child;
        try {
            child = spawn(exec, args, {
                ...launchOptions,
                shell: false,
                stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (err) {
            finish({
                status: null,
                signal: null,
                stdout: '',
                stderr: '',
                error: err instanceof Error ? err : new Error(String(err)),
                timedOut: false,
                aborted: false,
            });
            return;
        }

        const killChild = () => {
            try {
                child.kill();
            } catch {
                // ignore if already exited
            }
        };

        const onAbort = () => {
            aborted = true;
            killChild();
            finish({
                status: null,
                signal: null,
                stdout: stdout.trim(),
                stderr: stderr.trim(),
                timedOut: false,
                aborted: true,
            });
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, {once: true});
        }

        if (timeoutMs > 0) {
            timer = setTimeout(() => {
                timedOut = true;
                killChild();
                finish({
                    status: null,
                    signal: null,
                    stdout: stdout.trim(),
                    stderr: stderr.trim(),
                    timedOut: true,
                    aborted: false,
                });
            }, timeoutMs);
        }

        child.stdout?.on('data', (chunk: Buffer | string) => {
            if (stdout.length < maxOutputBytes) {
                stdout += chunk.toString();
            }
        });

        child.stderr?.on('data', (chunk: Buffer | string) => {
            if (stderr.length < maxOutputBytes) {
                stderr += chunk.toString();
            }
        });

        child.on('error', (err: Error) => {
            finish({
                status: null,
                signal: null,
                stdout: stdout.trim(),
                stderr: stderr.trim(),
                error: err,
                timedOut,
                aborted,
            });
        });

        child.on('close', (code, exitSignal) => {
            finish({
                status: code,
                signal: exitSignal,
                stdout: stdout.trim(),
                stderr: stderr.trim(),
                timedOut,
                aborted,
            });
        });
    });
}

//! Probe a Qore executable asynchronously and classify its version / failure state
export async function probeQoreExecutable(
    qoreExec: string,
    launchOptions: QoreLaunchOptions = {shell: false},
    timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
    signal?: AbortSignal,
    runner: ProbeRunner = runProbeAsync,
    log: (msg: string) => void = defaultLog,
): Promise<QoreExecutableProbe> {
    log(`Checking Qore executable: ${qoreExec}`);
    const result = await runner(qoreExec, ['--short-version'], launchOptions, timeoutMs, signal);

    if (result.aborted) {
        return {status: 'aborted', executable: qoreExec};
    }
    if (result.timedOut) {
        logProbeFailure(`Qore ${MINIMUM_QORE_VERSION}+ executable check`, result, log);
        return {status: 'timeout', executable: qoreExec, stdout: result.stdout, stderr: result.stderr};
    }

    const version = result.stdout.trim();
    if (result.status === 0) {
        const parsed = parseQoreVersion(version);
        if (parsed && isQore3OrNewer(version)) {
            log(`Qore executable ok: ${qoreExec} (${version})`);
            return {status: 'ok', executable: qoreExec, version, parsedVersion: parsed};
        }
        log(`Unsupported Qore version output for ${qoreExec}: ${version || '<empty>'}`);
        return {
            status: 'unsupported-version',
            executable: qoreExec,
            version: version || '<unknown>',
            parsedVersion: parsed,
        };
    }

    const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
    if (errCode === 'ENOENT') {
        log(`Qore executable not found: ${qoreExec}`);
        return {status: 'not-found', executable: qoreExec, error: result.error?.message};
    }

    logProbeFailure(`Qore ${MINIMUM_QORE_VERSION}+ executable check`, result, log);
    return {
        status: 'error',
        executable: qoreExec,
        error: result.error?.message,
        stdout: result.stdout,
        stderr: result.stderr,
    };
}

//! Probe whether the integrated QLS module and its astparser dependency load
export async function probeQLSAsync(
    qoreExec: string,
    launchOptions: QoreLaunchOptions = {shell: false},
    timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
    signal?: AbortSignal,
    runner: ProbeRunner = runProbeAsync,
    log: (msg: string) => void = defaultLog,
): Promise<ComponentProbeResult> {
    log(`Checking integrated QLS module with: ${qoreExec}`);
    const result = await runner(qoreExec, ['-l', 'QLS', '-e', 'exit(0);'], launchOptions, timeoutMs, signal);
    if (result.aborted) {
        return {ok: false, timedOut: false, aborted: true};
    }
    if (result.status === 0) {
        log('Integrated QLS module ok');
        return {ok: true, timedOut: false, aborted: false};
    }
    logProbeFailure('Integrated QLS module check', result, log);
    return {
        ok: false,
        timedOut: result.timedOut,
        aborted: false,
        error: result.error?.message,
        stdout: result.stdout,
        stderr: result.stderr,
    };
}

//! Probe whether the Qore debug adapter works with the given Qore executable
export async function probeDebuggerAsync(
    qoreExec: string,
    dbg: string,
    launchOptions: QoreLaunchOptions = {shell: false},
    timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
    signal?: AbortSignal,
    runner: ProbeRunner = runProbeAsync,
    log: (msg: string) => void = defaultLog,
): Promise<ComponentProbeResult> {
    log(`Checking Qore debugger with Qore executable: ${qoreExec} dbg: ${dbg}`);
    const result = await runner(qoreExec, [dbg, '-h'], launchOptions, timeoutMs, signal);
    if (result.aborted) {
        return {ok: false, timedOut: false, aborted: true};
    }
    const ok = result.status === 0
        || (result.status === 1 && /(usage|debug server)/.test(result.stdout));
    if (ok) {
        log('Qore debugger ok');
        return {ok: true, timedOut: false, aborted: false, stdout: result.stdout};
    }
    logProbeFailure('Qore debugger check', result, log);
    return {
        ok: false,
        timedOut: result.timedOut,
        aborted: false,
        error: result.error?.message,
        stdout: result.stdout,
        stderr: result.stderr,
    };
}
