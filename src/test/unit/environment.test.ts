/* environment.test.ts Copyright 2026 Qore Technologies, s.r.o. */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
    buildConfiguredEnvironment,
    buildRunFileArgs,
    buildRunFileCommand,
    computeQlsState,
    formatDiagnosticEnvValue,
    formatDiagnosticsReport,
    mergeStringEnv,
    quoteShellArg,
    resolveRunFileCwd,
} from '../../environment';

describe('environment, diagnostics report, and run-file helpers', () => {
    it('prepends qore.moduleDir to existing QORE_MODULE_DIR and merges qore.env', () => {
        const env = buildConfiguredEnvironment(
            ['/extra/mod1', '/extra/mod2'],
            {LD_LIBRARY_PATH: '/qore/build', QORE_CUSTOM: '1'},
            {QORE_MODULE_DIR: '/sys/mods', PATH: '/usr/bin'},
            ':',
        );
        assert.deepEqual(env, {
            LD_LIBRARY_PATH: '/qore/build',
            QORE_CUSTOM: '1',
            QORE_MODULE_DIR: '/extra/mod1:/extra/mod2:/sys/mods',
        });

        assert.equal(buildConfiguredEnvironment([], {}, {PATH: '/usr/bin'}, ':'), undefined);
    });

    it('merges launch-specific env on top of configured env', () => {
        assert.deepEqual(
            mergeStringEnv({A: '1', B: '2'}, {B: 'override', C: '3'}),
            {A: '1', B: 'override', C: '3'},
        );
        assert.equal(mergeStringEnv(undefined, undefined), undefined);
    });

    it('redacts sensitive environment variable values in diagnostics output', () => {
        assert.equal(formatDiagnosticEnvValue('QORE_MODULE_DIR', '/usr/share/qore'), '/usr/share/qore');
        assert.equal(formatDiagnosticEnvValue('QDBG_CLIENT_TOKEN', 'secret-token'), '<redacted>');
        assert.equal(formatDiagnosticEnvValue('API_SECRET', 'xyz'), '<redacted>');
        assert.equal(formatDiagnosticEnvValue('MY_PASSWORD', 'pw'), '<redacted>');
        assert.equal(formatDiagnosticEnvValue('UNSET_VAR', undefined), '<unset>');
    });

    it('quotes shell arguments and adds --enable-debug for .qtest files', () => {
        assert.equal(quoteShellArg('/usr/bin/qore', 'linux'), '/usr/bin/qore');
        assert.equal(quoteShellArg('/path with spaces/a\'b.qr', 'linux'), "'/path with spaces/a'\\''b.qr'");
        assert.equal(quoteShellArg('C:\\Program Files\\qore.exe', 'win32'), '"C:\\Program Files\\qore.exe"');

        assert.deepEqual(buildRunFileArgs('/ws/app.qr'), ['/ws/app.qr']);
        assert.deepEqual(buildRunFileArgs('/ws/my test.qtest'), ['--enable-debug', '/ws/my test.qtest']);
        assert.equal(
            buildRunFileCommand('/usr/bin/qore', '/ws/app.qr', 'linux'),
            '/usr/bin/qore /ws/app.qr',
        );
        assert.equal(
            buildRunFileCommand('/usr/bin/qore', '/ws/my test.qtest', 'linux'),
            "/usr/bin/qore --enable-debug '/ws/my test.qtest'",
        );
        assert.equal(resolveRunFileCwd('/ws/proj', '/home/user'), '/ws/proj');
        assert.equal(resolveRunFileCwd(undefined, '/home/user'), '/home/user');
    });

    it('reports starting rather than unavailable while initial discovery is in progress', () => {
        assert.equal(computeQlsState({
            trusted: true,
            qlsReady: false,
            qlsStarted: false,
            initInProgress: true,
            hasQoreLaunchConfig: false,
            useQLS: true,
        }), 'starting');
        assert.equal(computeQlsState({
            trusted: true,
            qlsReady: false,
            qlsStarted: false,
            initInProgress: false,
            hasQoreLaunchConfig: false,
            useQLS: true,
        }), 'unavailable');
        assert.equal(computeQlsState({
            trusted: false,
            qlsReady: false,
            qlsStarted: false,
            initInProgress: true,
            hasQoreLaunchConfig: false,
            useQLS: true,
        }), 'disabled');
        assert.equal(computeQlsState({
            trusted: true,
            qlsReady: true,
            qlsStarted: true,
            initInProgress: false,
            hasQoreLaunchConfig: true,
            useQLS: true,
        }), 'ready');
        assert.equal(computeQlsState({
            trusted: true,
            qlsReady: false,
            qlsStarted: false,
            initInProgress: false,
            hasQoreLaunchConfig: true,
            useQLS: true,
        }), 'stopped');
    });

    it('formats a complete diagnostics report without exposing custom env values', () => {
        const report = formatDiagnosticsReport({
            trusted: true,
            configuredExecutable: 'qore',
            resolvedExecutable: '/opt/homebrew/bin/qore',
            qoreVersion: '3.0.0',
            qlsState: 'ready',
            debugAdapter: '/opt/homebrew/bin/qdbg-vsc-adapter',
            debuggerAvailable: true,
            diagnosticsMode: 'syntax',
            moduleDirs: ['/ws/qlib'],
            customEnvKeys: ['LD_LIBRARY_PATH', 'MY_TOKEN'],
            effectiveModuleDir: '/ws/qlib:/opt/homebrew/share/qore-modules',
            pathEnv: '/opt/homebrew/bin:/usr/bin',
        });
        assert.match(report, /Workspace trusted: yes/);
        assert.match(report, /Resolved Qore executable: \/opt\/homebrew\/bin\/qore/);
        assert.match(report, /QLS diagnostics mode: syntax/);
        assert.match(report, /Debug adapter: \/opt\/homebrew\/bin\/qdbg-vsc-adapter \(available\)/);
        assert.match(report, /Custom qore\.env keys: LD_LIBRARY_PATH, MY_TOKEN/);
    });
});
