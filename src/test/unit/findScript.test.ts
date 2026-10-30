/* findScript.test.ts Copyright 2026 Qore Technologies, s.r.o. */

import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join} from 'node:path';
import {after, before, describe, it} from 'node:test';

import {findScript, getQoreExecDirs} from '../../utils';

describe('finding the debug adapter', () => {
    let root: string;
    let ext: string;
    let qoreBin: string;
    let otherBin: string;
    let linkBin: string;

    function makeFile(dir: string, name: string): string {
        const path = join(dir, name);
        writeFileSync(path, '#!/bin/sh\n');
        chmodSync(path, 0o755);
        return path;
    }

    before(() => {
        root = mkdtempSync(join(tmpdir(), 'qore-vscode-findscript-'));
        ext = join(root, 'ext');
        qoreBin = join(root, 'qore', 'bin');
        otherBin = join(root, 'other', 'bin');
        linkBin = join(root, 'link');
        for (const dir of [ext, qoreBin, otherBin, linkBin]) {
            mkdirSync(dir, {recursive: true});
        }
        makeFile(qoreBin, 'qore');
        makeFile(qoreBin, 'qdbg-vsc-adapter');
        // another installation's adapter, which comes first in the search path
        makeFile(otherBin, 'qdbg-vsc-adapter');
        makeFile(otherBin, 'only-in-path');
        // a link to the Qore executable in a directory without the adapter
        symlinkSync(join(qoreBin, 'qore'), join(linkBin, 'qore'));
    });

    after(() => {
        rmSync(root, {recursive: true, force: true});
    });

    it('uses the adapter of the installation of the configured Qore executable', () => {
        const path = [otherBin, qoreBin].join(delimiter);
        assert.equal(findScript(ext, 'qdbg-vsc-adapter', join(qoreBin, 'qore'), path),
            join(qoreBin, 'qdbg-vsc-adapter'));
        // the executable given by name is found in the search path
        assert.equal(findScript(ext, 'qdbg-vsc-adapter', 'qore', [qoreBin, otherBin].join(delimiter)),
            join(qoreBin, 'qdbg-vsc-adapter'));
    });

    it('follows a link to the Qore executable to its installation', () => {
        assert.deepEqual(getQoreExecDirs(join(linkBin, 'qore'), ''), [linkBin, qoreBin]);
        assert.equal(findScript(ext, 'qdbg-vsc-adapter', join(linkBin, 'qore'), otherBin),
            join(qoreBin, 'qdbg-vsc-adapter'));
    });

    it('prefers the extension directory and absolute paths', () => {
        makeFile(ext, 'bundled-adapter');
        assert.equal(findScript(ext, 'bundled-adapter', join(qoreBin, 'qore'), otherBin),
            join(ext, 'bundled-adapter'));
        assert.equal(findScript(ext, '/opt/x/qdbg-vsc-adapter', join(qoreBin, 'qore'), otherBin),
            '/opt/x/qdbg-vsc-adapter');
    });

    it('falls back to the search path', () => {
        assert.equal(findScript(ext, 'only-in-path', join(qoreBin, 'qore'), otherBin),
            join(otherBin, 'only-in-path'));
        // without a configured executable
        assert.equal(findScript(ext, 'qdbg-vsc-adapter', undefined, otherBin), join(otherBin, 'qdbg-vsc-adapter'));
    });

    it('returns the name of a script that is not found', () => {
        assert.equal(findScript(ext, 'no-such-script', join(qoreBin, 'qore'), otherBin), 'no-such-script');
        // an executable that does not exist adds no directory
        assert.deepEqual(getQoreExecDirs(join(root, 'nope', 'qore'), otherBin), []);
        assert.deepEqual(getQoreExecDirs('qore', ''), []);
        assert.deepEqual(getQoreExecDirs(undefined, otherBin), []);
    });
});
