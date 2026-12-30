import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export interface RateLimitWindow {
  utilization: number;
  resets_at?: string;
  window_minutes?: number;
}

export interface ExtraUsage {
  is_enabled: boolean;
  utilization: number;
  used_credits: number;
  monthly_limit: number;
  currency?: string;
}

export interface UsageData {
  five_hour: RateLimitWindow;
  seven_day: RateLimitWindow;
  seven_day_opus?: RateLimitWindow;
  seven_day_sonnet?: RateLimitWindow;
  seven_day_oauth_apps?: RateLimitWindow;
  iguana_necktie?: RateLimitWindow;
  extra_usage?: ExtraUsage;
}

const CACHE_DIR = '/tmp/claude';
const CACHE_FILE = path.join(CACHE_DIR, 'statusline-usage-cache.json');
const COOLDOWN_FILE = path.join(CACHE_DIR, 'statusline-usage-cooldown');
const CACHE_MAX_AGE_MS = 300_000; // 5 minutes — rate limits change slowly
const COOLDOWN_MS = 10_000; // 10s backoff after API failure (reduced from 30s)
const BETA_HEADER = 'oauth-2025-04-20';

/**
 * Detect the installed Claude Code version to use as User-Agent.
 * CodexBar does the same thing (ClaudeOAuthUsageFetcher.swift:92-98) -
 * the Anthropic API allows requests with "claude-code/*" User-Agent
 * even during active sessions, while other user agents get 429.
 */
function getClaudeCodeVersion(): string {
  try {
    const output = execSync('claude --version 2>/dev/null', {
      encoding: 'utf8',
      timeout: 3000,
    }).trim();
    // Output is like "2.1.71 (Claude Code)" — extract the version number
    const match = output.match(/^(\d+\.\d+\.\d+)/);
    if (match) return match[1];
  } catch {
    // claude not installed or not on PATH
  }
  return '2.1.0'; // Fallback version
}

// Cache the detected version for the process lifetime
let _cachedClaudeVersion: string | null = null;
function getUserAgent(): string {
  if (!_cachedClaudeVersion) {
    _cachedClaudeVersion = getClaudeCodeVersion();
  }
  return `claude-code/${_cachedClaudeVersion}`;
}

function getOAuthToken(): string | null {
  // 1. Environment variable
  const envToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (envToken) return envToken;

  // 2. macOS Keychain
  if (process.platform === 'darwin') {
    try {
      const blob = execSync(
        'security find-generic-password -s "Claude Code-credentials" -w 2>/dev/null',
        { encoding: 'utf8', timeout: 3000 },
      ).trim();
      if (blob) {
        const parsed = JSON.parse(blob);
        const token = parsed?.claudeAiOauth?.accessToken;
        if (token) return token;
      }
    } catch {
      // Keychain not available or no credential
    }
  }

  // 3. Credentials file
  const credsFile = path.join(os.homedir(), '.claude', '.credentials.json');
  if (fs.existsSync(credsFile)) {
    try {
      const content = fs.readFileSync(credsFile, 'utf8');
      const parsed = JSON.parse(content);
      const token = parsed?.claudeAiOauth?.accessToken;
      if (token) return token;
    } catch {
      // Ignore
    }
  }

  // 4. Linux secret-tool
  if (process.platform === 'linux') {
    try {
      const blob = execSync(
        'timeout 2 secret-tool lookup service "Claude Code-credentials" 2>/dev/null',
        { encoding: 'utf8', timeout: 3000 },
      ).trim();
      if (blob) {
        const parsed = JSON.parse(blob);
        const token = parsed?.claudeAiOauth?.accessToken;
        if (token) return token;
      }
    } catch {
      // secret-tool not available
    }
  }

  return null;
}

function readCache(): UsageData | null {
  try {
    if (!fs.existsSync(CACHE_FILE)) return null;
    const stat = fs.statSync(CACHE_FILE);
    const age = Date.now() - stat.mtimeMs;
    if (age > CACHE_MAX_AGE_MS) return null;
    const content = fs.readFileSync(CACHE_FILE, 'utf8');
    return JSON.parse(content) as UsageData;
  } catch {
    return null;
  }
}

function writeCache(data: UsageData): void {
  try {
    if (!fs.existsSync(CACHE_DIR)) {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
    }
    fs.writeFileSync(CACHE_FILE, JSON.stringify(data));
  } catch {
    // Non-critical
  }
}

function isOnCooldown(): boolean {
  try {
    if (!fs.existsSync(COOLDOWN_FILE)) return false;
    const stat = fs.statSync(COOLDOWN_FILE);
    return Date.now() - stat.mtimeMs < COOLDOWN_MS;
  } catch {
    return false;
  }
}

function setCooldown(): void {
  try {
    if (!fs.existsSync(CACHE_DIR)) {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
    }
    fs.writeFileSync(COOLDOWN_FILE, '');
  } catch {
    // Non-critical
  }
}

function makeHeaders(token: string): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    'anthropic-beta': BETA_HEADER,
    'User-Agent': getUserAgent(),
  };
}

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const REQUEST_TIMEOUT_MS = 5000; // per request, including reading the body
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 5000;

interface UsageResponse {
  status: number;
  retryAfter: string | null;
  data: UsageData | null;
}

/**
 * Convert a retry-after header to a delay in ms. Only a plain number of
 * seconds is honored (capped); an HTTP date or anything else falls back to
 * the default delay.
 */
function parseRetryAfterMs(value: string | null): number {
  if (value === null) return DEFAULT_RETRY_DELAY_MS;
  const trimmed = value.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return DEFAULT_RETRY_DELAY_MS;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds)) return DEFAULT_RETRY_DELAY_MS;
  return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
}

/**
 * One request with its own abort timeout. The timer stays active until the
 * body has been read and is always cleared, so a failed or finished request
 * never leaves a timer holding the process open.
 */
async function requestUsage(headers: Record<string, string>): Promise<UsageResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(USAGE_URL, { headers, signal: controller.signal });
    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore: the body is not needed
      }
      return {
        status: response.status,
        retryAfter: response.headers.get('retry-after'),
        data: null,
      };
    }
    const data = (await response.json()) as UsageData;
    return { status: response.status, retryAfter: null, data };
  } finally {
    clearTimeout(timeout);
  }
}

/** Exported for tests. */
export async function fetchFromApi(token: string): Promise<UsageData | null> {
  const headers = makeHeaders(token);

  const first = await requestUsage(headers);

  if (first.status === 429) {
    // Respect retry-after header if present, then retry once with its own timeout
    const delayMs = parseRetryAfterMs(first.retryAfter);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    const retry = await requestUsage(headers);
    return retry.data;
  }

  return first.data;
}

function readStaleCache(): UsageData | null {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const content = fs.readFileSync(CACHE_FILE, 'utf8');
      return JSON.parse(content) as UsageData;
    }
  } catch {
    // Nothing available
  }
  return null;
}

export async function fetchUsageData(): Promise<UsageData | null> {
  // Allow tests to skip rate limits entirely
  if (process.env.CLAUDE_HUD_SKIP_RATE_LIMITS === '1') return null;

  // Check cache first
  const cached = readCache();
  if (cached) return cached;

  // Don't hammer the API if it recently failed
  if (isOnCooldown()) return readStaleCache();

  const token = getOAuthToken();
  if (!token) return null;

  try {
    const data = await fetchFromApi(token);
    if (data?.five_hour) {
      writeCache(data);
      return data;
    }
  } catch {
    // Network error, timeout, etc.
  }

  // Mark cooldown so we don't retry for 10s
  setCooldown();

  // Fall back to stale cache
  return readStaleCache();
}
