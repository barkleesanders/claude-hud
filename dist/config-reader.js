import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
function getMcpServerNames(filePath) {
    if (!fs.existsSync(filePath))
        return new Set();
    try {
        const content = fs.readFileSync(filePath, 'utf8');
        const config = JSON.parse(content);
        if (config.mcpServers && typeof config.mcpServers === 'object') {
            return new Set(Object.keys(config.mcpServers));
        }
    }
    catch {
        // Ignore errors
    }
    return new Set();
}
function countMcpServersInFile(filePath, excludeFrom) {
    const servers = getMcpServerNames(filePath);
    if (excludeFrom) {
        const exclude = getMcpServerNames(excludeFrom);
        for (const name of exclude) {
            servers.delete(name);
        }
    }
    return servers.size;
}
function countHooksInFile(filePath) {
    if (!fs.existsSync(filePath))
        return 0;
    try {
        const content = fs.readFileSync(filePath, 'utf8');
        const config = JSON.parse(content);
        if (config.hooks && typeof config.hooks === 'object') {
            return Object.keys(config.hooks).length;
        }
    }
    catch {
        // Ignore errors
    }
    return 0;
}
function countRulesInDir(rulesDir) {
    if (!fs.existsSync(rulesDir))
        return 0;
    let count = 0;
    try {
        const entries = fs.readdirSync(rulesDir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(rulesDir, entry.name);
            if (entry.isDirectory()) {
                count += countRulesInDir(fullPath);
            }
            else if (entry.isFile() && entry.name.endsWith('.md')) {
                count++;
            }
        }
    }
    catch {
        // Ignore errors
    }
    return count;
}
export async function countConfigs(cwd) {
    let claudeMdCount = 0;
    let rulesCount = 0;
    let mcpCount = 0;
    let hooksCount = 0;
    const homeDir = path.resolve(os.homedir());
    const claudeDir = path.join(homeDir, '.claude');
    const resolvedCwd = cwd ? path.resolve(cwd) : null;
    // Skip project scope if cwd is the home directory (would double-count)
    const isHomeCwd = resolvedCwd === homeDir;
    // === USER SCOPE ===
    // ~/.claude/CLAUDE.md
    if (fs.existsSync(path.join(claudeDir, 'CLAUDE.md'))) {
        claudeMdCount++;
    }
    // ~/.claude/rules/*.md
    rulesCount += countRulesInDir(path.join(claudeDir, 'rules'));
    // ~/.claude/settings.json (MCPs and hooks)
    const userSettings = path.join(claudeDir, 'settings.json');
    mcpCount += countMcpServersInFile(userSettings);
    hooksCount += countHooksInFile(userSettings);
    // ~/.claude.json (additional user-scope MCPs, dedupe by counting unique)
    const userClaudeJson = path.join(homeDir, '.claude.json');
    mcpCount += countMcpServersInFile(userClaudeJson, userSettings);
    // === PROJECT SCOPE ===
    if (resolvedCwd && !isHomeCwd) {
        // {cwd}/CLAUDE.md
        if (fs.existsSync(path.join(resolvedCwd, 'CLAUDE.md'))) {
            claudeMdCount++;
        }
        // {cwd}/CLAUDE.local.md
        if (fs.existsSync(path.join(resolvedCwd, 'CLAUDE.local.md'))) {
            claudeMdCount++;
        }
        // {cwd}/.claude/CLAUDE.md (alternative location)
        if (fs.existsSync(path.join(resolvedCwd, '.claude', 'CLAUDE.md'))) {
            claudeMdCount++;
        }
        // {cwd}/.claude/CLAUDE.local.md
        if (fs.existsSync(path.join(resolvedCwd, '.claude', 'CLAUDE.local.md'))) {
            claudeMdCount++;
        }
        // {cwd}/.claude/rules/*.md (recursive)
        rulesCount += countRulesInDir(path.join(resolvedCwd, '.claude', 'rules'));
        // {cwd}/.mcp.json (project MCP config)
        mcpCount += countMcpServersInFile(path.join(resolvedCwd, '.mcp.json'));
        // {cwd}/.claude/settings.json (project settings)
        const projectSettings = path.join(resolvedCwd, '.claude', 'settings.json');
        mcpCount += countMcpServersInFile(projectSettings);
        hooksCount += countHooksInFile(projectSettings);
        // {cwd}/.claude/settings.local.json (local project settings)
        const localSettings = path.join(resolvedCwd, '.claude', 'settings.local.json');
        mcpCount += countMcpServersInFile(localSettings);
        hooksCount += countHooksInFile(localSettings);
    }
    else if (resolvedCwd && isHomeCwd) {
        // When cwd is $HOME, only count project-specific files that aren't
        // already covered by user scope (e.g., ~/CLAUDE.md, ~/.mcp.json)
        if (fs.existsSync(path.join(resolvedCwd, 'CLAUDE.md'))) {
            claudeMdCount++;
        }
        if (fs.existsSync(path.join(resolvedCwd, 'CLAUDE.local.md'))) {
            claudeMdCount++;
        }
        // ~/.mcp.json is project-scoped only, not counted in user scope
        mcpCount += countMcpServersInFile(path.join(resolvedCwd, '.mcp.json'));
    }
    return { claudeMdCount, rulesCount, mcpCount, hooksCount };
}
export async function countCodexConfigs(cwd) {
    const configPath = path.join(os.homedir(), '.codex', 'config.toml');
    const hooksPath = path.join(os.homedir(), '.codex', 'hooks.json');
    const content = readText(configPath);
    return {
        claudeMdCount: countAgentInstructionFiles(cwd),
        rulesCount: countEnabledFeatureFlags(content),
        mcpCount: countTomlSubtableNames(content, 'mcp_servers'),
        hooksCount: countHooksJson(hooksPath),
    };
}
export function readThinkingEnabled() {
    const settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
    if (!fs.existsSync(settingsPath))
        return false;
    try {
        const content = fs.readFileSync(settingsPath, 'utf8');
        const settings = JSON.parse(content);
        return settings.alwaysThinkingEnabled === true;
    }
    catch {
        return false;
    }
}
function countAgentInstructionFiles(cwd) {
    const seen = new Set();
    let current = path.resolve(cwd ?? process.cwd());
    while (!seen.has(current)) {
        seen.add(current);
        const parent = path.dirname(current);
        if (parent === current)
            break;
        current = parent;
    }
    let count = 0;
    for (const dir of seen) {
        if (fs.existsSync(path.join(dir, 'AGENTS.md')))
            count++;
    }
    return count;
}
function countEnabledFeatureFlags(content) {
    const body = getTomlTableBody(content, 'features');
    if (!body)
        return 0;
    const matches = body.match(/^\s*[A-Za-z0-9_]+\s*=\s*true\s*$/gm);
    return matches?.length ?? 0;
}
// Counts the distinct names directly under `prefix` in TOML table headers, so
// [mcp_servers.github], [mcp_servers.github.env] and
// [mcp_servers.github.tools.search] count as one server. Quoted names such as
// [mcp_servers."a.b"] are one name even when they contain dots.
function countTomlSubtableNames(content, prefix) {
    const names = new Set();
    for (const line of content.split(/\r?\n/)) {
        const keys = parseTomlTableHeader(line);
        if (keys && keys.length >= 2 && keys[0] === prefix) {
            names.add(keys[1]);
        }
    }
    return names.size;
}
// Parses a standard table header line ([a.b."c.d"]) into its key segments.
// Returns null for anything else, including array-of-tables headers ([[a]]).
function parseTomlTableHeader(line) {
    const text = line.trim();
    if (!text.startsWith('[') || text.startsWith('[['))
        return null;
    const keys = [];
    let i = 1;
    const skipSpace = () => {
        while (text[i] === ' ' || text[i] === '\t')
            i++;
    };
    while (i < text.length) {
        skipSpace();
        const ch = text[i];
        if (ch === '"' || ch === "'") {
            let j = i + 1;
            while (j < text.length && text[j] !== ch) {
                if (ch === '"' && text[j] === '\\')
                    j++;
                j++;
            }
            if (j >= text.length)
                return null;
            const raw = text.slice(i, j + 1);
            keys.push(ch === '"' ? decodeBasicString(raw) : raw.slice(1, -1));
            i = j + 1;
        }
        else {
            const match = /^[A-Za-z0-9_-]+/.exec(text.slice(i));
            if (!match)
                return null;
            keys.push(match[0]);
            i += match[0].length;
        }
        skipSpace();
        if (text[i] === '.') {
            i++;
            continue;
        }
        if (text[i] !== ']')
            return null;
        const rest = text.slice(i + 1).trim();
        return rest === '' || rest.startsWith('#') ? keys : null;
    }
    return null;
}
function decodeBasicString(quoted) {
    try {
        return JSON.parse(quoted);
    }
    catch {
        return quoted.slice(1, -1);
    }
}
function countHooksJson(filePath) {
    if (!fs.existsSync(filePath))
        return 0;
    try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(parsed))
            return parsed.length;
        if (parsed && typeof parsed === 'object') {
            // {"hooks": {"PreToolUse": [...], "Stop": [...]}} counts the events.
            const { hooks } = parsed;
            if (hooks && typeof hooks === 'object' && !Array.isArray(hooks)) {
                return Object.keys(hooks).length;
            }
            return Object.keys(parsed).length;
        }
    }
    catch {
        // Ignore malformed local config.
    }
    return 0;
}
function getTomlTableBody(content, tableName) {
    const start = content.match(new RegExp(`^\\[${tableName}\\]\\s*$`, 'm'));
    if (!start || start.index == null)
        return '';
    const rest = content.slice(start.index + start[0].length);
    const nextTable = rest.search(/^\[[^\]]+\]\s*$/m);
    return nextTable === -1 ? rest : rest.slice(0, nextTable);
}
function readText(filePath) {
    try {
        return fs.readFileSync(filePath, 'utf8');
    }
    catch {
        return '';
    }
}
//# sourceMappingURL=config-reader.js.map