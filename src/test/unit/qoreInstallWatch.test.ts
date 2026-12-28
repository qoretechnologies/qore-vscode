/* qoreInstallWatch.test.ts Copyright 2026 Qore Technologies, s.r.o. */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
    chmodSync,
    mkdtempSync,
    mkdirSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    watch,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { LanguageClientOptions, ServerOptions } from 'vscode-languageclient/node';

import { QLSClient, QLSManager } from '../../QLSManager';
import { QoreLaunchConfig } from '../../QoreLaunchConfig';
import { AsyncProbeResult, ComponentProbeResult, runProbeAsync } from '../../qoreChecks';
import {
    captureFileIdentity,
    DEFAULT_SETTLE_MS,
    discoverWatchedTargets,
    fileIdentityEquals,
    findCandidateLibqorePaths,
    formatRestartFailureMessage,
    getCandidateLibraryDirs,
    isLibqoreFilename,
    parseLddOutput,
    parseOtoolLOutput,
    parseOtoolRpaths,
    QlsInstallRestartCoordinator,
    QoreInstallChangeInfo,
    QoreInstallFailureInfo,
    QoreInstallWatcher,
    resolveExecutablePath,
    resolveMacLibraryPath,
    stopBeforeEnvironmentInit,
} from '../../qoreInstallWatch';

const TEST_TIMEOUT_MS = 15_000;

function okProbe(stdout: string): AsyncProbeResult {
    return {status: 0, signal: null, stdout, stderr: '', timedOut: false, aborted: false};
}

function failProbe(status = 1, stderr = 'error'): AsyncProbeResult {
    return {status, signal: null, stdout: '', stderr, timedOut: false, aborted: false};
}

//! Writes an executable stand-in qore script atomically (rename over target)
function installStandInQore(targetPath: string, body: string): void {
    const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    writeFileSync(tmp, body, 'utf8');
    chmodSync(tmp, 0o755);
    renameSync(tmp, targetPath);
}

//! Writes a file atomically via rename (simulating dpkg/rpm/cmake --install)
function atomicWrite(targetPath: string, contents: string): void {
    const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    writeFileSync(tmp, contents, 'utf8');
    renameSync(tmp, targetPath);
}

//! Replaces a symbolic link atomically (simulating ln -sfn / Homebrew relink)
function atomicSymlink(linkTarget: string, linkPath: string): void {
    const tmp = `${linkPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    symlinkSync(linkTarget, tmp);
    renameSync(tmp, linkPath);
}

function waitFor(condition: () => boolean, timeoutMs = 6000, stepMs = 20): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
        const tick = () => {
            if (condition()) {
                resolve();
                return;
            }
            if (Date.now() >= deadline) {
                reject(new Error(`Condition was not met within ${timeoutMs} ms`));
                return;
            }
            setTimeout(tick, stepMs);
        };
        tick();
    });
}

function sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
}

interface Deferred<T> {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
    let resolvePromise: (value: T) => void = () => undefined;
    let rejectPromise: (error: Error) => void = () => undefined;
    const promise = new Promise<T>((resolve, reject) => {
        resolvePromise = resolve;
        rejectPromise = reject;
    });
    return {promise, resolve: resolvePromise, reject: rejectPromise};
}

class FakeQLSClient implements QLSClient {
    startCount = 0;
    stopCount = 0;

    constructor(
        private readonly onStart: () => Promise<void> = async () => undefined,
        private readonly onStop: () => Promise<void> = async () => undefined,
    ) {}

    async start(): Promise<void> {
        ++this.startCount;
        return this.onStart();
    }

    async stop(): Promise<void> {
        ++this.stopCount;
        return this.onStop();
    }

    async sendRequest(): Promise<unknown> {
        return null;
    }

    async sendNotification(): Promise<void> {
        return undefined;
    }
}

function createFakeManager(clients: FakeQLSClient[]): QLSManager {
    let idx = 0;
    return new QLSManager({
        createClient(): QLSClient {
            const c = clients[idx++];
            assert.ok(c, `expected fake client #${idx}`);
            return c;
        },
        getClientOptions(): LanguageClientOptions {
            return {} as LanguageClientOptions;
        },
        getServerOptions(): ServerOptions {
            return {} as ServerOptions;
        },
        log(): void {
            return undefined;
        },
    });
}

describe('Qore installation path discovery (Linux and macOS)', () => {
    it('uses a 10 s default settle window for slow installations', {timeout: TEST_TIMEOUT_MS}, () => {
        assert.equal(DEFAULT_SETTLE_MS, 10_000);
    });

    it('matches libqore library filenames on Linux, macOS, and Windows', {timeout: TEST_TIMEOUT_MS}, () => {
        assert.equal(isLibqoreFilename('libqore.so', 'linux'), true);
        assert.equal(isLibqoreFilename('libqore.so.20', 'linux'), true);
        assert.equal(isLibqoreFilename('libqore.so.20.0.0', 'linux'), true);
        assert.equal(isLibqoreFilename('libqore.so.tmp', 'linux'), false);
        assert.equal(isLibqoreFilename('libqore.20.dylib', 'linux'), false);

        assert.equal(isLibqoreFilename('libqore.dylib', 'darwin'), true);
        assert.equal(isLibqoreFilename('libqore.20.dylib', 'darwin'), true);
        assert.equal(isLibqoreFilename('libqore.20.0.0.dylib', 'darwin'), true);
        assert.equal(isLibqoreFilename('libqore.so.20', 'darwin'), false);

        assert.equal(isLibqoreFilename('libqore.dll', 'win32'), true);
        assert.equal(isLibqoreFilename('qore-20.dll', 'win32'), true);
    });

    it('parses Linux ldd output including multiarch, spaces, and custom LD_LIBRARY_PATH entries', {timeout: TEST_TIMEOUT_MS}, () => {
        const lddOutput = [
            '\tlinux-vdso.so.1 (0x00007ffc12340000)',
            '\tlibqore.so.20 => /usr/lib64/libqore.so.20 (0x00007f0000000000)',
            '\tlibqore.so.21 => not found',
            '\tlibstdc++.so.6 => /lib/x86_64-linux-gnu/libstdc++.so.6 (0x00007f0000100000)',
        ].join('\n');
        assert.deepEqual(parseLddOutput(lddOutput), ['/usr/lib64/libqore.so.20']);

        const debianLdd = '\tlibqore.so.20 => /lib/x86_64-linux-gnu/libqore.so.20 (0x00007f00)\n';
        assert.deepEqual(parseLddOutput(debianLdd), ['/lib/x86_64-linux-gnu/libqore.so.20']);

        const spacedLdd = '\tlibqore.so.20 => /opt/My Qore/lib/libqore.so.20 (0x00007f00)\n';
        assert.deepEqual(parseLddOutput(spacedLdd), ['/opt/My Qore/lib/libqore.so.20']);
    });

    it('parses macOS otool -L (including paths with spaces) and otool -l LC_RPATH output', {timeout: TEST_TIMEOUT_MS}, () => {
        const otoolL = [
            '/opt/homebrew/bin/qore:',
            '\t@rpath/libqore.20.dylib (compatibility version 20.0.0, current version 20.0.0)',
            '\t/Applications/My Qore/lib/libqore.21.dylib (compatibility version 21.0.0, current version 21.0.0)',
            '\t@loader_path/../My Libs/libqore.22.dylib (compatibility version 22.0.0, current version 22.0.0)',
            '\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)',
        ].join('\n');
        assert.deepEqual(parseOtoolLOutput(otoolL), [
            '@rpath/libqore.20.dylib',
            '/Applications/My Qore/lib/libqore.21.dylib',
            '@loader_path/../My Libs/libqore.22.dylib',
        ]);

        const otoolSmallL = [
            'Load command 18',
            '          cmd LC_RPATH',
            '      cmdsize 40',
            '         path @loader_path/../lib (offset 12)',
            'Load command 19',
            '          cmd LC_LOAD_DYLIB',
            '         path /usr/lib/libSystem.B.dylib (offset 24)',
            'Load command 20',
            '          cmd LC_RPATH',
            '      cmdsize 48',
            '         path /Applications/My Qore/lib (offset 12)',
        ].join('\n');
        assert.deepEqual(parseOtoolRpaths(otoolSmallL), [
            '@loader_path/../lib',
            '/Applications/My Qore/lib',
        ]);
    });

    it('resolves macOS paths with DYLD_LIBRARY_PATH before absolute install names, plus @loader_path and @rpath', {timeout: TEST_TIMEOUT_MS}, () => {
        const existing = new Set([
            '/opt/homebrew/Cellar/qore/3.0.0/lib/libqore.20.dylib',
            '/opt/homebrew/opt/qore/lib/libqore.20.dylib',
            '/Applications/My Qore/lib/libqore.20.dylib',
            '/usr/local/lib/libqore.20.dylib',
            '/custom/dyld/libqore.20.dylib',
        ]);
        const fileExists = (p: string) => existing.has(p);

        // DYLD_LIBRARY_PATH takes precedence even when the recorded absolute install name also exists
        assert.equal(
            resolveMacLibraryPath(
                '/opt/homebrew/opt/qore/lib/libqore.20.dylib',
                '/opt/homebrew/bin/qore',
                '/opt/homebrew/Cellar/qore/3.0.0/bin/qore',
                [],
                {DYLD_LIBRARY_PATH: '/custom/dyld'},
                fileExists,
            ),
            '/custom/dyld/libqore.20.dylib',
        );

        // Absolute install name with spaces when DYLD_LIBRARY_PATH is unset
        assert.equal(
            resolveMacLibraryPath(
                '/Applications/My Qore/lib/libqore.20.dylib',
                '/Applications/My Qore/bin/qore',
                '/Applications/My Qore/bin/qore',
                [],
                {},
                fileExists,
            ),
            '/Applications/My Qore/lib/libqore.20.dylib',
        );

        assert.equal(
            resolveMacLibraryPath(
                '@loader_path/../lib/libqore.20.dylib',
                '/opt/homebrew/bin/qore',
                '/opt/homebrew/Cellar/qore/3.0.0/bin/qore',
                [],
                {},
                fileExists,
            ),
            '/opt/homebrew/Cellar/qore/3.0.0/lib/libqore.20.dylib',
        );

        assert.equal(
            resolveMacLibraryPath(
                '@rpath/libqore.20.dylib',
                '/opt/homebrew/bin/qore',
                '/opt/homebrew/Cellar/qore/3.0.0/bin/qore',
                ['@loader_path/../lib'],
                {},
                fileExists,
            ),
            '/opt/homebrew/Cellar/qore/3.0.0/lib/libqore.20.dylib',
        );

        assert.equal(
            resolveMacLibraryPath(
                '@rpath/libqore.20.dylib',
                '/usr/local/bin/qore',
                '/usr/local/bin/qore',
                [],
                {DYLD_LIBRARY_PATH: '/custom/dyld'},
                fileExists,
            ),
            '/custom/dyld/libqore.20.dylib',
        );
    });

    it('computes Linux and macOS candidate library directories from executable paths and env', {timeout: TEST_TIMEOUT_MS}, () => {
        const linuxDirs = getCandidateLibraryDirs('/usr/bin/qore', '/usr/bin/qore', 'linux', {
            LD_LIBRARY_PATH: '/opt/custom/lib',
        });
        assert.equal(linuxDirs[0], '/opt/custom/lib');
        assert.ok(linuxDirs.includes('/usr/lib64'));
        assert.ok(linuxDirs.includes('/usr/lib'));
        assert.ok(linuxDirs.includes('/usr/lib/x86_64-linux-gnu'));
        assert.ok(linuxDirs.includes('/usr/lib/aarch64-linux-gnu'));

        const macDirs = getCandidateLibraryDirs(
            '/opt/homebrew/bin/qore',
            '/opt/homebrew/Cellar/qore/3.0.0/bin/qore',
            'darwin',
            {},
        );
        assert.ok(macDirs.includes('/opt/homebrew/Cellar/qore/3.0.0/lib'));
        assert.ok(macDirs.includes('/opt/homebrew/lib'));
        assert.ok(macDirs.includes('/opt/homebrew/opt/qore/lib'));
    });

    it('discovers Linux targets via ldd and macOS targets via otool with symlink resolution', {timeout: TEST_TIMEOUT_MS}, async () => {
        const linuxTargets = await discoverWatchedTargets('/usr/bin/qore', {shell: false}, {
            platform: 'linux',
            runner: async (cmd, args) => {
                assert.equal(cmd, 'ldd');
                assert.deepEqual(args, ['/usr/bin/qore']);
                return okProbe('\tlibqore.so.20 => /usr/lib64/libqore.so.20 (0x00007f)\n');
            },
            fs: {
                existsSync: p => p === '/usr/bin/qore' || p === '/usr/lib64/libqore.so.20',
                realpathSync: p => p === '/usr/lib64/libqore.so.20' ? '/usr/lib64/libqore.so.20.0.0' : p,
            },
        });
        assert.ok(linuxTargets);
        assert.equal(linuxTargets.resolvedExecutable, '/usr/bin/qore');
        assert.deepEqual(linuxTargets.libraries, ['/usr/lib64/libqore.so.20']);
        assert.deepEqual(linuxTargets.trackedPaths, [
            '/usr/bin/qore',
            '/usr/lib64/libqore.so.20',
            '/usr/lib64/libqore.so.20.0.0',
        ]);

        const macTargets = await discoverWatchedTargets('/opt/homebrew/bin/qore', {shell: false}, {
            platform: 'darwin',
            runner: async (cmd, args) => {
                assert.equal(cmd, 'otool');
                if (args[0] === '-L') {
                    return okProbe('/opt/homebrew/bin/qore:\n\t@rpath/libqore.20.dylib (compatibility version 20.0.0)\n');
                }
                return okProbe('          cmd LC_RPATH\n         path @loader_path/../lib (offset 12)\n');
            },
            fs: {
                existsSync: p => p === '/opt/homebrew/bin/qore'
                    || p === '/opt/homebrew/Cellar/qore/3.0.0/lib/libqore.20.dylib',
                realpathSync: p => {
                    if (p === '/opt/homebrew/bin/qore') {
                        return '/opt/homebrew/Cellar/qore/3.0.0/bin/qore';
                    }
                    if (p === '/opt/homebrew/Cellar/qore/3.0.0/lib/libqore.20.dylib') {
                        return '/opt/homebrew/Cellar/qore/3.0.0/lib/libqore.20.0.0.dylib';
                    }
                    return p;
                },
            },
        });
        assert.ok(macTargets);
        assert.equal(macTargets.resolvedExecutable, '/opt/homebrew/bin/qore');
        assert.equal(macTargets.realExecutable, '/opt/homebrew/Cellar/qore/3.0.0/bin/qore');
        assert.deepEqual(macTargets.libraries, ['/opt/homebrew/Cellar/qore/3.0.0/lib/libqore.20.dylib']);
        assert.deepEqual(macTargets.trackedPaths, [
            '/opt/homebrew/bin/qore',
            '/opt/homebrew/Cellar/qore/3.0.0/bin/qore',
            '/opt/homebrew/Cellar/qore/3.0.0/lib/libqore.20.dylib',
            '/opt/homebrew/Cellar/qore/3.0.0/lib/libqore.20.0.0.dylib',
        ]);
    });

    it('resolves non-absolute executable names via PATH and finds candidate libqore files', {timeout: TEST_TIMEOUT_MS}, () => {
        const resolved = resolveExecutablePath(
            'qore',
            '/nonexistent:/opt/qore/bin:/usr/bin',
            p => p === '/opt/qore/bin/qore',
            ':',
            'linux',
        );
        assert.equal(resolved, '/opt/qore/bin/qore');

        const libs = findCandidateLibqorePaths(
            '/opt/qore/bin/qore',
            '/opt/qore/bin/qore',
            'linux',
            {},
            {
                readdirSync: dir => dir === '/opt/qore/lib64'
                    ? ['libother.so', 'libqore.so.20', 'libqore.so.20.0.0']
                    : [],
            },
        );
        assert.deepEqual(libs, ['/opt/qore/lib64/libqore.so.20', '/opt/qore/lib64/libqore.so.20.0.0']);
    });
});

describe('QoreInstallWatcher with stand-in program and real fs.watch (no polling)', () => {
    it('restarts once after replacing the stand-in qore executable and ignores unrelated files', {timeout: TEST_TIMEOUT_MS}, async () => {
        const root = mkdtempSync(join(tmpdir(), 'qore-watch-exec-'));
        const binDir = join(root, 'bin');
        const libDir = join(root, 'lib');
        mkdirSync(binDir);
        mkdirSync(libDir);
        const qoreExec = join(binDir, 'qore');
        const libFile = join(libDir, 'libqore.so.20.0.0');
        const libLink = join(libDir, 'libqore.so.20');

        atomicWrite(libFile, 'libqore-3.0.0');
        symlinkSync('libqore.so.20.0.0', libLink);
        installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.0\n');

        const restarts: QoreInstallChangeInfo[] = [];
        const failures: QoreInstallFailureInfo[] = [];
        let setIntervalCalls = 0;
        const origSetInterval = globalThis.setInterval;
        (globalThis as unknown as {setInterval: typeof setInterval}).setInterval = ((...args: Parameters<typeof setInterval>) => {
            ++setIntervalCalls;
            return origSetInterval(...args);
        }) as typeof setInterval;

        const watcher = new QoreInstallWatcher({
            executable: qoreExec,
            launchOptions: {shell: false, env: {PATH: process.env.PATH ?? ''}},
            currentVersion: '3.0.0',
            settleMs: 120,
            onRestartReady: async info => {
                restarts.push(info);
                return true;
            },
            onRestartFailed: info => {
                failures.push(info);
            },
            deps: {
                platform: 'linux',
                runner: async (cmd, args, opts, timeout, sig) => {
                    if (cmd === 'ldd') {
                        return failProbe(1, 'not a dynamic executable');
                    }
                    return runProbeAsync(cmd, args, opts, timeout, sig);
                },
            },
        });

        try {
            assert.equal(await watcher.start(), true);
            assert.equal(setIntervalCalls, 0, 'watcher must never poll with setInterval');
            assert.ok(watcher.getWatchedDirectories().includes(binDir));
            assert.ok(watcher.getWatchedDirectories().includes(libDir));
            assert.ok(watcher.getWatchedDirectories().includes(root));

            // Unrelated files in binDir, libDir, and root must not trigger any restart
            writeFileSync(join(binDir, 'other-tool'), 'x');
            writeFileSync(join(libDir, 'libother.so'), 'y');
            writeFileSync(join(root, 'unrelated.txt'), 'z');
            await sleep(250);
            assert.equal(restarts.length, 0);
            assert.equal(failures.length, 0);

            // Replace qore executable atomically with version 3.0.1
            installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.1\n');
            await waitFor(() => restarts.length === 1);

            assert.equal(restarts[0].version, '3.0.1');
            assert.equal(restarts[0].previousVersion, '3.0.0');
            assert.equal(failures.length, 0);
            assert.equal(setIntervalCalls, 0);
        } finally {
            (globalThis as unknown as {setInterval: typeof setInterval}).setInterval = origSetInterval;
            watcher.dispose();
            assert.deepEqual(watcher.getWatchedDirectories(), []);
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('re-arms inner watches when bin or lib directories are renamed, removed, or recreated', {timeout: TEST_TIMEOUT_MS}, async () => {
        const root = mkdtempSync(join(tmpdir(), 'qore-watch-dir-'));
        const binDir = join(root, 'bin');
        const libDir = join(root, 'lib');
        mkdirSync(binDir);
        mkdirSync(libDir);

        const qoreExec = join(binDir, 'qore');
        const libFile = join(libDir, 'libqore.so.20');
        const versionFile = join(root, 'version.txt');
        writeFileSync(versionFile, '3.0.0\n');
        atomicWrite(libFile, 'L0');
        installStandInQore(qoreExec, `#!/bin/sh\ncat "${versionFile}"\n`);

        const restarts: QoreInstallChangeInfo[] = [];
        const failures: QoreInstallFailureInfo[] = [];
        const watcher = new QoreInstallWatcher({
            executable: qoreExec,
            launchOptions: {shell: false, env: {PATH: process.env.PATH ?? ''}},
            currentVersion: '3.0.0',
            settleMs: 120,
            onRestartReady: async info => {
                restarts.push(info);
                return true;
            },
            onRestartFailed: info => {
                failures.push(info);
            },
            deps: {
                platform: 'linux',
                runner: async (cmd, args, opts, timeout, sig) => {
                    if (cmd === 'ldd') {
                        return failProbe(1, 'not a dynamic executable');
                    }
                    return runProbeAsync(cmd, args, opts, timeout, sig);
                },
            },
        });

        try {
            assert.equal(await watcher.start(), true);

            // 1. Rename bin -> previous, recreate bin with new qore (directory replacement)
            writeFileSync(versionFile, '3.0.1\n');
            renameSync(binDir, join(root, 'previous-bin'));
            mkdirSync(binDir);
            installStandInQore(qoreExec, `#!/bin/sh\ncat "${versionFile}"\n#B\n`);
            await waitFor(() => restarts.length === 1);
            assert.equal(restarts[0].version, '3.0.1');

            // 2. Replace qore inside the newly recreated bin directory (proves inner watch re-armed on new inode)
            writeFileSync(versionFile, '3.0.2\n');
            installStandInQore(qoreExec, `#!/bin/sh\ncat "${versionFile}"\n#C\n`);
            await waitFor(() => restarts.length === 2);
            assert.equal(restarts[1].version, '3.0.2');

            // 3. Remove and recreate lib directory with new libqore
            writeFileSync(versionFile, '3.0.3\n');
            rmSync(libDir, {recursive: true, force: true});
            mkdirSync(libDir);
            atomicWrite(libFile, 'L1');
            await waitFor(() => restarts.length === 3);
            assert.equal(restarts[2].version, '3.0.3');

            // 4. Replace libqore inside the recreated lib directory (proves inner lib watch re-armed on new inode)
            writeFileSync(versionFile, '3.0.4\n');
            atomicWrite(libFile, 'L2');
            await waitFor(() => restarts.length === 4);
            assert.equal(restarts[3].version, '3.0.4');
            assert.equal(failures.length, 0);
        } finally {
            watcher.dispose();
            assert.deepEqual(watcher.getWatchedDirectories(), []);
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('re-arms after a directory watcher emits an error event', {timeout: TEST_TIMEOUT_MS}, async () => {
        const root = mkdtempSync(join(tmpdir(), 'qore-watch-err-'));
        const binDir = join(root, 'bin');
        mkdirSync(binDir);
        const qoreExec = join(binDir, 'qore');
        installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.0\n');

        let binWatchCount = 0;
        let firstBinWatcher: EventEmitter | undefined;
        const wrappedWatch = ((target: string, opts: unknown, listener: unknown) => {
            const w = watch(target, opts as {persistent?: boolean}, listener as (ev: string, fn: string | null) => void);
            if (target === binDir) {
                ++binWatchCount;
                if (binWatchCount === 1) {
                    firstBinWatcher = w;
                }
            }
            return w;
        }) as typeof watch;

        const restarts: QoreInstallChangeInfo[] = [];
        const watcher = new QoreInstallWatcher({
            executable: qoreExec,
            launchOptions: {shell: false, env: {PATH: process.env.PATH ?? ''}},
            currentVersion: '3.0.0',
            settleMs: 120,
            onRestartReady: async info => {
                restarts.push(info);
                return true;
            },
            onRestartFailed: info => {
                assert.fail(`unexpected failure: ${formatRestartFailureMessage(info)}`);
            },
            deps: {
                platform: 'linux',
                fs: {watch: wrappedWatch},
                runner: async (cmd, args, opts, timeout, sig) => {
                    if (cmd === 'ldd') {
                        return failProbe(1, 'not a dynamic executable');
                    }
                    return runProbeAsync(cmd, args, opts, timeout, sig);
                },
            },
        });

        try {
            assert.equal(await watcher.start(), true);
            assert.ok(firstBinWatcher);
            assert.equal(binWatchCount, 1);

            // Simulate a watcher error on binDir; watcher must re-arm a fresh handle
            firstBinWatcher.emit('error', new Error('simulated watch error'));
            await waitFor(() => binWatchCount >= 2);

            installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.1\n');
            await waitFor(() => restarts.length === 1);
            assert.equal(restarts[0].version, '3.0.1');
        } finally {
            watcher.dispose();
            assert.deepEqual(watcher.getWatchedDirectories(), []);
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('restarts when a symlinked libqore target is replaced and when the symlink is retargeted across directories', {timeout: TEST_TIMEOUT_MS}, async () => {
        const root = mkdtempSync(join(tmpdir(), 'qore-watch-symlink-'));
        const binDir = join(root, 'bin');
        const libDir = join(root, 'lib');
        const cellarV1 = join(root, 'cellar', '3.0.0', 'lib');
        const cellarV2 = join(root, 'cellar', '3.0.1', 'lib');
        mkdirSync(binDir, {recursive: true});
        mkdirSync(libDir, {recursive: true});
        mkdirSync(cellarV1, {recursive: true});
        mkdirSync(cellarV2, {recursive: true});

        const qoreExec = join(binDir, 'qore');
        const versionFile = join(root, 'version.txt');
        const targetV1 = join(cellarV1, 'libqore.20.0.0.dylib');
        const targetV2 = join(cellarV2, 'libqore.20.0.1.dylib');
        const libLink = join(libDir, 'libqore.20.dylib');

        writeFileSync(versionFile, '3.0.0\n');
        atomicWrite(targetV1, 'v1-initial');
        symlinkSync(targetV1, libLink);
        installStandInQore(qoreExec, `#!/bin/sh\ncat "${versionFile}"\n`);

        const idBefore = captureFileIdentity(libLink);
        assert.equal(idBefore.exists, true);
        assert.equal(idBefore.linkTarget, targetV1);
        assert.equal(idBefore.realPath, targetV1);

        const restarts: QoreInstallChangeInfo[] = [];
        const watcher = new QoreInstallWatcher({
            executable: qoreExec,
            launchOptions: {shell: false, env: {PATH: process.env.PATH ?? ''}},
            currentVersion: '3.0.0',
            settleMs: 120,
            onRestartReady: async info => {
                restarts.push(info);
                return true;
            },
            onRestartFailed: info => {
                assert.fail(`unexpected failure: ${formatRestartFailureMessage(info)}`);
            },
            deps: {
                platform: 'darwin',
                runner: async (cmd, args, opts, timeout, sig) => {
                    if (cmd === 'otool' && args[0] === '-L') {
                        return okProbe(`${qoreExec}:\n\t${libLink} (compatibility version 20.0.0)\n`);
                    }
                    return runProbeAsync(cmd, args, opts, timeout, sig);
                },
            },
        });

        try {
            assert.equal(await watcher.start(), true);
            assert.ok(watcher.getWatchedDirectories().includes(libDir));
            assert.ok(watcher.getWatchedDirectories().includes(cellarV1));

            // 1. Replace the symlink TARGET file in cellarV1 while the symlink itself is unchanged
            writeFileSync(versionFile, '3.0.0-rebuild\n');
            atomicWrite(targetV1, 'v1-replaced-content');
            await waitFor(() => restarts.length === 1);
            assert.equal(restarts[0].version, '3.0.0-rebuild');

            // 2. Retarget the symlink to a new file in cellarV2 (Homebrew-style upgrade)
            writeFileSync(versionFile, '3.0.1\n');
            atomicWrite(targetV2, 'v2-initial');
            atomicSymlink(targetV2, libLink);
            await waitFor(() => restarts.length === 2);
            assert.equal(restarts[1].version, '3.0.1');

            const idAfter = captureFileIdentity(libLink);
            assert.equal(fileIdentityEquals(idBefore, idAfter), false);
            assert.equal(idAfter.realPath, targetV2);

            await waitFor(() => watcher.getWatchedDirectories().includes(cellarV2));
            writeFileSync(versionFile, '3.0.2\n');
            atomicWrite(targetV2, 'v2-patched');
            await waitFor(() => restarts.length === 3);
            assert.equal(restarts[2].version, '3.0.2');
        } finally {
            watcher.dispose();
            assert.deepEqual(watcher.getWatchedDirectories(), []);
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('waits for multi-file installation changes to settle before restarting once', {timeout: TEST_TIMEOUT_MS}, async () => {
        const root = mkdtempSync(join(tmpdir(), 'qore-watch-settle-'));
        const binDir = join(root, 'bin');
        const libDir = join(root, 'lib');
        mkdirSync(binDir);
        mkdirSync(libDir);

        const qoreExec = join(binDir, 'qore');
        const libFile = join(libDir, 'libqore.so.20.0.0');
        const libLink = join(libDir, 'libqore.so.20');
        atomicWrite(libFile, 'v1');
        symlinkSync('libqore.so.20.0.0', libLink);
        installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.0\n');

        let probeCount = 0;
        const restarts: QoreInstallChangeInfo[] = [];
        const watcher = new QoreInstallWatcher({
            executable: qoreExec,
            launchOptions: {shell: false, env: {PATH: process.env.PATH ?? ''}},
            currentVersion: '3.0.0',
            settleMs: 220,
            onRestartReady: async info => {
                restarts.push(info);
                return true;
            },
            onRestartFailed: info => {
                assert.fail(`unexpected failure: ${formatRestartFailureMessage(info)}`);
            },
            deps: {
                platform: 'linux',
                runner: async (cmd, args, opts, timeout, sig) => {
                    if (cmd === 'ldd') {
                        return okProbe(`\tlibqore.so.20 => ${libLink} (0x0)\n`);
                    }
                    ++probeCount;
                    return runProbeAsync(cmd, args, opts, timeout, sig);
                },
            },
        });

        try {
            assert.equal(await watcher.start(), true);

            // Simulate a multi-step installation faster than settleMs
            atomicWrite(libFile, 'v2-part1');
            await sleep(80);
            const libFileNew = join(libDir, 'libqore.so.20.0.1');
            atomicWrite(libFileNew, 'v2-part2');
            atomicSymlink('libqore.so.20.0.1', libLink);
            await sleep(80);
            installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.1\n');

            await waitFor(() => restarts.length === 1);
            await sleep(300);

            assert.equal(restarts.length, 1, 'multi-file install must produce a single restart');
            assert.equal(probeCount, 1, 'probe must run only after all changes settle');
            assert.equal(restarts[0].version, '3.0.1');
        } finally {
            watcher.dispose();
            assert.deepEqual(watcher.getWatchedDirectories(), []);
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('never loses a file change that arrives during onRestartReady and runs a follow-up check onto the final files', {timeout: TEST_TIMEOUT_MS}, async () => {
        const root = mkdtempSync(join(tmpdir(), 'qore-watch-during-'));
        const binDir = join(root, 'bin');
        const libDir = join(root, 'lib');
        mkdirSync(binDir);
        mkdirSync(libDir);

        const qoreExec = join(binDir, 'qore');
        const libFile = join(libDir, 'libqore.so.20');
        const versionFile = join(root, 'version.txt');
        writeFileSync(versionFile, '3.0.0\n');
        atomicWrite(libFile, 'L0');
        installStandInQore(qoreExec, `#!/bin/sh\ncat "${versionFile}"\n`);

        const restarts: QoreInstallChangeInfo[] = [];
        const firstCallbackStarted = deferred<void>();
        const allowFirstCallbackToFinish = deferred<void>();

        const watcher = new QoreInstallWatcher({
            executable: qoreExec,
            launchOptions: {shell: false, env: {PATH: process.env.PATH ?? ''}},
            currentVersion: '3.0.0',
            settleMs: 120,
            onRestartReady: async info => {
                restarts.push(info);
                if (restarts.length === 1) {
                    firstCallbackStarted.resolve();
                    await allowFirstCallbackToFinish.promise;
                }
                return true;
            },
            onRestartFailed: info => {
                assert.fail(`unexpected failure: ${formatRestartFailureMessage(info)}`);
            },
            deps: {
                platform: 'linux',
                runner: async (cmd, args, opts, timeout, sig) => {
                    if (cmd === 'ldd') {
                        return okProbe(`\tlibqore.so.20 => ${libFile} (0x0)\n`);
                    }
                    return runProbeAsync(cmd, args, opts, timeout, sig);
                },
            },
        });

        try {
            assert.equal(await watcher.start(), true);

            // Step 1: replace qore -> triggers restart #1
            writeFileSync(versionFile, '3.0.1\n');
            installStandInQore(qoreExec, `#!/bin/sh\ncat "${versionFile}"\n#1\n`);
            await firstCallbackStarted.promise;

            // Step 2: while onRestartReady #1 is still running, replace libqore (final install file!)
            writeFileSync(versionFile, '3.0.2\n');
            atomicWrite(libFile, 'L1-during-restart');
            await sleep(50);

            // Let restart #1 finish; watcher MUST NOT swallow L1-during-restart and MUST restart onto 3.0.2
            allowFirstCallbackToFinish.resolve();
            await waitFor(() => restarts.length === 2);
            assert.equal(restarts[0].version, '3.0.1');
            assert.equal(restarts[1].version, '3.0.2');

            // Step 3: delayed write well after settleMs also triggers a clean follow-up restart
            await sleep(200);
            writeFileSync(versionFile, '3.0.3\n');
            atomicWrite(libFile, 'L2-delayed');
            await waitFor(() => restarts.length === 3);
            assert.equal(restarts[2].version, '3.0.3');
        } finally {
            allowFirstCallbackToFinish.resolve();
            watcher.dispose();
            assert.deepEqual(watcher.getWatchedDirectories(), []);
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('keeps the old server and notifies once if the new Qore cannot start, then recovers when fixed', {timeout: TEST_TIMEOUT_MS}, async () => {
        const root = mkdtempSync(join(tmpdir(), 'qore-watch-fail-'));
        const binDir = join(root, 'bin');
        const libDir = join(root, 'lib');
        mkdirSync(binDir);
        mkdirSync(libDir);

        const qoreExec = join(binDir, 'qore');
        const libFile = join(libDir, 'libqore.so.20');
        atomicWrite(libFile, 'v1');
        installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.0\n');

        const restarts: QoreInstallChangeInfo[] = [];
        const failures: QoreInstallFailureInfo[] = [];
        const watcher = new QoreInstallWatcher({
            executable: qoreExec,
            launchOptions: {shell: false, env: {PATH: process.env.PATH ?? ''}},
            currentVersion: '3.0.0',
            settleMs: 120,
            onRestartReady: async info => {
                restarts.push(info);
                return true;
            },
            onRestartFailed: info => {
                failures.push(info);
            },
            deps: {
                platform: 'linux',
                runner: async (cmd, args, opts, timeout, sig) => {
                    if (cmd === 'ldd') {
                        return okProbe(`\tlibqore.so.20 => ${libFile} (0x0)\n`);
                    }
                    return runProbeAsync(cmd, args, opts, timeout, sig);
                },
            },
        });

        try {
            assert.equal(await watcher.start(), true);

            // Replace qore with a broken binary (simulating missing shared library / failed start)
            installStandInQore(qoreExec, '#!/bin/sh\necho "error while loading shared libraries: libqore.so.20" >&2\nexit 127\n');
            await waitFor(() => failures.length === 1);
            assert.equal(restarts.length, 0, 'old server must stay running when new Qore fails');
            assert.equal(failures[0].probe.status, 'error');
            const message = formatRestartFailureMessage(failures[0]);
            assert.match(message, /Keeping the existing Qore Language Server running/);

            // Another change while still broken must NOT notify a second time
            atomicWrite(libFile, 'v2-still-broken');
            await sleep(300);
            assert.equal(failures.length, 1, 'user must only be warned once while broken');
            assert.equal(restarts.length, 0);

            // Removing qore while still broken also must not spam notifications
            unlinkSync(qoreExec);
            await sleep(250);
            assert.equal(failures.length, 1);
            assert.equal(restarts.length, 0);

            // Installing a working Qore 3.0.2 recovers and restarts the server
            installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.2\n');
            await waitFor(() => restarts.length === 1);
            assert.equal(restarts[0].version, '3.0.2');
            assert.equal(failures.length, 1);
        } finally {
            watcher.dispose();
            assert.deepEqual(watcher.getWatchedDirectories(), []);
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('stops watching and cancels pending restarts on dispose()', {timeout: TEST_TIMEOUT_MS}, async () => {
        const root = mkdtempSync(join(tmpdir(), 'qore-watch-dispose-'));
        const binDir = join(root, 'bin');
        mkdirSync(binDir);
        const qoreExec = join(binDir, 'qore');
        installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.0\n');

        let restartCount = 0;
        const watcher = new QoreInstallWatcher({
            executable: qoreExec,
            launchOptions: {shell: false, env: {PATH: process.env.PATH ?? ''}},
            currentVersion: '3.0.0',
            settleMs: 120,
            onRestartReady: async () => {
                ++restartCount;
                return true;
            },
            onRestartFailed: () => undefined,
            deps: {
                platform: 'linux',
                runner: async (cmd, args, opts, timeout, sig) => {
                    if (cmd === 'ldd') {
                        return failProbe();
                    }
                    return runProbeAsync(cmd, args, opts, timeout, sig);
                },
            },
        });

        try {
            assert.equal(await watcher.start(), true);
            installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.1\n');
            watcher.dispose();
            assert.deepEqual(watcher.getWatchedDirectories(), []);
            await sleep(250);
            assert.equal(restartCount, 0);
        } finally {
            watcher.dispose();
            rmSync(root, {recursive: true, force: true});
        }
    });
});

describe('QlsInstallRestartCoordinator (extension boundary: timeout, recovery, deactivate)', () => {
    it('fails closed on QLS probe timeout, keeps the old server running, and warns once', {timeout: TEST_TIMEOUT_MS}, async () => {
        const oldClient = new FakeQLSClient();
        const manager = createFakeManager([oldClient]);
        const launchCfg = new QoreLaunchConfig('/usr/bin/qore');
        await manager.startWithLaunchConfig(launchCfg);
        assert.equal(oldClient.startCount, 1);

        const warnings: string[] = [];
        const errors: string[] = [];
        const versions: string[] = [];
        const coordinator = new QlsInstallRestartCoordinator({
            qlsManager: manager,
            launchCfg,
            isTrusted: () => true,
            isStillCurrent: () => true,
            onVersionUpdated: v => versions.push(v),
            onWarning: m => warnings.push(m),
            onError: m => errors.push(m),
            onLog: () => undefined,
            probeQLS: async (): Promise<ComponentProbeResult> => ({
                ok: false,
                timedOut: true,
                aborted: false,
            }),
        });

        const info: QoreInstallChangeInfo = {
            executable: '/usr/bin/qore',
            resolvedExecutable: '/usr/bin/qore',
            version: '3.0.1',
            previousVersion: '3.0.0',
            changedPaths: ['/usr/bin/qore'],
        };

        assert.equal(await coordinator.handleRestartReady(info), false);
        assert.equal(oldClient.stopCount, 0, 'old server must not be stopped when QLS probe times out');
        assert.equal(manager.started(), true);
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /timed out/i);
        assert.deepEqual(versions, []);
        assert.deepEqual(errors, []);

        // Second timeout does not spam warnings
        assert.equal(await coordinator.handleRestartReady(info), false);
        assert.equal(warnings.length, 1);
        assert.equal(oldClient.stopCount, 0);
        coordinator.dispose();
    });

    it('recovers on the next installation event after a failed QLS restart', {timeout: TEST_TIMEOUT_MS}, async () => {
        const root = mkdtempSync(join(tmpdir(), 'qore-coord-recover-'));
        const binDir = join(root, 'bin');
        mkdirSync(binDir);
        const qoreExec = join(binDir, 'qore');
        installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.0\n');

        const oldClient = new FakeQLSClient();
        const failingClient = new FakeQLSClient(async () => {
            throw new Error('simulated QLS start failure');
        });
        const recoveredClient = new FakeQLSClient();
        const manager = createFakeManager([oldClient, failingClient, recoveredClient]);
        const launchCfg = new QoreLaunchConfig(qoreExec, {PATH: process.env.PATH ?? ''});
        await manager.startWithLaunchConfig(launchCfg);

        const errors: string[] = [];
        const versions: string[] = [];
        const coordinator = new QlsInstallRestartCoordinator({
            qlsManager: manager,
            launchCfg,
            isTrusted: () => true,
            isStillCurrent: () => true,
            onVersionUpdated: v => versions.push(v),
            onWarning: () => undefined,
            onError: m => errors.push(m),
            onLog: () => undefined,
            probeQLS: async () => ({ok: true, timedOut: false, aborted: false}),
        });

        const watcher = new QoreInstallWatcher({
            executable: qoreExec,
            launchOptions: launchCfg.getLaunchOptions(),
            currentVersion: '3.0.0',
            settleMs: 120,
            onRestartReady: info => coordinator.handleRestartReady(info),
            onRestartFailed: info => coordinator.handleRestartFailed(info),
            deps: {
                platform: 'linux',
                runner: async (cmd, args, opts, timeout, sig) => {
                    if (cmd === 'ldd') {
                        return failProbe(1, 'not a dynamic executable');
                    }
                    return runProbeAsync(cmd, args, opts, timeout, sig);
                },
            },
        });

        try {
            assert.equal(await watcher.start(), true);

            // First reinstall: QLS start throws -> manager is stopped, error logged once
            installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.1\n');
            await waitFor(() => errors.length === 1);
            assert.equal(oldClient.stopCount, 1);
            assert.equal(failingClient.startCount, 1);
            assert.equal(manager.started(), false);

            // Second reinstall: coordinator MUST recover automatically even though manager.started() is false
            installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.2\n');
            await waitFor(() => recoveredClient.startCount === 1);
            assert.equal(manager.started(), true);
            assert.equal(manager.languageClientReady(), true);
            assert.equal(versions.at(-1), '3.0.2');
        } finally {
            coordinator.dispose();
            watcher.dispose();
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('aborts in-flight QLS probe and starts nothing after deactivate during probe or stop', {timeout: TEST_TIMEOUT_MS}, async () => {
        // Case A: deactivate while probeQLS is in flight
        const oldClientA = new FakeQLSClient();
        const neverStartedA = new FakeQLSClient();
        const managerA = createFakeManager([oldClientA, neverStartedA]);
        const launchCfg = new QoreLaunchConfig('/usr/bin/qore');
        await managerA.startWithLaunchConfig(launchCfg);

        const probeStarted = deferred<void>();
        let probeSignalAborted = false;
        let deactivated = false;
        const coordA = new QlsInstallRestartCoordinator({
            qlsManager: managerA,
            launchCfg,
            isTrusted: () => true,
            isStillCurrent: () => !deactivated,
            onVersionUpdated: () => undefined,
            onWarning: () => undefined,
            onError: () => undefined,
            onLog: () => undefined,
            probeQLS: (_exec, _opts, _timeout, signal) => new Promise<ComponentProbeResult>(resolve => {
                probeStarted.resolve();
                signal?.addEventListener('abort', () => {
                    probeSignalAborted = true;
                    resolve({ok: false, timedOut: false, aborted: true});
                }, {once: true});
            }),
        });

        const info: QoreInstallChangeInfo = {
            executable: '/usr/bin/qore',
            resolvedExecutable: '/usr/bin/qore',
            version: '3.0.1',
            previousVersion: '3.0.0',
            changedPaths: ['/usr/bin/qore'],
        };

        const restartPromiseA = coordA.handleRestartReady(info);
        await probeStarted.promise;
        deactivated = true;
        coordA.dispose();
        assert.equal(await restartPromiseA, false);
        assert.equal(probeSignalAborted, true, 'dispose/deactivate must abort the in-flight QLS probe');
        assert.equal(neverStartedA.startCount, 0);

        // Case B: deactivate while qlsManager.stop() is in flight -> startWithLaunchConfig must NEVER run
        const stopStarted = deferred<void>();
        const allowStopToFinish = deferred<void>();
        const oldClientB = new FakeQLSClient(
            async () => undefined,
            async () => {
                stopStarted.resolve();
                await allowStopToFinish.promise;
            },
        );
        const neverStartedB = new FakeQLSClient();
        const managerB = createFakeManager([oldClientB, neverStartedB]);
        await managerB.startWithLaunchConfig(launchCfg);

        let deactivatedB = false;
        const coordB = new QlsInstallRestartCoordinator({
            qlsManager: managerB,
            launchCfg,
            isTrusted: () => true,
            isStillCurrent: () => !deactivatedB,
            onVersionUpdated: () => undefined,
            onWarning: () => undefined,
            onError: () => undefined,
            onLog: () => undefined,
            probeQLS: async () => ({ok: true, timedOut: false, aborted: false}),
        });

        const restartPromiseB = coordB.handleRestartReady(info);
        await stopStarted.promise;
        deactivatedB = true;
        coordB.dispose();
        allowStopToFinish.resolve();
        assert.equal(await restartPromiseB, false);
        assert.equal(oldClientB.stopCount, 1);
        assert.equal(neverStartedB.startCount, 0, 'nothing may start after deactivate');
    });

    it('aborts manual or config stopFirst re-initialization when deactivated during stop()', {timeout: TEST_TIMEOUT_MS}, async () => {
        const stopStarted = deferred<void>();
        const allowStopToFinish = deferred<void>();
        const oldClient = new FakeQLSClient(
            async () => undefined,
            async () => {
                stopStarted.resolve();
                await allowStopToFinish.promise;
            },
        );
        const manager = createFakeManager([oldClient]);
        const launchCfg = new QoreLaunchConfig('/usr/bin/qore');
        await manager.startWithLaunchConfig(launchCfg);

        let deactivated = false;
        let cleared = false;
        const initPromise = stopBeforeEnvironmentInit({
            isDeactivated: () => deactivated,
            stopCurrent: () => manager.stop(),
            clearState: () => {
                cleared = true;
            },
        });

        await stopStarted.promise;
        deactivated = true;
        allowStopToFinish.resolve();

        assert.equal(await initPromise, false, 'must not continue initialization after deactivate during stopFirst');
        assert.equal(oldClient.stopCount, 1);
        assert.equal(cleared, true);

        // Active (non-deactivated) stopFirst proceeds normally
        const activeClient = new FakeQLSClient();
        const activeManager = createFakeManager([activeClient]);
        await activeManager.startWithLaunchConfig(launchCfg);
        let activeCleared = false;
        const ok = await stopBeforeEnvironmentInit({
            isDeactivated: () => false,
            stopCurrent: () => activeManager.stop(),
            clearState: () => {
                activeCleared = true;
            },
        });
        assert.equal(ok, true);
        assert.equal(activeClient.stopCount, 1);
        assert.equal(activeCleared, true);
    });
});
