/* qoreInstallWatch.ts Copyright 2026 Qore Technologies, s.r.o. */

import {
    existsSync,
    FSWatcher,
    lstatSync,
    readdirSync,
    readlinkSync,
    realpathSync,
    statSync,
    watch,
} from 'fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'path';

import { QLSManager } from './QLSManager';
import { QoreLaunchConfig, QoreLaunchOptions } from './QoreLaunchConfig';
import {
    ComponentProbeResult,
    DEFAULT_PROBE_TIMEOUT_MS,
    probeQLSAsync,
    probeQoreExecutable,
    ProbeRunner,
    QoreExecutableProbe,
    runProbeAsync,
} from './qoreChecks';

//! Default quiet period after the last watched file change before probing and restarting QLS (10 s)
export const DEFAULT_SETTLE_MS = 10_000;
const LINKER_PROBE_TIMEOUT_MS = 5000;

export interface FileIdentity {
    path: string;
    exists: boolean;
    linkTarget?: string;
    realPath?: string;
    dev?: string;
    ino?: string;
    size?: string;
    mtimeNs?: string;
}

export interface WatchedTargets {
    executable: string;
    resolvedExecutable: string;
    realExecutable?: string;
    libraries: string[];
    trackedPaths: string[];
}

export interface QoreInstallChangeInfo {
    executable: string;
    resolvedExecutable: string;
    version: string;
    previousVersion?: string;
    changedPaths: string[];
}

export interface QoreInstallFailureInfo {
    executable: string;
    resolvedExecutable: string;
    probe: Exclude<QoreExecutableProbe, {status: 'ok' | 'aborted'}>;
    currentVersion?: string;
    changedPaths: string[];
}

//! Formats a user-facing warning when a changed Qore installation cannot start
export function formatRestartFailureMessage(info: QoreInstallFailureInfo): string {
    let reason = 'failed to start';
    switch (info.probe.status) {
        case 'not-found':
            reason = 'executable not found';
            break;
        case 'timeout':
            reason = 'version check timed out';
            break;
        case 'unsupported-version':
            reason = `found Qore ${info.probe.version}, but Qore 3.0+ is required`;
            break;
        case 'error':
            reason = info.probe.stderr || info.probe.error || 'failed to start';
            break;
    }
    return `Qore installation changed, but '${info.resolvedExecutable}' could not start (${reason}). `
        + 'Keeping the existing Qore Language Server running.';
}

export interface QoreInstallFsDeps {
    existsSync: (path: string) => boolean;
    lstatSync: typeof lstatSync;
    statSync: typeof statSync;
    readlinkSync: (path: string) => string;
    realpathSync: (path: string) => string;
    readdirSync: (path: string) => string[];
    watch: typeof watch;
}

export interface QoreInstallDiscoveryDeps {
    platform?: NodeJS.Platform;
    runner?: ProbeRunner;
    fs?: Partial<QoreInstallFsDeps>;
    log?: (message: string) => void;
}

export interface QoreInstallWatcherDeps extends QoreInstallDiscoveryDeps {
    probeExecutable?: (
        qoreExec: string,
        launchOptions: QoreLaunchOptions,
        timeoutMs: number,
        signal?: AbortSignal,
    ) => Promise<QoreExecutableProbe>;
    discoverTargets?: (
        qoreExec: string,
        launchOptions: QoreLaunchOptions,
        signal?: AbortSignal,
    ) => Promise<WatchedTargets | undefined>;
}

export interface QoreInstallWatcherOptions {
    executable: string;
    launchOptions: QoreLaunchOptions;
    currentVersion?: string;
    settleMs?: number;
    probeTimeoutMs?: number;
    onRestartReady: (info: QoreInstallChangeInfo) => Promise<boolean | void>;
    onRestartFailed: (info: QoreInstallFailureInfo) => void;
    log?: (message: string) => void;
    deps?: QoreInstallWatcherDeps;
}

const DEFAULT_FS: QoreInstallFsDeps = {
    existsSync,
    lstatSync,
    statSync,
    readlinkSync: path => readlinkSync(path, 'utf8'),
    realpathSync: path => realpathSync(path),
    readdirSync: path => readdirSync(path),
    watch,
};

function resolveFsDeps(overrides?: Partial<QoreInstallFsDeps>): QoreInstallFsDeps {
    return overrides ? {...DEFAULT_FS, ...overrides} : DEFAULT_FS;
}

//! Returns true if a directory entry name matches a libqore shared library on the given platform
export function isLibqoreFilename(name: string, platform: NodeJS.Platform = process.platform): boolean {
    switch (platform) {
        case 'darwin':
            return /^libqore(?:\.\d+)*\.dylib$/.test(name);
        case 'win32':
            return /^(?:lib)?qore(?:[-.\d]*)\.dll$/i.test(name);
        default:
            return /^libqore\.so(?:\.\d+)*$/.test(name);
    }
}

//! Parses Linux `ldd` output and returns resolved absolute paths to libqore libraries
export function parseLddOutput(stdout: string): string[] {
    const results: string[] = [];
    for (const line of stdout.split(/\r?\n/)) {
        const match = line.match(/^\s*(libqore\S*)\s*=>\s*(.+?)(?:\s+\(0x[0-9a-fA-F]+\))?\s*$/);
        if (!match) {
            continue;
        }
        const target = match[2].trim();
        if (target && target !== 'not found' && target.startsWith('/') && !results.includes(target)) {
            results.push(target);
        }
    }
    return results;
}

//! Parses macOS `otool -L` output and returns libqore install names, preserving spaces in directory paths
export function parseOtoolLOutput(stdout: string): string[] {
    const results: string[] = [];
    for (const line of stdout.split(/\r?\n/)) {
        const match = line.match(/^\s*(.+?libqore[^/]*\.dylib)\s+\(/);
        if (!match) {
            continue;
        }
        const installName = match[1].trim();
        if (installName && !results.includes(installName)) {
            results.push(installName);
        }
    }
    return results;
}

//! Parses macOS `otool -l` output and returns LC_RPATH entries in load order
export function parseOtoolRpaths(stdout: string): string[] {
    const rpaths: string[] = [];
    let inRpath = false;
    for (const line of stdout.split(/\r?\n/)) {
        if (/^\s*cmd\s+LC_RPATH\b/.test(line)) {
            inRpath = true;
            continue;
        }
        if (/^\s*cmd\s+/.test(line)) {
            inRpath = false;
            continue;
        }
        if (inRpath) {
            const match = line.match(/^\s*path\s+(.+?)\s+\(offset\s+\d+\)\s*$/);
            if (match && match[1] && !rpaths.includes(match[1])) {
                rpaths.push(match[1]);
            }
        }
    }
    return rpaths;
}

function expandMacToken(tokenPath: string, execDir: string): string {
    if (tokenPath === '@executable_path' || tokenPath === '@loader_path') {
        return execDir;
    }
    if (tokenPath.startsWith('@executable_path/')) {
        return resolve(execDir, tokenPath.slice('@executable_path/'.length));
    }
    if (tokenPath.startsWith('@loader_path/')) {
        return resolve(execDir, tokenPath.slice('@loader_path/'.length));
    }
    return tokenPath;
}

function splitSearchPath(value: string | undefined, pathDelimiter: string = delimiter): string[] {
    if (!value) {
        return [];
    }
    return value
        .split(pathDelimiter)
        .map(entry => entry.trim())
        .filter(Boolean);
}

//! Resolves a macOS library install name (absolute, @loader_path, @executable_path, or @rpath) to a file path
/** Checks DYLD_LIBRARY_PATH before the install name, matching dyld's search order on macOS. */
export function resolveMacLibraryPath(
    installName: string,
    execPath: string,
    realExecPath: string | undefined,
    rpaths: string[] = [],
    env: NodeJS.ProcessEnv | undefined = process.env,
    fileExists: (path: string) => boolean = existsSync,
): string | undefined {
    const execDirs: string[] = [];
    const addDir = (dir: string) => {
        if (dir && !execDirs.includes(dir)) {
            execDirs.push(dir);
        }
    };
    if (realExecPath) {
        addDir(dirname(realExecPath));
    }
    addDir(dirname(execPath));

    // dyld checks DYLD_LIBRARY_PATH before the recorded install name (absolute, @loader_path, or @rpath)
    const libName = basename(installName);
    for (const dir of splitSearchPath(env?.DYLD_LIBRARY_PATH, ':')) {
        const candidate = join(dir, libName);
        if (fileExists(candidate)) {
            return candidate;
        }
    }

    if (installName.startsWith('/')) {
        return fileExists(installName) ? installName : undefined;
    }

    if (installName.startsWith('@loader_path/') || installName.startsWith('@executable_path/')) {
        for (const dir of execDirs) {
            const candidate = expandMacToken(installName, dir);
            if (fileExists(candidate)) {
                return candidate;
            }
        }
        return undefined;
    }

    if (installName.startsWith('@rpath/')) {
        const rel = installName.slice('@rpath/'.length);
        const searchDirs: string[] = [];
        const addSearchDir = (dir: string) => {
            if (dir && !searchDirs.includes(dir)) {
                searchDirs.push(dir);
            }
        };
        for (const rpath of rpaths) {
            for (const execDir of execDirs) {
                addSearchDir(expandMacToken(rpath, execDir));
            }
        }
        for (const execDir of execDirs) {
            addSearchDir(resolve(execDir, '../lib'));
            addSearchDir(resolve(execDir, '../Frameworks'));
            addSearchDir(execDir);
        }
        for (const dir of splitSearchPath(env?.DYLD_FALLBACK_LIBRARY_PATH, ':')) {
            addSearchDir(dir);
        }
        for (const dir of ['/opt/homebrew/lib', '/opt/homebrew/opt/qore/lib', '/usr/local/lib', '/usr/lib']) {
            addSearchDir(dir);
        }
        for (const dir of searchDirs) {
            const candidate = join(dir, rel);
            if (fileExists(candidate)) {
                return candidate;
            }
        }
        return undefined;
    }

    return undefined;
}

//! Returns ordered candidate directories where libqore may live for a given qore executable
export function getCandidateLibraryDirs(
    execPath: string,
    realExecPath: string | undefined,
    platform: NodeJS.Platform = process.platform,
    env: NodeJS.ProcessEnv | undefined = process.env,
): string[] {
    const dirs: string[] = [];
    const add = (dir: string) => {
        if (dir && !dirs.includes(dir)) {
            dirs.push(dir);
        }
    };

    const pathDelim = platform === 'win32' ? ';' : ':';
    if (platform === 'darwin') {
        for (const dir of splitSearchPath(env?.DYLD_LIBRARY_PATH, pathDelim)) {
            add(dir);
        }
    } else if (platform !== 'win32') {
        for (const dir of splitSearchPath(env?.LD_LIBRARY_PATH, pathDelim)) {
            add(dir);
        }
    }

    const execDirs: string[] = [];
    if (realExecPath) {
        execDirs.push(dirname(realExecPath));
    }
    const directDir = dirname(execPath);
    if (!execDirs.includes(directDir)) {
        execDirs.push(directDir);
    }

    for (const execDir of execDirs) {
        if (platform === 'darwin') {
            add(resolve(execDir, '../lib'));
            add(resolve(execDir, '../Frameworks'));
            add(execDir);
        } else if (platform === 'win32') {
            add(execDir);
            add(resolve(execDir, '../lib'));
        } else {
            add(resolve(execDir, '../lib64'));
            add(resolve(execDir, '../lib'));
            add(resolve(execDir, '../lib/x86_64-linux-gnu'));
            add(resolve(execDir, '../lib/aarch64-linux-gnu'));
            add(resolve(execDir, '../lib/x86_64-linux-musl'));
            add(resolve(execDir, '../lib/aarch64-linux-musl'));
            add(execDir);
        }
    }

    if (platform === 'darwin') {
        for (const dir of splitSearchPath(env?.DYLD_FALLBACK_LIBRARY_PATH, pathDelim)) {
            add(dir);
        }
    }

    // Standard system library directories when the executable itself is in a standard system prefix
    for (const execDir of execDirs) {
        if (platform === 'darwin') {
            if (execDir === '/opt/homebrew/bin') {
                add('/opt/homebrew/lib');
                add('/opt/homebrew/opt/qore/lib');
            } else if (execDir === '/usr/local/bin') {
                add('/usr/local/lib');
            } else if (execDir === '/usr/bin') {
                add('/usr/lib');
            }
        } else if (platform !== 'win32') {
            if (execDir === '/usr/bin') {
                add('/usr/lib64');
                add('/usr/lib');
                add('/usr/lib/x86_64-linux-gnu');
                add('/usr/lib/aarch64-linux-gnu');
            } else if (execDir === '/usr/local/bin') {
                add('/usr/local/lib64');
                add('/usr/local/lib');
            }
        }
    }

    return dirs;
}

//! Resolves a configured executable name or path to an existing file path on disk
export function resolveExecutablePath(
    qoreExec: string,
    searchPath: string | undefined = process.env.PATH,
    fileExists: (path: string) => boolean = existsSync,
    pathDelimiter: string = delimiter,
    platform: NodeJS.Platform = process.platform,
): string | undefined {
    const trimmed = (qoreExec || '').trim();
    if (!trimmed) {
        return undefined;
    }
    if (isAbsolute(trimmed) || trimmed.includes(sep) || trimmed.includes('/')) {
        const full = resolve(trimmed);
        return fileExists(full) ? full : undefined;
    }
    const candidates = platform === 'win32' && !trimmed.toLowerCase().endsWith('.exe')
        ? [trimmed, `${trimmed}.exe`]
        : [trimmed];
    for (const dir of splitSearchPath(searchPath, pathDelimiter)) {
        for (const name of candidates) {
            const full = join(dir, name);
            if (fileExists(full)) {
                return full;
            }
        }
    }
    return undefined;
}

function safeRealpath(filePath: string, fsDeps: QoreInstallFsDeps): string | undefined {
    try {
        return fsDeps.realpathSync(filePath);
    } catch {
        return undefined;
    }
}

function safeDirStamp(dirPath: string, fsDeps: QoreInstallFsDeps): string | undefined {
    try {
        const st = fsDeps.statSync(dirPath, {bigint: true});
        return `${String(st.dev)}:${String(st.ino)}:${String(st.ctimeNs)}`;
    } catch {
        return undefined;
    }
}

//! Captures the on-disk identity of a file (and symlink target, if it is a symbolic link)
export function captureFileIdentity(
    filePath: string,
    fsOverrides?: Partial<QoreInstallFsDeps>,
): FileIdentity {
    const fsDeps = resolveFsDeps(fsOverrides);
    let linkTarget: string | undefined;
    try {
        const lstat = fsDeps.lstatSync(filePath);
        if (lstat.isSymbolicLink()) {
            try {
                linkTarget = fsDeps.readlinkSync(filePath);
            } catch {
                // ignore unreadable link target
            }
        }
    } catch {
        return {path: filePath, exists: false};
    }

    try {
        const realPath = safeRealpath(filePath, fsDeps) ?? filePath;
        const st = fsDeps.statSync(filePath, {bigint: true});
        return {
            path: filePath,
            exists: true,
            ...(linkTarget !== undefined ? {linkTarget} : {}),
            realPath,
            dev: String(st.dev),
            ino: String(st.ino),
            size: String(st.size),
            mtimeNs: String(st.mtimeNs),
        };
    } catch {
        return {
            path: filePath,
            exists: false,
            ...(linkTarget !== undefined ? {linkTarget} : {}),
        };
    }
}

export function captureSnapshot(
    paths: string[],
    fsOverrides?: Partial<QoreInstallFsDeps>,
): Map<string, FileIdentity> {
    const snapshot = new Map<string, FileIdentity>();
    for (const p of paths) {
        snapshot.set(p, captureFileIdentity(p, fsOverrides));
    }
    return snapshot;
}

export function fileIdentityEquals(a: FileIdentity | undefined, b: FileIdentity | undefined): boolean {
    if (!a || !b) {
        return a === b;
    }
    return a.exists === b.exists
        && a.linkTarget === b.linkTarget
        && a.realPath === b.realPath
        && a.dev === b.dev
        && a.ino === b.ino
        && a.size === b.size
        && a.mtimeNs === b.mtimeNs;
}

export function findChangedPaths(
    before: Map<string, FileIdentity>,
    after: Map<string, FileIdentity>,
): string[] {
    const changed: string[] = [];
    const allPaths = new Set([...before.keys(), ...after.keys()]);
    for (const p of allPaths) {
        if (!fileIdentityEquals(before.get(p), after.get(p))) {
            changed.push(p);
        }
    }
    return changed;
}

//! Finds libqore library files in the first matching candidate directory
export function findCandidateLibqorePaths(
    execPath: string,
    realExecPath: string | undefined,
    platform: NodeJS.Platform = process.platform,
    env: NodeJS.ProcessEnv | undefined = process.env,
    fsOverrides?: Partial<QoreInstallFsDeps>,
): string[] {
    const fsDeps = resolveFsDeps(fsOverrides);
    const dirs = getCandidateLibraryDirs(execPath, realExecPath, platform, env);
    for (const dir of dirs) {
        let entries: string[];
        try {
            entries = fsDeps.readdirSync(dir);
        } catch {
            continue;
        }
        const matched = entries
            .filter(entry => isLibqoreFilename(entry, platform))
            .sort()
            .map(entry => join(dir, entry));
        if (matched.length > 0) {
            return matched;
        }
    }
    return [];
}

//! Discovers the resolved qore executable and the libqore shared library path(s) it uses
export async function discoverWatchedTargets(
    qoreExec: string,
    launchOptions: QoreLaunchOptions = {shell: false},
    deps: QoreInstallDiscoveryDeps = {},
    signal?: AbortSignal,
): Promise<WatchedTargets | undefined> {
    const platform = deps.platform ?? process.platform;
    const runner = deps.runner ?? runProbeAsync;
    const fsDeps = resolveFsDeps(deps.fs);
    const effectiveEnv = launchOptions.env ?? process.env;
    const pathDelim = platform === 'win32' ? ';' : ':';

    const resolvedExecutable = resolveExecutablePath(
        qoreExec,
        effectiveEnv.PATH,
        fsDeps.existsSync,
        pathDelim,
        platform,
    );
    if (!resolvedExecutable) {
        return undefined;
    }
    const realExecutable = safeRealpath(resolvedExecutable, fsDeps);
    const libraries: string[] = [];
    const addLib = (libPath: string) => {
        if (libPath && !libraries.includes(libPath)) {
            libraries.push(libPath);
        }
    };

    if (platform === 'linux') {
        const res = await runner('ldd', [resolvedExecutable], launchOptions, LINKER_PROBE_TIMEOUT_MS, signal);
        if (!res.aborted && res.status === 0 && res.stdout) {
            for (const libPath of parseLddOutput(res.stdout)) {
                if (fsDeps.existsSync(libPath)) {
                    addLib(libPath);
                }
            }
        }
    } else if (platform === 'darwin') {
        const res = await runner('otool', ['-L', resolvedExecutable], launchOptions, LINKER_PROBE_TIMEOUT_MS, signal);
        if (!res.aborted && res.status === 0 && res.stdout) {
            const installNames = parseOtoolLOutput(res.stdout);
            let rpaths: string[] = [];
            if (installNames.some(name => name.startsWith('@rpath/'))) {
                const lRes = await runner('otool', ['-l', resolvedExecutable], launchOptions, LINKER_PROBE_TIMEOUT_MS, signal);
                if (!lRes.aborted && lRes.status === 0 && lRes.stdout) {
                    rpaths = parseOtoolRpaths(lRes.stdout);
                }
            }
            for (const installName of installNames) {
                const resolvedLib = resolveMacLibraryPath(
                    installName,
                    resolvedExecutable,
                    realExecutable,
                    rpaths,
                    effectiveEnv,
                    fsDeps.existsSync,
                );
                if (resolvedLib) {
                    addLib(resolvedLib);
                }
            }
        }
    }

    if (libraries.length === 0) {
        for (const candidate of findCandidateLibqorePaths(
            resolvedExecutable,
            realExecutable,
            platform,
            effectiveEnv,
            fsDeps,
        )) {
            addLib(candidate);
        }
    }

    const trackedPaths: string[] = [];
    const addTracked = (p: string | undefined) => {
        if (p && !trackedPaths.includes(p)) {
            trackedPaths.push(p);
        }
    };
    addTracked(resolvedExecutable);
    addTracked(realExecutable);
    for (const lib of libraries) {
        addTracked(lib);
        addTracked(safeRealpath(lib, fsDeps));
    }

    return {
        executable: qoreExec,
        resolvedExecutable,
        realExecutable,
        libraries,
        trackedPaths,
    };
}

interface DirSpec {
    /** Tracked file basenames directly inside this directory */
    names: Set<string>;
    /** Child directory names leading to a tracked leaf directory (for directory replacement/recreation) */
    childDirs: Set<string>;
    /** True when this directory directly holds a watched libqore library */
    isLibDir: boolean;
}

interface DirWatchEntry {
    watcher: FSWatcher;
    spec: DirSpec;
    /** Recorded dev:ino:ctimeNs of the watched directory so replacement/recreation can be detected and re-armed */
    dirStamp: string | undefined;
}

function buildDirSpecs(targets: WatchedTargets, fsDeps: QoreInstallFsDeps): Map<string, DirSpec> {
    const dirSpecs = new Map<string, DirSpec>();
    const getSpec = (dir: string): DirSpec => {
        let spec = dirSpecs.get(dir);
        if (!spec) {
            spec = {names: new Set<string>(), childDirs: new Set<string>(), isLibDir: false};
            dirSpecs.set(dir, spec);
        }
        return spec;
    };

    const addFileAndAncestors = (filePath: string, isLib: boolean) => {
        const leafDir = dirname(filePath);
        const leafSpec = getSpec(leafDir);
        leafSpec.names.add(basename(filePath));
        if (isLib) {
            leafSpec.isLibDir = true;
        }
        // Walk ancestors so renaming/removing/recreating any containing directory (e.g. bin or lib)
        // triggers a re-arm of the inner directory watches on the new inodes.
        let child = leafDir;
        while (true) {
            const parent = dirname(child);
            if (!parent || parent === child) {
                break;
            }
            const childName = basename(child);
            if (childName) {
                getSpec(parent).childDirs.add(childName);
            }
            child = parent;
        }
    };

    addFileAndAncestors(targets.resolvedExecutable, false);
    if (targets.realExecutable && targets.realExecutable !== targets.resolvedExecutable) {
        addFileAndAncestors(targets.realExecutable, false);
    }
    for (const lib of targets.libraries) {
        addFileAndAncestors(lib, true);
        const realLib = safeRealpath(lib, fsDeps);
        if (realLib && realLib !== lib) {
            addFileAndAncestors(realLib, true);
        }
    }

    return dirSpecs;
}

//! Event-driven watcher (no polling) that restarts QLS when the qore executable or libqore is replaced
/** Policy:
    - Watches leaf directories and their ancestor directories so directory renames, removals, recreations,
      and watch errors re-arm inner watches automatically (for both the executable and libqore).
    - Waits `settleMs` (default 10 s) after the last relevant file change before probing and restarting,
      performing at most one restart while changes continue to arrive.
    - If a change arrives during a probe or restart, the baseline is not advanced past it and a follow-up
      check runs once the new changes settle so no update is ever lost.
*/
export class QoreInstallWatcher {
    private readonly executable: string;
    private readonly launchOptions: QoreLaunchOptions;
    private currentVersion: string | undefined;
    private readonly settleMs: number;
    private readonly probeTimeoutMs: number;
    private readonly onRestartReady: (info: QoreInstallChangeInfo) => Promise<boolean | void>;
    private readonly onRestartFailed: (info: QoreInstallFailureInfo) => void;
    private readonly log: (message: string) => void;
    private readonly platform: NodeJS.Platform;
    private readonly fsDeps: QoreInstallFsDeps;
    private readonly probeExecutable: (
        qoreExec: string,
        launchOptions: QoreLaunchOptions,
        timeoutMs: number,
        signal?: AbortSignal,
    ) => Promise<QoreExecutableProbe>;
    private readonly discoverTargets: (
        qoreExec: string,
        launchOptions: QoreLaunchOptions,
        signal?: AbortSignal,
    ) => Promise<WatchedTargets | undefined>;

    private targets: WatchedTargets | undefined;
    private dirSpecs = new Map<string, DirSpec>();
    private baseline = new Map<string, FileIdentity>();
    private readonly dirWatches = new Map<string, DirWatchEntry>();
    private settleTimer: NodeJS.Timeout | undefined;
    private startAbort: AbortController | undefined;
    private probeAbort: AbortController | undefined;
    private eventEpoch = 0;
    private checking = false;
    private pendingRecheck = false;
    private failureNotified = false;
    private disposed = false;

    constructor(options: QoreInstallWatcherOptions) {
        this.executable = options.executable;
        this.launchOptions = options.launchOptions;
        this.currentVersion = options.currentVersion;
        this.settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
        this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
        this.onRestartReady = options.onRestartReady;
        this.onRestartFailed = options.onRestartFailed;
        this.log = options.log ?? (() => undefined);

        const deps = options.deps ?? {};
        this.platform = deps.platform ?? process.platform;
        this.fsDeps = resolveFsDeps(deps.fs);
        const runner = deps.runner ?? runProbeAsync;
        this.probeExecutable = deps.probeExecutable
            ?? ((exec, opts, timeout, sig) => probeQoreExecutable(exec, opts, timeout, sig, runner, this.log));
        this.discoverTargets = deps.discoverTargets
            ?? ((exec, opts, sig) => discoverWatchedTargets(exec, opts, {
                platform: this.platform,
                runner,
                fs: this.fsDeps,
                log: this.log,
            }, sig));
    }

    getWatchedTargets(): WatchedTargets | undefined {
        return this.targets;
    }

    getWatchedDirectories(): string[] {
        return [...this.dirWatches.keys()];
    }

    async start(): Promise<boolean> {
        if (this.disposed) {
            return false;
        }
        this.closeWatches();
        this.startAbort?.abort();
        const controller = new AbortController();
        this.startAbort = controller;

        const targets = await this.discoverTargets(this.executable, this.launchOptions, controller.signal);
        if (this.disposed || controller.signal.aborted || !targets) {
            return false;
        }
        this.targets = targets;
        this.baseline = captureSnapshot(targets.trackedPaths, this.fsDeps);
        this.dirSpecs = buildDirSpecs(targets, this.fsDeps);
        this.syncWatches();
        this.log(
            `Watching Qore installation for changes: executable=${targets.resolvedExecutable}`
            + (targets.libraries.length > 0 ? `, libraries=[${targets.libraries.join(', ')}]` : ''),
        );
        return true;
    }

    //! Re-arms watches for any missing, errored, replaced, or force-reopened directories without altering `baseline`
    private syncWatches(forceReopenPrefix?: string): void {
        if (this.disposed) {
            return;
        }
        // Remove watches for directories that are no longer in dirSpecs
        for (const [dir, entry] of [...this.dirWatches.entries()]) {
            if (!this.dirSpecs.has(dir)) {
                this.closeWatchEntry(dir, entry);
            }
        }

        const shouldForceReopen = (dir: string): boolean => {
            if (!forceReopenPrefix) {
                return false;
            }
            return dir === forceReopenPrefix || dir.startsWith(`${forceReopenPrefix}${sep}`);
        };

        // Open or re-open watches for every directory in dirSpecs whose stamp changed, that was missing,
        // or whose parent reported a rename/remove/recreate (important when rmdir+mkdir recycles an inode).
        for (const [dir, spec] of this.dirSpecs) {
            const currentStamp = safeDirStamp(dir, this.fsDeps);
            const existing = this.dirWatches.get(dir);
            if (!currentStamp) {
                if (existing) {
                    this.closeWatchEntry(dir, existing);
                }
                continue;
            }
            if (existing && existing.dirStamp === currentStamp && !shouldForceReopen(dir)) {
                existing.spec = spec;
                continue;
            }
            if (existing) {
                this.closeWatchEntry(dir, existing);
            }
            this.openDirWatch(dir, spec, currentStamp);
        }
    }

    private openDirWatch(dir: string, spec: DirSpec, dirStamp: string): void {
        try {
            const watcher = this.fsDeps.watch(dir, {persistent: false}, (_eventType, rawFilename) => {
                const filename = rawFilename === null || rawFilename === undefined
                    ? null
                    : Buffer.isBuffer(rawFilename)
                        ? rawFilename.toString('utf8')
                        : String(rawFilename);
                this.handleFsEvent(dir, filename);
            });
            const entry: DirWatchEntry = {watcher, spec, dirStamp};
            watcher.on('error', err => {
                this.log(`File watch error on '${dir}': ${String(err)}`);
                if (this.dirWatches.get(dir) === entry) {
                    this.closeWatchEntry(dir, entry);
                }
                if (!this.disposed) {
                    this.syncWatches();
                    this.markRelevantChange();
                }
            });
            this.dirWatches.set(dir, entry);
        } catch (err) {
            this.log(`Failed to watch directory '${dir}': ${String(err)}`);
        }
    }

    private closeWatchEntry(dir: string, entry: DirWatchEntry): void {
        this.dirWatches.delete(dir);
        try {
            entry.watcher.close();
        } catch {
            // ignore close errors
        }
    }

    private classifyEvent(dir: string, filename: string | null): 'none' | 'file' | 'directory' {
        const entry = this.dirWatches.get(dir);
        if (!entry) {
            return 'none';
        }
        const {spec} = entry;
        if (filename === null) {
            return spec.childDirs.size > 0 ? 'directory' : 'file';
        }
        if (spec.childDirs.has(filename)) {
            return 'directory';
        }
        if (spec.names.has(filename)) {
            return 'file';
        }
        if (spec.isLibDir && isLibqoreFilename(filename, this.platform)) {
            return 'file';
        }
        return 'none';
    }

    private handleFsEvent(dir: string, filename: string | null): void {
        if (this.disposed) {
            return;
        }
        const kind = this.classifyEvent(dir, filename);
        if (kind === 'none') {
            return;
        }
        if (kind === 'directory') {
            // A parent directory event for a watched child directory (rename/remove/recreate):
            // force-reopen inner watches on the affected subtree even if the filesystem recycled the inode.
            this.syncWatches(filename !== null ? join(dir, filename) : dir);
        }
        this.markRelevantChange();
    }

    private markRelevantChange(): void {
        if (this.disposed) {
            return;
        }
        ++this.eventEpoch;
        this.probeAbort?.abort();
        if (this.checking) {
            this.pendingRecheck = true;
        }
        this.scheduleSettle();
    }

    private scheduleSettle(): void {
        if (this.disposed) {
            return;
        }
        if (this.settleTimer) {
            clearTimeout(this.settleTimer);
        }
        const scheduledEpoch = this.eventEpoch;
        this.settleTimer = setTimeout(() => {
            this.settleTimer = undefined;
            void this.verifyAndHandleChange(scheduledEpoch);
        }, this.settleMs);
        // Do not keep a Node event loop alive solely for a settle timer
        if (typeof this.settleTimer.unref === 'function') {
            this.settleTimer.unref();
        }
    }

    private async verifyAndHandleChange(scheduledEpoch: number): Promise<void> {
        if (this.disposed || !this.targets || scheduledEpoch !== this.eventEpoch) {
            return;
        }
        if (this.checking) {
            this.pendingRecheck = true;
            return;
        }

        this.checking = true;
        this.pendingRecheck = false;
        try {
            // Re-arm any directory watches whose directory was replaced before or during the settle window
            this.syncWatches();

            const currentTargets = this.targets;
            const beforeProbe = captureSnapshot(currentTargets.trackedPaths, this.fsDeps);
            const changedPaths = findChangedPaths(this.baseline, beforeProbe);
            if (changedPaths.length === 0) {
                this.failureNotified = false;
                return;
            }

            const probeController = new AbortController();
            this.probeAbort = probeController;
            const probe = await this.probeExecutable(
                this.executable,
                this.launchOptions,
                this.probeTimeoutMs,
                probeController.signal,
            );
            if (this.probeAbort === probeController) {
                this.probeAbort = undefined;
            }
            if (this.disposed || probe.status === 'aborted' || scheduledEpoch !== this.eventEpoch) {
                return;
            }

            // Re-snapshot after the probe: if any watched file changed while probing, wait to settle again
            const afterProbe = captureSnapshot(currentTargets.trackedPaths, this.fsDeps);
            if (findChangedPaths(beforeProbe, afterProbe).length > 0) {
                this.pendingRecheck = true;
                return;
            }

            if (probe.status !== 'ok') {
                if (!this.failureNotified) {
                    this.failureNotified = true;
                    this.onRestartFailed({
                        executable: this.executable,
                        resolvedExecutable: currentTargets.resolvedExecutable,
                        probe,
                        currentVersion: this.currentVersion,
                        changedPaths,
                    });
                }
                return;
            }

            // Record the exact file state that the server is being restarted onto before invoking onRestartReady
            const restartedBaseline = afterProbe;
            const restarted = await this.onRestartReady({
                executable: this.executable,
                resolvedExecutable: currentTargets.resolvedExecutable,
                version: probe.version,
                previousVersion: this.currentVersion,
                changedPaths,
            });
            if (this.disposed) {
                return;
            }
            if (restarted === false) {
                this.failureNotified = true;
                return;
            }

            this.failureNotified = false;
            this.currentVersion = probe.version;

            // Re-discover targets (e.g., new realpath or new libqore SONAME) and re-arm directory watches.
            // Never drop previously known library paths if the library directory is transiently empty/missing
            // while another installation step is in flight.
            const refreshed = await this.discoverTargets(this.executable, this.launchOptions, this.startAbort?.signal);
            if (this.disposed) {
                return;
            }
            let nextTargets: WatchedTargets;
            if (!refreshed) {
                nextTargets = currentTargets;
            } else if (refreshed.libraries.length === 0 && currentTargets.libraries.length > 0) {
                const mergedTracked = [...refreshed.trackedPaths];
                for (const p of currentTargets.trackedPaths) {
                    if (!mergedTracked.includes(p)) {
                        mergedTracked.push(p);
                    }
                }
                nextTargets = {
                    ...refreshed,
                    libraries: [...currentTargets.libraries],
                    trackedPaths: mergedTracked,
                };
            } else {
                nextTargets = refreshed;
            }

            // CRITICAL: if any watch event arrived during onRestartReady/discoverTargets OR any tracked file
            // changed since afterProbe (or discoverTargets saw a transiently missing executable), do NOT advance
            // baseline to the newer post-restart files; keep restartedBaseline and schedule a follow-up check
            // so no change during restart is ever lost.
            const changedDuringRestart = !refreshed
                || this.eventEpoch !== scheduledEpoch
                || findChangedPaths(restartedBaseline, captureSnapshot(currentTargets.trackedPaths, this.fsDeps)).length > 0;

            this.targets = nextTargets;
            this.dirSpecs = buildDirSpecs(nextTargets, this.fsDeps);
            this.syncWatches();

            if (changedDuringRestart) {
                const preservedBaseline = new Map<string, FileIdentity>();
                for (const p of nextTargets.trackedPaths) {
                    preservedBaseline.set(p, restartedBaseline.get(p) ?? {path: p, exists: false});
                }
                this.baseline = preservedBaseline;
                this.pendingRecheck = true;
            } else {
                this.baseline = captureSnapshot(nextTargets.trackedPaths, this.fsDeps);
            }
        } catch (err) {
            this.log(`Error handling Qore installation change: ${String(err)}`);
        } finally {
            this.checking = false;
            if (!this.disposed && this.pendingRecheck) {
                this.pendingRecheck = false;
                this.scheduleSettle();
            }
        }
    }

    private closeWatches(): void {
        for (const [dir, entry] of [...this.dirWatches.entries()]) {
            this.closeWatchEntry(dir, entry);
        }
        this.dirWatches.clear();
    }

    dispose(): void {
        this.disposed = true;
        ++this.eventEpoch;
        if (this.settleTimer) {
            clearTimeout(this.settleTimer);
            this.settleTimer = undefined;
        }
        this.startAbort?.abort();
        this.startAbort = undefined;
        this.probeAbort?.abort();
        this.probeAbort = undefined;
        this.closeWatches();
    }
}

export interface QlsRestartCoordinatorOptions {
    qlsManager: Pick<QLSManager, 'started' | 'stop' | 'startWithLaunchConfig'>;
    launchCfg: QoreLaunchConfig;
    isTrusted: () => boolean;
    isStillCurrent: () => boolean;
    onVersionUpdated: (version: string) => void;
    onAfterRestart?: () => void;
    onWarning: (message: string) => void;
    onError: (message: string) => void;
    onLog: (message: string) => void;
    probeQLS?: (
        qoreExec: string,
        launchOptions: QoreLaunchOptions,
        timeoutMs: number,
        signal?: AbortSignal,
    ) => Promise<ComponentProbeResult>;
    probeTimeoutMs?: number;
}

//! Coordinates safe QLS restarts at the extension boundary (fail-closed QLS probe, recovery after failed start, abort on deactivate)
export class QlsInstallRestartCoordinator {
    private readonly options: QlsRestartCoordinatorOptions;
    private readonly probeQLS: (
        qoreExec: string,
        launchOptions: QoreLaunchOptions,
        timeoutMs: number,
        signal?: AbortSignal,
    ) => Promise<ComponentProbeResult>;
    private readonly probeTimeoutMs: number;
    private active = true;
    private warningShown = false;
    private startFailedPendingRecovery = false;
    private restartAbort: AbortController | undefined;

    constructor(options: QlsRestartCoordinatorOptions) {
        this.options = options;
        this.probeQLS = options.probeQLS
            ?? ((exec, launchOpts, timeout, sig) => probeQLSAsync(exec, launchOpts, timeout, sig));
        this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    }

    private canProceed(): boolean {
        return this.active && this.options.isTrusted() && this.options.isStillCurrent();
    }

    async handleRestartReady(info: QoreInstallChangeInfo): Promise<boolean> {
        if (!this.canProceed()) {
            return false;
        }
        if (!this.options.qlsManager.started() && !this.startFailedPendingRecovery) {
            return false;
        }

        this.restartAbort?.abort();
        const controller = new AbortController();
        this.restartAbort = controller;

        let qlsProbe: ComponentProbeResult;
        try {
            qlsProbe = await this.probeQLS(
                this.options.launchCfg.getQoreExec(),
                this.options.launchCfg.getLaunchOptions(),
                this.probeTimeoutMs,
                controller.signal,
            );
        } finally {
            if (this.restartAbort === controller) {
                this.restartAbort = undefined;
            }
        }

        if (controller.signal.aborted || qlsProbe.aborted || !this.canProceed()) {
            return false;
        }
        if (!this.options.qlsManager.started() && !this.startFailedPendingRecovery) {
            return false;
        }

        // Fail closed on ANY QLS probe failure, including timeout: keep the existing server running
        if (!qlsProbe.ok) {
            if (!this.warningShown) {
                this.warningShown = true;
                const reason = qlsProbe.timedOut
                    ? 'the QLS module check timed out'
                    : 'the QLS module could not load';
                this.options.onWarning(
                    `Qore installation changed to ${info.version} at '${info.resolvedExecutable}', `
                    + `but ${reason}. Keeping the existing Qore Language Server running.`,
                );
            }
            return false;
        }

        this.options.onLog(
            `Qore installation changed (${info.previousVersion ?? 'unknown'} -> ${info.version}); `
            + 'restarting Qore Language Server.',
        );

        try {
            await this.options.qlsManager.stop();
        } catch (error) {
            this.options.onLog(`Error stopping previous QLS during restart: ${String(error)}`);
        }

        // Re-check after async stop(): if deactivated or superseded during stop(), nothing starts
        if (!this.canProceed()) {
            return false;
        }

        try {
            this.options.onVersionUpdated(info.version);
            await this.options.qlsManager.startWithLaunchConfig(this.options.launchCfg);
            this.startFailedPendingRecovery = false;
            this.warningShown = false;
            this.options.onAfterRestart?.();
            return true;
        } catch (error) {
            // Allow the next installation event (or manual Restart Language Server) to recover
            this.startFailedPendingRecovery = true;
            if (!this.warningShown) {
                this.warningShown = true;
                this.options.onError(`Failed to restart QLS after Qore installation change: ${String(error)}`);
            }
            this.options.onAfterRestart?.();
            return false;
        }
    }

    handleRestartFailed(info: QoreInstallFailureInfo): void {
        if (!this.canProceed()) {
            return;
        }
        if (!this.warningShown) {
            this.warningShown = true;
            this.options.onWarning(formatRestartFailureMessage(info));
        }
    }

    dispose(): void {
        this.active = false;
        this.restartAbort?.abort();
        this.restartAbort = undefined;
    }
}

export interface StopBeforeInitDeps {
    isDeactivated: () => boolean;
    stopCurrent: () => Promise<void>;
    clearState: () => void;
}

//! Runs the stopFirst pre-initialization phase and returns false if the extension deactivated while awaiting stop()
export async function stopBeforeEnvironmentInit(deps: StopBeforeInitDeps): Promise<boolean> {
    if (deps.isDeactivated()) {
        return false;
    }
    await deps.stopCurrent();
    deps.clearState();
    return !deps.isDeactivated();
}
