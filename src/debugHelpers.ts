/* debugHelpers.ts Copyright 2026 Qore Technologies, s.r.o. */

export interface DebugHeader {
    name?: unknown;
    value?: unknown;
}

export interface QoreDebugConfiguration {
    request?: string;
    program?: string;
    connection?: string;
    proxy?: string;
    maxRedir?: number | string;
    timeout?: number | string;
    connTimeout?: number | string;
    respTimeout?: number | string;
    headers?: DebugHeader[];
    define?: string[];
    parseOptions?: string[];
    timeZone?: string;
    fullException?: boolean;
    logFilename?: string;
    appendToLog?: boolean;
    verbosity?: number;
    [key: string]: unknown;
}

export interface DebugProgramInfo {
    scriptName?: string;
    debugging?: boolean;
}

export interface DebugProgramQuickPickItem {
    label: string;
    description: string;
    programId: string;
}

export interface DebugFileQuickPickItem {
    label: string;
    filePath: string;
}

export interface DebugErrorMessages {
    connectionNotSpecified: string;
    programNotSpecified: string;
    programFileNotSpecified: string;
    wrongHeader: (headerLabel: string) => string;
}

const DEFAULT_ERROR_MESSAGES: DebugErrorMessages = {
    connectionNotSpecified: 'Connection string not specified',
    programNotSpecified: 'Program name or id is not specified',
    programFileNotSpecified: 'Cannot find a program to debug',
    wrongHeader: (headerLabel: string) => `Wrong name or value for a header in: ${headerLabel}`,
};

//! Resolves the effective attach connection, preferring cachedConnection when configConnection has an unresolved variable
export function resolveAttachConnection(
    configConnection: unknown,
    cachedConnection: string | undefined,
): string | undefined {
    if (typeof configConnection === 'string') {
        const trimmed = configConnection.trim();
        if (trimmed && !trimmed.includes('${')) {
            return trimmed;
        }
    }
    const cached = cachedConnection?.trim();
    return cached ? cached : undefined;
}

//! Builds the command-line arguments passed to `qore` to launch `qdbg-vsc-adapter`
export function getExecutableArguments(
    configuration: QoreDebugConfiguration,
    debugAdapter: string,
    messages: DebugErrorMessages = DEFAULT_ERROR_MESSAGES,
): string[] {
    const args: string[] = [debugAdapter];
    if (configuration.request === 'attach') {
        if (!configuration.connection) {
            throw new Error(messages.connectionNotSpecified);
        }
        args.push('--attach');
        args.push(configuration.connection);
        if (!configuration.program) {
            throw new Error(messages.programNotSpecified);
        }
        if (configuration.proxy) {
            args.push('--proxy');
            args.push(configuration.proxy);
        }
        if (typeof configuration.maxRedir !== 'undefined') {
            args.push('--max-redir');
            args.push(String(configuration.maxRedir));
        }
        if (typeof configuration.timeout !== 'undefined') {
            args.push('--timeout');
            args.push(String(configuration.timeout));
        }
        if (typeof configuration.connTimeout !== 'undefined') {
            args.push('--conn-timeout');
            args.push(String(configuration.connTimeout));
        }
        if (typeof configuration.respTimeout !== 'undefined') {
            args.push('--resp-timeout');
            args.push(String(configuration.respTimeout));
        }
        if (typeof configuration.headers !== 'undefined') {
            for (const hdr of configuration.headers) {
                if (!hdr || typeof hdr.name !== 'string' || typeof hdr.value !== 'string') {
                    // Never include hdr.value in error text
                    const label = hdr && typeof hdr.name === 'string' && hdr.name
                        ? hdr.name
                        : '<invalid header>';
                    throw new Error(messages.wrongHeader(label));
                }
                args.push('--header');
                args.push(`${hdr.name}=${hdr.value}`);
            }
        }
    } else {
        if (!configuration.program) {
            throw new Error(messages.programFileNotSpecified);
        }
        if (configuration.define) {
            for (const def of configuration.define) {
                args.push('--define');
                args.push(def);
            }
        }
        if (configuration.parseOptions) {
            for (const opt of configuration.parseOptions) {
                args.push('--set-parse-option');
                args.push(opt);
            }
        }
        if (configuration.timeZone) {
            args.push('--time-zone');
            args.push(configuration.timeZone);
        }
    }
    if (configuration.fullException) {
        args.push('--full-exception');
    }
    if (configuration.logFilename) {
        args.push('--logger-filename');
        args.push(configuration.logFilename);
    }
    if (configuration.appendToLog) {
        args.push('--append-to-log');
    }
    // qdbg-vsc-adapter ignores --logger-filename when verbosity is 0; imply -v when a log file is requested
    const verbosity = typeof configuration.verbosity === 'number' && configuration.verbosity > 0
        ? configuration.verbosity
        : (configuration.logFilename ? 1 : 0);
    for (let i = 0; i < verbosity; i++) {
        args.push('-v');
    }
    return args;
}

function redactHeaderValue(spec: string): string {
    const eq = spec.indexOf('=');
    if (eq < 0) {
        return '<redacted>';
    }
    return `${spec.slice(0, eq + 1)}<redacted>`;
}

//! Masks userinfo credentials (`user:pass@`, with or without scheme) and sensitive query params in URLs
export function redactUrlCredentials(value: string): string {
    // Handle URLs with a scheme (mask up to the last '@' before host/path/query/fragment)
    let result = value.replace(
        /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s?#]+)@([^\s/?#]+)/g,
        '$1<redacted>@$3',
    );
    // Handle scheme-less host specs like `user:pass@host:8001/debug` (skipping already-schemed URLs)
    result = result.replace(
        /(^|[\s"'(=])(?![a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s"'(=/?#@]+:[^\s"'(=?#]*)@([^\s"'()/?#]+)/g,
        '$1<redacted>@$3',
    );
    // Mask sensitive query parameters such as ?token=... or &api_key=...
    result = result.replace(
        /([?&](?:token|access_token|api_?key|key|secret|password)=)[^&#\s"']+/gi,
        '$1<redacted>',
    );
    return result;
}

//! Returns a copy of debug adapter CLI arguments with sensitive values redacted for safe logging
export function redactDebugArgs(args: readonly string[]): string[] {
    const redacted: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if ((arg === '--header' || arg === '-H') && i + 1 < args.length) {
            redacted.push(arg);
            redacted.push(redactHeaderValue(args[++i]));
        } else if (arg.startsWith('--header=')) {
            redacted.push(`--header=${redactHeaderValue(arg.slice('--header='.length))}`);
        } else if ((arg === '--attach' || arg === '-a' || arg === '--proxy' || arg === '-P') && i + 1 < args.length) {
            redacted.push(arg);
            redacted.push(redactUrlCredentials(args[++i]));
        } else if (arg.startsWith('--attach=')) {
            redacted.push(`--attach=${redactUrlCredentials(arg.slice('--attach='.length))}`);
        } else if (arg.startsWith('--proxy=')) {
            redacted.push(`--proxy=${redactUrlCredentials(arg.slice('--proxy='.length))}`);
        } else {
            redacted.push(arg);
        }
    }
    return redacted;
}

//! Builds QuickPick items for debuggable programs returned by `qdbg-vsc-adapter -X pgmlist`
export function buildProgramQuickPickItems(
    pgms: Record<string, DebugProgramInfo> | undefined | null,
): DebugProgramQuickPickItem[] {
    if (!pgms || typeof pgms !== 'object') {
        return [];
    }
    const items: DebugProgramQuickPickItem[] = [];
    for (const [id, info] of Object.entries(pgms)) {
        if (info && info.debugging) {
            items.push({
                label: info.scriptName || id,
                description: `ID ${id}`,
                programId: id,
            });
        }
    }
    return items;
}

//! Prompts the user to pick a debuggable remote program and returns its program ID (or undefined if cancelled)
export async function pickDebugProgramId(
    pgms: Record<string, DebugProgramInfo> | undefined | null,
    showQuickPick: (items: DebugProgramQuickPickItem[]) => PromiseLike<DebugProgramQuickPickItem | undefined>,
): Promise<string | undefined> {
    const items = buildProgramQuickPickItems(pgms);
    if (items.length === 0) {
        return undefined;
    }
    const picked = await showQuickPick(items);
    return picked?.programId;
}

const CUSTOM_FILENAME_ENTRY: DebugFileQuickPickItem = {
    label: '$(edit) Enter file path...',
    filePath: '',
};

//! Prompts the user for a Qore file path (supporting multi-root workspaces) and returns it (or undefined if cancelled)
export async function pickDebugFilename(
    files: DebugFileQuickPickItem[],
    showQuickPick: (items: DebugFileQuickPickItem[]) => PromiseLike<DebugFileQuickPickItem | undefined>,
    showInputBox: (defaultValue: string) => PromiseLike<string | undefined>,
    defaultValue: string = 'script.q',
): Promise<string | undefined> {
    if (files.length > 0) {
        const sorted = [...files].sort((a, b) => a.label.localeCompare(b.label));
        const picked = await showQuickPick([...sorted, CUSTOM_FILENAME_ENTRY]);
        if (!picked) {
            return undefined;
        }
        if (picked !== CUSTOM_FILENAME_ENTRY) {
            return picked.filePath;
        }
    }
    const input = await showInputBox(defaultValue);
    const trimmed = input?.trim();
    return trimmed ? trimmed : undefined;
}

//! Prompts the user for a debug server connection URL or name and returns it (or undefined if cancelled)
export async function promptDebugConnection(
    showInputBox: (defaultValue: string) => PromiseLike<string | undefined>,
    defaultValue: string = 'ws://localhost:8001/debug',
): Promise<string | undefined> {
    const input = await showInputBox(defaultValue);
    const trimmed = input?.trim();
    return trimmed ? trimmed : undefined;
}
