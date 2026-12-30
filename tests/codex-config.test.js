import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { countCodexConfigs } from '../dist/config-reader.js';

// Runs countCodexConfigs with HOME pointed at a temporary directory that holds
// the given ~/.codex/config.toml and ~/.codex/hooks.json contents.
async function countWith({ config, hooks } = {}) {
  const homeDir = await mkdtemp(path.join(tmpdir(), 'codex-config-home-'));
  const cwd = await mkdtemp(path.join(tmpdir(), 'codex-config-cwd-'));
  const codexDir = path.join(homeDir, '.codex');
  await mkdir(codexDir, { recursive: true });
  if (config !== undefined) {
    await writeFile(path.join(codexDir, 'config.toml'), config, 'utf8');
  }
  if (hooks !== undefined) {
    const text = typeof hooks === 'string' ? hooks : JSON.stringify(hooks);
    await writeFile(path.join(codexDir, 'hooks.json'), text, 'utf8');
  }

  const originalHome = process.env.HOME;
  process.env.HOME = homeDir;
  try {
    return await countCodexConfigs(cwd);
  } finally {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    await rm(homeDir, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
}

test('nested mcp_servers tables count as one server', async () => {
  const counts = await countWith({
    config: [
      '[mcp_servers.github]',
      'command = "github-mcp"',
      '',
      '[mcp_servers.github.env]',
      'TOKEN = "x"',
      '',
      '[mcp_servers.github.tools.search]',
      'enabled = true',
      '',
    ].join('\n'),
  });
  assert.equal(counts.mcpCount, 1);
});

test('distinct mcp_servers names are each counted once', async () => {
  const counts = await countWith({
    config: [
      '[mcp_servers.github]',
      '[mcp_servers.github.env]',
      '[mcp_servers.linear]',
      '[mcp_servers.linear.env]',
      '[mcp_servers.fs]',
      '',
    ].join('\n'),
  });
  assert.equal(counts.mcpCount, 3);
});

test('quoted mcp_servers names with dots count as one server', async () => {
  const counts = await countWith({
    config: [
      '[mcp_servers."a.b"]',
      '[mcp_servers."a.b".env]',
      "[mcp_servers.'c.d']",
      "[mcp_servers.'c.d'.tools.x]",
      '',
    ].join('\n'),
  });
  assert.equal(counts.mcpCount, 2);
});

test('quoted and bare forms of the same name are one server', async () => {
  const counts = await countWith({
    config: ['[mcp_servers.github]', '[mcp_servers."github".env]', ''].join('\n'),
  });
  assert.equal(counts.mcpCount, 1);
});

test('other tables and array-of-tables headers are not counted', async () => {
  const counts = await countWith({
    config: [
      '[features]',
      'web_search = true',
      '[profiles.mcp_servers]',
      '[mcp_servers]',
      '[[mcp_servers.list]]',
      '[mcp_servers_extra.x]',
      '',
    ].join('\n'),
  });
  assert.equal(counts.mcpCount, 0);
});

test('missing config.toml gives zero MCP servers', async () => {
  const counts = await countWith();
  assert.equal(counts.mcpCount, 0);
  assert.equal(counts.hooksCount, 0);
});

test('hooks.json with a top-level hooks object counts its events', async () => {
  const counts = await countWith({
    hooks: {
      hooks: {
        PreToolUse: [{ command: 'a' }],
        PostToolUse: [{ command: 'b' }],
        Stop: [{ command: 'c' }],
      },
    },
  });
  assert.equal(counts.hooksCount, 3);
});

test('flat hooks.json object keeps counting its top-level keys', async () => {
  const counts = await countWith({
    hooks: { PreToolUse: [], PostToolUse: [] },
  });
  assert.equal(counts.hooksCount, 2);
});

test('array hooks.json keeps counting its entries', async () => {
  const counts = await countWith({
    hooks: [{ event: 'PreToolUse' }, { event: 'Stop' }, { event: 'Stop' }],
  });
  assert.equal(counts.hooksCount, 3);
});

test('malformed hooks.json gives zero hooks', async () => {
  const counts = await countWith({ hooks: '{not json' });
  assert.equal(counts.hooksCount, 0);
});
