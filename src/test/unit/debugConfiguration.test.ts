/* debugConfiguration.test.ts Copyright 2026 Qore Technologies, s.r.o. */

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, it} from 'node:test';

const root = resolve(__dirname, '../../..');
const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const debuggers: Array<{[key: string]: unknown}> = packageJson.contributes.debuggers;

/** Returns the names of the commands that the values of a debugger configuration use, as in
    "${command:AskForProgram}" */
function getCommandVariables(value: unknown): string[] {
    const text = JSON.stringify(value);
    return [...text.matchAll(/\$\{command:([^}]+)\}/g)].map((m) => m[1]);
}

describe('the debug configurations of the extension', () => {
    it('use only the commands that the debugger declares as variables', () => {
        assert.ok(debuggers.length > 0);
        for (const debuggerContribution of debuggers) {
            const variables = (debuggerContribution.variables ?? {}) as {[name: string]: string};
            const used = getCommandVariables([
                debuggerContribution.configurationAttributes,
                debuggerContribution.initialConfigurations,
                debuggerContribution.configurationSnippets,
            ]);
            assert.ok(used.length > 0, 'the configurations use command variables');
            for (const name of used) {
                assert.ok(name in variables, `the command variable "${name}" is not declared`);
            }
        }
    });

    it('describe every attribute', () => {
        for (const debuggerContribution of debuggers) {
            const attributes = debuggerContribution.configurationAttributes as {
                [request: string]: {properties: {[name: string]: {description?: string}}};
            };
            for (const [request, attrs] of Object.entries(attributes)) {
                for (const [name, attr] of Object.entries(attrs.properties)) {
                    assert.ok(attr.description && /^[A-Z]/.test(attr.description),
                        `${request}.${name} has a description that starts with a capital letter`);
                }
            }
        }
    });

    it('does not declare dead debug views or unused static debugger args', () => {
        assert.equal(packageJson.contributes.views, undefined);
        for (const debuggerContribution of debuggers) {
            assert.equal(debuggerContribution.args, undefined);
        }
        const launchProps = (debuggers[0].configurationAttributes as {launch: {properties: {program: {default: string}}}}).launch.properties;
        assert.equal(launchProps.program.default, '${command:AskForFilename}');
    });
});
