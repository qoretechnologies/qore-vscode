/* utils.ts Copyright 2026 Qore Technologies, s.r.o. */

import { existsSync, realpathSync } from 'fs';
import { delimiter, dirname, isAbsolute, join, sep } from 'path';

//! Returns the path of a file found in the directories of the given search path, or undefined
function findInPath(name: string, searchPath: string | undefined): string | undefined {
    for (const dir of (searchPath || "").split(delimiter)) {
        if (!dir) {
            continue;
        }
        const path = join(dir, name);
        if (existsSync(path)) {
            return path;
        }
    }
    return undefined;
}

//! Returns the directories of the Qore installation of the given Qore executable
/** The directory of the executable, as configured or found in the search path, and the directory that it resolves
    to when it is a symbolic link; scripts installed with the executable belong to the same installation
*/
export function getQoreExecDirs(qoreExec: string | undefined, searchPath: string | undefined): string[] {
    if (!qoreExec) {
        return [];
    }
    const exec = isAbsolute(qoreExec) || qoreExec.includes(sep) ? qoreExec : findInPath(qoreExec, searchPath);
    if (!exec || !existsSync(exec)) {
        return [];
    }
    const dirs = [dirname(exec)];
    try {
        const resolved = dirname(realpathSync(exec));
        if (!dirs.includes(resolved)) {
            dirs.push(resolved);
        }
    } catch {
        // the executable cannot be resolved; its directory as given is used
    }
    return dirs;
}

//! Returns the path of a script of the extension or of the Qore installation
/** The script is searched for:
    - in the directory of the extension
    - in the directories of the configured Qore executable, so that a script of the same installation as the
      executable is used, also when another installation's directory comes first in the search path
    - in the search path

    @param extensionPath the directory of the extension
    @param scriptName the name or the absolute path of the script
    @param qoreExec the configured Qore executable
    @param searchPath the search path, PATH by default

    @return the path of the script, or its name if it is not found
*/
export function findScript(extensionPath: string, scriptName: string, qoreExec?: string,
        searchPath: string | undefined = process.env.PATH): string {
    if (isAbsolute(scriptName)) {
        return scriptName;
    }
    const s = join(extensionPath, scriptName);
    if (existsSync(s)) {
        return s;
    }
    for (const dir of getQoreExecDirs(qoreExec, searchPath)) {
        const path = join(dir, scriptName);
        if (existsSync(path)) {
            return path;
        }
    }
    return findInPath(scriptName, searchPath) ?? scriptName;
}
