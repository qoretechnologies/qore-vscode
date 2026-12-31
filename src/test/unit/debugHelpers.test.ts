/* debugHelpers.test.ts Copyright 2026 Qore Technologies, s.r.o. */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
    buildProgramQuickPickItems,
    getExecutableArguments,
    pickDebugFilename,
    pickDebugProgramId,
    promptDebugConnection,
    redactDebugArgs,
    redactUrlCredentials,
    resolveAttachConnection,
} from '../../debugHelpers';

describe('debug configuration helpers and prompts', () => {
    it('resolves attach connection when config still holds the literal command variable', () => {
        assert.equal(
            resolveAttachConnection('${command:AskForConnection}', 'ws://localhost:8001/debug'),
            'ws://localhost:8001/debug',
        );
        assert.equal(
            resolveAttachConnection('${command:AskForConnection}', undefined),
            undefined,
        );
        assert.equal(
            resolveAttachConnection('ws://explicit:8001/debug', 'ws://cached:8001/debug'),
            'ws://explicit:8001/debug',
        );
        assert.equal(
            resolveAttachConnection(undefined, 'ws://cached:8001/debug'),
            'ws://cached:8001/debug',
        );
    });

    it('builds launch arguments and implies -v when logFilename is set with verbosity 0', () => {
        const args = getExecutableArguments({
            request: 'launch',
            program: 'app.qr',
            define: ['DEBUG=1'],
            parseOptions: ['no-database'],
            timeZone: 'UTC',
            fullException: true,
            logFilename: '/tmp/qdbg.log',
            appendToLog: true,
            verbosity: 0,
        }, '/usr/bin/qdbg-vsc-adapter');

        assert.deepEqual(args, [
            '/usr/bin/qdbg-vsc-adapter',
            '--define', 'DEBUG=1',
            '--set-parse-option', 'no-database',
            '--time-zone', 'UTC',
            '--full-exception',
            '--logger-filename', '/tmp/qdbg.log',
            '--append-to-log',
            '-v',
        ]);
    });

    it('respects explicit verbosity without adding extra -v flags', () => {
        const args = getExecutableArguments({
            request: 'launch',
            program: 'app.qr',
            logFilename: '/tmp/qdbg.log',
            verbosity: 2,
        }, '/usr/bin/qdbg-vsc-adapter');

        assert.equal(args.filter(a => a === '-v').length, 2);
    });

    it('does not include header values in invalid-header error messages', () => {
        assert.throws(
            () => getExecutableArguments({
                request: 'attach',
                connection: 'ws://localhost:8001/debug',
                program: '1',
                headers: [{name: 123 as unknown as string, value: 'Bearer SUPER_SECRET'}],
            }, '/usr/bin/qdbg-vsc-adapter'),
            (err: Error) => {
                assert.ok(!err.message.includes('SUPER_SECRET'));
                return true;
            },
        );
    });

    it('redacts HTTP header values and URL userinfo credentials in debug arguments', () => {
        const args = getExecutableArguments({
            request: 'attach',
            connection: 'ws://alice:pw123@localhost:8001/debug',
            proxy: 'http://bob:proxypw@proxy.local:3128',
            program: '42',
            headers: [
                {name: 'Authorization', value: 'Bearer SECRET123'},
                {name: 'X-Api-Key', value: 'top-secret'},
            ],
        }, '/usr/bin/qdbg-vsc-adapter');

        const redacted = redactDebugArgs(args);
        assert.ok(!redacted.some(a => a.includes('SECRET123')));
        assert.ok(!redacted.some(a => a.includes('top-secret')));
        assert.ok(!redacted.some(a => a.includes('pw123')));
        assert.ok(!redacted.some(a => a.includes('proxypw')));
        assert.ok(redacted.includes('Authorization=<redacted>'));
        assert.ok(redacted.includes('X-Api-Key=<redacted>'));
        assert.ok(redacted.includes('ws://<redacted>@localhost:8001/debug'));
        assert.ok(redacted.includes('http://<redacted>@proxy.local:3128'));
        assert.equal(
            redactUrlCredentials('wss://user:pass@example.org:8001/debug'),
            'wss://<redacted>@example.org:8001/debug',
        );
        assert.equal(
            redactUrlCredentials('ws://u:p/x@host:8001/debug'),
            'ws://<redacted>@host:8001/debug',
        );
        assert.equal(
            redactUrlCredentials('ws://u:p@x@host:8001/debug'),
            'ws://<redacted>@host:8001/debug',
        );
        assert.equal(
            redactUrlCredentials('u:p@host:8001/debug'),
            '<redacted>@host:8001/debug',
        );
        assert.equal(
            redactUrlCredentials('ws://host:8001/debug?token=abc&x=1&api_key=xyz'),
            'ws://host:8001/debug?token=<redacted>&x=1&api_key=<redacted>',
        );
        // also handles short and = forms
        assert.deepEqual(
            redactDebugArgs([
                '-H', 'Authorization=Bearer xyz',
                '--header=Cookie=session=abc',
                '-a', 'ws://u:p@host/debug',
                '--proxy=http://u:p@proxy:8080',
            ]),
            [
                '-H', 'Authorization=<redacted>',
                '--header=Cookie=<redacted>',
                '-a', 'ws://<redacted>@host/debug',
                '--proxy=http://<redacted>@proxy:8080',
            ],
        );
    });

    it('returns the selected program ID even when multiple remote programs share a script name', async () => {
        const pgms = {
            '10': {scriptName: 'worker.qr', debugging: true},
            '20': {scriptName: 'worker.qr', debugging: true},
            '30': {scriptName: 'locked.qr', debugging: false},
        };
        const items = buildProgramQuickPickItems(pgms);
        assert.equal(items.length, 2);
        assert.deepEqual(items.map(i => i.programId), ['10', '20']);

        const selected = await pickDebugProgramId(pgms, async list => list[1]);
        assert.equal(selected, '20');

        const cancelled = await pickDebugProgramId(pgms, async () => undefined);
        assert.equal(cancelled, undefined);
    });

    it('returns the selected file path (supporting multi-root workspaces) or custom input, and cancels quietly', async () => {
        const files = [
            {label: 'projB/b.qr', filePath: '/ws/projB/b.qr'},
            {label: 'projA/a.qr', filePath: '/ws/projA/a.qr'},
        ];
        const picked = await pickDebugFilename(
            files,
            async items => {
                assert.equal(items[0].label, 'projA/a.qr');
                assert.equal(items[1].label, 'projB/b.qr');
                return items[0];
            },
            async () => 'fallback.qr',
        );
        assert.equal(picked, '/ws/projA/a.qr');

        const custom = await pickDebugFilename(
            files,
            async items => items[items.length - 1],
            async () => '  /abs/custom/app.qr  ',
        );
        assert.equal(custom, '/abs/custom/app.qr');

        const cancelled = await pickDebugFilename(
            files,
            async () => undefined,
            async () => 'unused.qr',
        );
        assert.equal(cancelled, undefined);

        const noFiles = await pickDebugFilename(
            [],
            async () => undefined,
            async def => def,
        );
        assert.equal(noFiles, 'script.q');
    });

    it('returns trimmed connection input and cancels quietly without throwing', async () => {
        assert.equal(
            await promptDebugConnection(async () => '  ws://localhost:8001/debug  '),
            'ws://localhost:8001/debug',
        );
        assert.equal(
            await promptDebugConnection(async () => undefined),
            undefined,
        );
        assert.equal(
            await promptDebugConnection(async () => '   '),
            undefined,
        );
    });
});
