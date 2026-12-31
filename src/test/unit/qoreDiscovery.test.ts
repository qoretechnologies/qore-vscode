/* qoreDiscovery.test.ts Copyright 2026 Qore Technologies, s.r.o. */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
    AsyncProbeResult,
    probeDebuggerAsync,
    probeQLSAsync,
    probeQoreExecutable,
    runProbeAsync,
} from '../../qoreChecks';
import {
    discoverQore3,
    formatInstallIssueMessage,
    getStandardQoreCandidates,
    QORE_INSTALL_URL,
} from '../../qoreDiscovery';

function okResult(stdout: string): AsyncProbeResult {
    return {status: 0, signal: null, stdout, stderr: '', timedOut: false, aborted: false};
}

function enoentResult(): AsyncProbeResult {
    const err = new Error('spawn ENOENT') as NodeJS.ErrnoException;
    err.code = 'ENOENT';
    return {status: null, signal: null, stdout: '', stderr: '', error: err, timedOut: false, aborted: false};
}

function timeoutResult(): AsyncProbeResult {
    return {status: null, signal: null, stdout: '', stderr: '', timedOut: true, aborted: false};
}

function abortedResult(): AsyncProbeResult {
    return {status: null, signal: null, stdout: '', stderr: '', timedOut: false, aborted: true};
}

describe('async Qore 3 discovery and probes', () => {
    it('uses the canonical qore.org install URL', () => {
        assert.equal(QORE_INSTALL_URL, 'https://qore.org/install/');
    });

    it('returns platform-appropriate standard candidate locations', () => {
        assert.deepEqual(getStandardQoreCandidates('darwin'), [
            '/opt/homebrew/bin/qore',
            '/usr/local/bin/qore',
            '/usr/bin/qore',
        ]);
        assert.deepEqual(getStandardQoreCandidates('linux'), [
            '/usr/bin/qore',
            '/usr/local/bin/qore',
        ]);
        assert.deepEqual(getStandardQoreCandidates('win32'), []);
    });

    it('accepts Qore 3.0+ found on PATH without probing fallback candidates', async () => {
        const probed: string[] = [];
        const result = await discoverQore3('qore', {shell: false}, {
            platform: 'darwin',
            fileExists: () => true,
            runner: async exec => {
                probed.push(exec);
                return okResult('3.0.0\n');
            },
        });
        assert.equal(result.status, 'ok');
        assert.equal(result.executable, 'qore');
        assert.equal(result.version, '3.0.0');
        assert.equal(result.fromStandardPath, false);
        assert.deepEqual(probed, ['qore']);
    });

    it('falls back to standard locations on macOS when PATH has no qore', async () => {
        const probed: string[] = [];
        const result = await discoverQore3('qore', {shell: false}, {
            platform: 'darwin',
            fileExists: path => path === '/opt/homebrew/bin/qore',
            runner: async exec => {
                probed.push(exec);
                return exec === '/opt/homebrew/bin/qore' ? okResult('3.0.1') : enoentResult();
            },
        });
        assert.equal(result.status, 'ok');
        assert.equal(result.executable, '/opt/homebrew/bin/qore');
        assert.equal(result.fromStandardPath, true);
        assert.equal(result.overriddenPathVersion, undefined);
        assert.deepEqual(probed, ['qore', '/opt/homebrew/bin/qore']);
    });

    it('prefers Qore 3.x in a standard path over Qore 2.x on PATH and records the overridden version', async () => {
        const logs: string[] = [];
        const result = await discoverQore3('qore', {shell: false}, {
            platform: 'darwin',
            fileExists: path => path === '/opt/homebrew/bin/qore',
            log: m => logs.push(m),
            runner: async exec => {
                if (exec === 'qore') {
                    return okResult('2.3.0');
                }
                return okResult('3.0.0');
            },
        });
        assert.equal(result.status, 'ok');
        assert.equal(result.executable, '/opt/homebrew/bin/qore');
        assert.equal(result.fromStandardPath, true);
        assert.equal(result.overriddenPathVersion, '2.3.0');
        assert.ok(logs.some(line => line.includes('2.3.0') && line.includes('/opt/homebrew/bin/qore')));
    });

    it('reports unsupported-version when only Qore 2.x is installed', async () => {
        const result = await discoverQore3('qore', {shell: false}, {
            platform: 'linux',
            fileExists: () => false,
            runner: async () => okResult('2.3.0'),
        });
        assert.equal(result.status, 'unsupported-version');
        assert.equal(result.executable, 'qore');
        assert.equal(result.version, '2.3.0');
    });

    it('does not fall back to standard locations when the user explicitly configured a path', async () => {
        const probed: string[] = [];
        const result = await discoverQore3('/custom/qore', {shell: false}, {
            platform: 'linux',
            fileExists: () => true,
            runner: async exec => {
                probed.push(exec);
                return enoentResult();
            },
        });
        assert.equal(result.status, 'not-found');
        assert.equal(result.executable, '/custom/qore');
        assert.deepEqual(probed, ['/custom/qore']);
    });

    it('handles probe timeouts and aborts cleanly', async () => {
        const timedOut = await probeQoreExecutable('qore', {shell: false}, 50, undefined, async () => timeoutResult());
        assert.equal(timedOut.status, 'timeout');

        const controller = new AbortController();
        controller.abort();
        const aborted = await discoverQore3('qore', {shell: false}, {
            runner: async (_e, _a, _o, _t, sig) => (sig?.aborted ? abortedResult() : okResult('3.0.0')),
        }, controller.signal);
        assert.equal(aborted.status, 'aborted');
    });

    it('enforces real subprocess timeout and abort in runProbeAsync', async () => {
        const controller = new AbortController();
        controller.abort();
        const preAborted = await runProbeAsync(process.execPath, ['-e', 'process.exit(0)'], {shell: false}, 5000, controller.signal);
        assert.equal(preAborted.aborted, true);

        const timedOut = await runProbeAsync(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {shell: false}, 100);
        assert.equal(timedOut.timedOut, true);
    });

    it('probes QLS and debugger components asynchronously', async () => {
        const qlsOk = await probeQLSAsync('/usr/bin/qore', {shell: false}, 5000, undefined, async () => okResult(''));
        assert.equal(qlsOk.ok, true);

        const qlsMissing = await probeQLSAsync('/usr/bin/qore', {shell: false}, 5000, undefined, async () => ({
            status: 1, signal: null, stdout: '', stderr: 'cannot load QLS', timedOut: false, aborted: false,
        }));
        assert.equal(qlsMissing.ok, false);

        const dbgUsage = await probeDebuggerAsync('/usr/bin/qore', '/usr/bin/qdbg-vsc-adapter', {shell: false}, 5000, undefined, async () => ({
            status: 1, signal: null, stdout: 'usage: qdbg-vsc-adapter [options]', stderr: '', timedOut: false, aborted: false,
        }));
        assert.equal(dbgUsage.ok, true);

        const dbgMissing = await probeDebuggerAsync('/usr/bin/qore', 'qdbg-vsc-adapter', {shell: false}, 5000, undefined, async () => ({
            status: 1, signal: null, stdout: '', stderr: 'cannot open file', timedOut: false, aborted: false,
        }));
        assert.equal(dbgMissing.ok, false);
    });

    it('formats platform-aware messages for every install issue', () => {
        assert.match(
            formatInstallIssueMessage({kind: 'unsupported-version', executable: 'qore', version: '2.3.0', platform: 'linux'}),
            /2\.3\.0.*3\.0 or newer/,
        );
        assert.match(
            formatInstallIssueMessage({kind: 'not-found', executable: 'qore', platform: 'win32'}),
            /WSL/,
        );
        assert.match(
            formatInstallIssueMessage({kind: 'qls-missing', executable: '/usr/bin/qore', version: '3.0.0', platform: 'linux'}),
            /qore-stdlib/,
        );
        assert.match(
            formatInstallIssueMessage({kind: 'adapter-missing', executable: '/usr/bin/qore', debugAdapter: 'qdbg-vsc-adapter', platform: 'linux'}),
            /qore-debug-tools/,
        );
    });
});
