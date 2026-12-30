import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseCodexSession } from '../dist/codex.js';
import { renderRateLimitsLine } from '../dist/render/rate-limits-line.js';

// Writes a one-line Codex session with a single token_count event and parses it.
async function usageFor(rateLimits) {
  const dir = await mkdtemp(path.join(tmpdir(), 'codex-usage-'));
  try {
    const filePath = path.join(dir, 'session.jsonl');
    const payload = { type: 'token_count', info: null };
    if (rateLimits !== undefined) payload.rate_limits = rateLimits;
    const line = {
      timestamp: '2026-12-30T00:00:00.000Z',
      type: 'event_msg',
      payload,
    };
    await writeFile(filePath, `${JSON.stringify(line)}\n`, 'utf8');
    const snapshot = await parseCodexSession(filePath);
    return snapshot.usageData;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function renderUsage(usageData) {
  return renderRateLimitsLine({ usageData });
}

const PRIMARY = { used_percent: 91, window_minutes: 10080, resets_at: 1798700000 };
const SECONDARY = { used_percent: 40, window_minutes: 10080, resets_at: 1799000000 };

test('primary only: one-window plan with secondary null keeps the window and credits', async () => {
  const usage = await usageFor({
    primary: PRIMARY,
    secondary: null,
    credits: { has_credits: true, unlimited: false, balance: '12.50' },
  });

  assert.ok(usage, 'usage should not be null');
  assert.equal(usage.five_hour.utilization, 91);
  assert.equal(usage.five_hour.window_minutes, 10080);
  assert.equal(usage.five_hour.resets_at, new Date(1798700000 * 1000).toISOString());
  assert.equal(usage.seven_day, undefined);
  assert.deepEqual(usage.codex_credits, { has_credits: true, unlimited: false, balance: 12.5 });

  const rendered = renderUsage(usage);
  assert.ok(rendered, 'rate limits line should render');
  assert.match(rendered, /91%/);
  assert.match(rendered, /credits/);
  assert.match(rendered, /12\.5/);
});

test('primary only: secondary key missing entirely', async () => {
  const usage = await usageFor({ primary: PRIMARY });

  assert.ok(usage);
  assert.equal(usage.five_hour.utilization, 91);
  assert.equal(usage.seven_day, undefined);
  assert.equal(usage.codex_credits, undefined);
});

test('secondary only: keeps the weekly window and leaves primary undefined', async () => {
  const usage = await usageFor({ primary: null, secondary: SECONDARY });

  assert.ok(usage);
  assert.equal(usage.five_hour, undefined);
  assert.equal(usage.seven_day.utilization, 40);
  assert.equal(usage.seven_day.window_minutes, 10080);
  assert.equal(usage.codex_credits, undefined);
  assert.match(renderUsage(usage), /40%/);
});

test('both windows: keeps both, as before', async () => {
  const usage = await usageFor({
    limit_name: 'GPT-5.5',
    plan_type: 'plus',
    primary: { used_percent: 10, window_minutes: 300, resets_at: 1798700000 },
    secondary: SECONDARY,
    credits: { has_credits: false, unlimited: false, balance: null },
  });

  assert.ok(usage);
  assert.equal(usage.five_hour.utilization, 10);
  assert.equal(usage.five_hour.window_minutes, 300);
  assert.equal(usage.seven_day.utilization, 40);
  assert.deepEqual(usage.codex_credits, { has_credits: false, unlimited: false, balance: null });
  assert.equal(usage.limit_name, 'GPT-5.5');
  assert.equal(usage.plan_type, 'plus');
});

test('credits only: no windows still returns usage with credits', async () => {
  const usage = await usageFor({
    primary: null,
    secondary: null,
    credits: { has_credits: true, unlimited: false, balance: 7 },
  });

  assert.ok(usage);
  assert.equal(usage.five_hour, undefined);
  assert.equal(usage.seven_day, undefined);
  assert.deepEqual(usage.codex_credits, { has_credits: true, unlimited: false, balance: 7 });
  assert.match(renderUsage(usage), /credits/);
});

test('string balance: numeric strings parse, non-numeric strings become null', async () => {
  const numeric = await usageFor({
    credits: { has_credits: true, unlimited: false, balance: '12.50' },
  });
  assert.equal(numeric.codex_credits.balance, 12.5);

  const whole = await usageFor({
    credits: { has_credits: true, unlimited: false, balance: ' 300 ' },
  });
  assert.equal(whole.codex_credits.balance, 300);

  const number = await usageFor({
    credits: { has_credits: true, unlimited: false, balance: 4.25 },
  });
  assert.equal(number.codex_credits.balance, 4.25);

  const garbage = await usageFor({
    credits: { has_credits: true, unlimited: false, balance: 'n/a' },
  });
  assert.equal(garbage.codex_credits.balance, null);

  const empty = await usageFor({
    credits: { has_credits: true, unlimited: false, balance: '' },
  });
  assert.equal(empty.codex_credits.balance, null);
});

test('none: returns null without rate limits, windows or credits', async () => {
  assert.equal(await usageFor(undefined), null);
  assert.equal(await usageFor(null), null);
  assert.equal(await usageFor({}), null);
  assert.equal(await usageFor({ primary: null, secondary: null, credits: null }), null);
  assert.equal(await usageFor({ limit_name: 'GPT-5.5', plan_type: 'plus' }), null);
});
