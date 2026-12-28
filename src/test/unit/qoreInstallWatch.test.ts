/* qoreInstallWatch.test.ts Copyright 2026 Qore Technologies, s.r.o. */

import assert from 'node:assert/strict';
import {
    chmodSync,
    mkdtempSync,
    mkdirSync,
    renameSync,
    rmSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { AsyncProbeResult, runProbeAsync } from '../../qoreChecks';
import {
    captureFileIdentity,
    discoverWatchedTargets,
    fileIdentityEquals,
    findCandidateLibqorePaths,
    formatRestartFailureMessage,
    getCandidateLibraryDirs,
    isLibqoreFilename,
    parseLddOutput,
    parseOtoolLOutput,
    parseOtoolRpaths,
    QoreInstallChangeInfo,
    QoreInstallFailureInfo,
    QoreInstallWatcher,
    resolveExecutablePath,
    resolveMacLibraryPath,
} from '../../qoreInstallWatch';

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

function waitFor(condition: () => boolean, timeoutMs = 4000, stepMs = 20): Promise<void> {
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

describe('Qore installation path discovery (Linux and macOS)', () => {
    it('matches libqore library filenames on Linux, macOS, and Windows', () => {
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

    it('parses Linux ldd output including multiarch and custom LD_LIBRARY_PATH entries', () => {
        const lddOutput = [
            '\tlinux-vdso.so.1 (0x00007ffc12340000)',
            '\tlibqore.so.20 => /usr/lib64/libqore.so.20 (0x00007f0000000000)',
            '\tlibqore.so.21 => not found',
            '\tlibstdc++.so.6 => /lib/x86_64-linux-gnu/libstdc++.so.6 (0x00007f0000100000)',
        ].join('\n');
        assert.deepEqual(parseLddOutput(lddOutput), ['/usr/lib64/libqore.so.20']);

        const debianLdd = '\tlibqore.so.20 => /lib/x86_64-linux-gnu/libqore.so.20 (0x00007f00)\n';
        assert.deepEqual(parseLddOutput(debianLdd), ['/lib/x86_64-linux-gnu/libqore.so.20']);
    });

    it('parses macOS otool -L and otool -l LC_RPATH output', () => {
        const otoolL = [
            '/opt/homebrew/bin/qore:',
            '\t@rpath/libqore.20.dylib (compatibility version 20.0.0, current version 20.0.0)',
            '\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)',
        ].join('\n');
        assert.deepEqual(parseOtoolLOutput(otoolL), ['@rpath/libqore.20.dylib']);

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
            '         path /opt/homebrew/opt/qore/lib (offset 12)',
        ].join('\n');
        assert.deepEqual(parseOtoolRpaths(otoolSmallL), [
            '@loader_path/../lib',
            '/opt/homebrew/opt/qore/lib',
        ]);
    });

    it('resolves macOS absolute, @loader_path, @executable_path, and @rpath library paths', () => {
        const existing = new Set([
            '/opt/homebrew/Cellar/qore/3.0.0/lib/libqore.20.dylib',
            '/opt/homebrew/opt/qore/lib/libqore.20.dylib',
            '/usr/local/lib/libqore.20.dylib',
            '/custom/dyld/libqore.20.dylib',
        ]);
        const fileExists = (p: string) => existing.has(p);

        assert.equal(
            resolveMacLibraryPath(
                '/opt/homebrew/opt/qore/lib/libqore.20.dylib',
                '/opt/homebrew/bin/qore',
                '/opt/homebrew/Cellar/qore/3.0.0/bin/qore',
                [],
                {},
                fileExists,
            ),
            '/opt/homebrew/opt/qore/lib/libqore.20.dylib',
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

    it('computes Linux and macOS candidate library directories from executable paths and env', () => {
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

    it('discovers Linux targets via ldd and macOS targets via otool with symlink resolution', async () => {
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

    it('resolves non-absolute executable names via PATH and finds candidate libqore files', () => {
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
    it('restarts once after replacing the stand-in qore executable and ignores unrelated files', async () => {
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

            // Unrelated files in binDir and libDir must not trigger any restart
            writeFileSync(join(binDir, 'other-tool'), 'x');
            writeFileSync(join(libDir, 'libother.so'), 'y');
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
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('restarts when a symlinked libqore target is replaced and when the symlink is retargeted across directories', async () => {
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

        // Verify FileIdentity captures symlink target and resolved path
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

            // Wait briefly for post-restart watch refresh, then verify cellarV2 is now watched too
            await waitFor(() => watcher.getWatchedDirectories().includes(cellarV2));
            writeFileSync(versionFile, '3.0.2\n');
            atomicWrite(targetV2, 'v2-patched');
            await waitFor(() => restarts.length === 3);
            assert.equal(restarts[2].version, '3.0.2');
        } finally {
            watcher.dispose();
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('waits for multi-file installation changes to settle before restarting once', async () => {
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
            settleMs: 200,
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

            // Simulate a multi-step installation: first write lib, then update symlink, then replace qore
            atomicWrite(libFile, 'v2-part1');
            await sleep(70);
            const libFileNew = join(libDir, 'libqore.so.20.0.1');
            atomicWrite(libFileNew, 'v2-part2');
            atomicSymlink('libqore.so.20.0.1', libLink);
            await sleep(70);
            installStandInQore(qoreExec, '#!/bin/sh\necho 3.0.1\n');

            await waitFor(() => restarts.length === 1);
            await sleep(300);

            assert.equal(restarts.length, 1, 'multi-file install must produce a single restart');
            assert.equal(probeCount, 1, 'probe must run only after all changes settle');
            assert.equal(restarts[0].version, '3.0.1');
        } finally {
            watcher.dispose();
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('keeps the old server and notifies once if the new Qore cannot start, then recovers when fixed', async () => {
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
            rmSync(root, {recursive: true, force: true});
        }
    });

    it('stops watching and cancels pending restarts on dispose()', async () => {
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
            // Dispose before settle timer fires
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
