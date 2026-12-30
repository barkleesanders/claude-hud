import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { parseCodexSession } from '../dist/codex.js';
import { countConfigs } from '../dist/config-reader.js';
import { renderAgentsLine } from '../dist/render/agents-line.js';
import { getContextPercent, getModelName } from '../dist/stdin.js';
import { buildCodexCommand, buildHudCommand, parseArgs } from '../dist/tmux.js';
import { parseTranscript } from '../dist/transcript.js';

test('getContextPercent returns 0 when data is missing', () => {
  assert.equal(getContextPercent({}), 0);
  assert.equal(getContextPercent({ context_window: { context_window_size: 0 } }), 0);
});

test('getContextPercent includes cache tokens', () => {
  const percent = getContextPercent({
    context_window: {
      context_window_size: 200,
      current_usage: {
        input_tokens: 50,
        cache_creation_input_tokens: 25,
        cache_read_input_tokens: 25,
      },
    },
  });

  assert.equal(percent, 50);
});

test('getContextPercent handles missing input tokens', () => {
  const percent = getContextPercent({
    context_window: {
      context_window_size: 200,
      current_usage: {
        cache_creation_input_tokens: 40,
        cache_read_input_tokens: 10,
      },
    },
  });

  assert.equal(percent, 25);
});

test('getModelName prefers display name, then id, then fallback', () => {
  assert.equal(getModelName({ model: { display_name: 'Opus', id: 'opus-123' } }), 'Opus');
  assert.equal(getModelName({ model: { id: 'sonnet-456' } }), 'sonnet-456');
  assert.equal(getModelName({}), 'Unknown');
});

test('parseTranscript aggregates tools, agents, and todos', async () => {
  const fixturePath = fileURLToPath(new URL('./fixtures/transcript-basic.jsonl', import.meta.url));
  const result = await parseTranscript(fixturePath);
  assert.equal(result.tools.length, 1);
  assert.equal(result.tools[0].status, 'completed');
  assert.equal(result.tools[0].target, '/tmp/example.txt');
  assert.equal(result.agents.length, 1);
  assert.equal(result.agents[0].status, 'completed');
  assert.equal(result.todos.length, 2);
  assert.equal(result.todos[1].status, 'in_progress');
  assert.equal(result.sessionStart?.toISOString(), '2024-01-01T00:00:00.000Z');
});

test('parseTranscript returns empty result when file is missing', async () => {
  const result = await parseTranscript('/tmp/does-not-exist.jsonl');
  assert.equal(result.tools.length, 0);
  assert.equal(result.agents.length, 0);
  assert.equal(result.todos.length, 0);
});

test('parseCodexSession maps Codex JSONL into HUD data', async () => {
  const fixturePath = fileURLToPath(new URL('./fixtures/codex-session.jsonl', import.meta.url));
  const result = await parseCodexSession(fixturePath);

  assert.equal(result.stdin.source, 'codex');
  assert.equal(result.stdin.cli_version, '0.128.0');
  assert.equal(result.stdin.context_window?.context_window_size, 2000);
  assert.equal(result.stdin.context_window?.current_usage?.input_tokens, 750);
  assert.equal(result.transcript.tools[0].name, 'ExecCommand');
  assert.equal(result.transcript.tools[0].status, 'completed');
  assert.equal(result.transcript.todos[1].status, 'in_progress');
  assert.equal(result.usageData?.five_hour.utilization, 10);
  assert.equal(result.usageData?.five_hour.window_minutes, 300);
  assert.equal(result.usageData?.seven_day.window_minutes, 10080);
  assert.equal(result.usageData?.codex_credits?.has_credits, false);
  assert.equal(result.usageData?.plan_type, 'prolite');
});

test('tmux launcher builds Codex main pane and HUD pane commands', () => {
  const parsed = parseArgs(['--no-attach', '--tmux-session', 'hud-test', '--', '-m', 'gpt-5.5'], {
    CODEX_HUD_REAL_CODEX: '/tmp/codex real',
  });

  assert.equal(parsed.attach, false);
  assert.equal(parsed.sessionName, 'hud-test');
  assert.deepEqual(parsed.codexArgs, ['-m', 'gpt-5.5']);
  assert.ok(buildHudCommand('/tmp/session.jsonl').includes('--codex'));
  assert.ok(buildCodexCommand(parsed.realCodex, parsed.codexArgs).includes('CODEX_HUD_ACTIVE=1'));
  assert.ok(buildCodexCommand(parsed.realCodex, parsed.codexArgs).includes("'/tmp/codex real'"));
});

test('parseTranscript tolerates malformed lines', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-hud-'));
  const filePath = path.join(dir, 'malformed.jsonl');
  const lines = [
    '{"timestamp":"2024-01-01T00:00:00.000Z","message":{"content":[{"type":"tool_use","id":"tool-1","name":"Read"}]}}',
    '{not-json}',
    '{"message":{"content":[{"type":"tool_result","tool_use_id":"tool-1"}]}}',
    '',
  ];

  await writeFile(filePath, lines.join('\n'), 'utf8');

  try {
    const result = await parseTranscript(filePath);
    assert.equal(result.tools.length, 1);
    assert.equal(result.tools[0].status, 'completed');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseTranscript extracts tool targets for common tools', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-hud-'));
  const filePath = path.join(dir, 'targets.jsonl');
  const lines = [
    JSON.stringify({
      message: {
        content: [
          { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'echo hello world' } },
          { type: 'tool_use', id: 'tool-2', name: 'Glob', input: { pattern: '**/*.ts' } },
          { type: 'tool_use', id: 'tool-3', name: 'Grep', input: { pattern: 'render' } },
        ],
      },
    }),
  ];

  await writeFile(filePath, lines.join('\n'), 'utf8');

  try {
    const result = await parseTranscript(filePath);
    const targets = new Map(result.tools.map((tool) => [tool.name, tool.target]));
    assert.equal(targets.get('Bash'), 'echo hello world');
    assert.equal(targets.get('Glob'), '**/*.ts');
    assert.equal(targets.get('Grep'), 'render');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseTranscript truncates long bash commands in targets', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-hud-'));
  const filePath = path.join(dir, 'bash.jsonl');
  const longCommand = `echo ${'x'.repeat(50)}`;
  const lines = [
    JSON.stringify({
      message: {
        content: [
          { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: longCommand } },
        ],
      },
    }),
  ];

  await writeFile(filePath, lines.join('\n'), 'utf8');

  try {
    const result = await parseTranscript(filePath);
    assert.equal(result.tools.length, 1);
    assert.ok(result.tools[0].target?.endsWith('...'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseTranscript handles edge-case lines and error statuses', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-hud-'));
  const filePath = path.join(dir, 'edge-cases.jsonl');
  const lines = [
    '   ',
    JSON.stringify({ message: { content: 'not-an-array' } }),
    JSON.stringify({
      message: {
        content: [
          { type: 'tool_use', id: 'agent-1', name: 'Task', input: {} },
          {
            type: 'tool_use',
            id: 'tool-error',
            name: 'Read',
            input: { path: '/tmp/fallback.txt' },
          },
          { type: 'tool_result', tool_use_id: 'tool-error', is_error: true },
          { type: 'tool_result', tool_use_id: 'missing-tool' },
        ],
      },
    }),
  ];

  await writeFile(filePath, lines.join('\n'), 'utf8');

  try {
    const result = await parseTranscript(filePath);
    const errorTool = result.tools.find((tool) => tool.id === 'tool-error');
    assert.equal(errorTool?.status, 'error');
    assert.equal(errorTool?.target, '/tmp/fallback.txt');
    assert.equal(result.agents[0]?.type, 'unknown');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function parseTranscriptLines(entries) {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-hud-'));
  const filePath = path.join(dir, 'agents.jsonl');
  await writeFile(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n'), 'utf8');
  try {
    return await parseTranscript(filePath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const agentToolUse = (name, input, id = 't1') => ({
  type: 'tool_use',
  id,
  name,
  input,
});

test('parseTranscript tracks Agent tool calls as agents, not tools', async () => {
  const result = await parseTranscriptLines([
    {
      timestamp: '2024-01-01T00:00:00.000Z',
      message: {
        content: [
          agentToolUse('Agent', {
            subagent_type: 'Explore',
            model: 'haiku',
            description: 'find auth code',
          }),
        ],
      },
    },
  ]);

  assert.equal(result.tools.length, 0);
  assert.equal(result.agents.length, 1);
  const [agent] = result.agents;
  assert.equal(agent.id, 't1');
  assert.equal(agent.type, 'Explore');
  assert.equal(agent.model, 'haiku');
  assert.equal(agent.description, 'find auth code');
  assert.equal(agent.status, 'running');
  assert.equal(agent.endTime, undefined);
});

test('parseTranscript completes an Agent when its tool_result arrives', async () => {
  const result = await parseTranscriptLines([
    {
      timestamp: '2024-01-01T00:00:00.000Z',
      message: { content: [agentToolUse('Agent', { subagent_type: 'Explore' })] },
    },
    {
      timestamp: '2024-01-01T00:00:05.000Z',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false }] },
    },
  ]);

  assert.equal(result.tools.length, 0);
  assert.equal(result.agents.length, 1);
  assert.equal(result.agents[0].status, 'completed');
  assert.equal(result.agents[0].endTime?.toISOString(), '2024-01-01T00:00:05.000Z');
});

test('parseTranscript defaults an Agent without subagent_type to general-purpose', async () => {
  const result = await parseTranscriptLines([
    {
      message: {
        content: [
          agentToolUse('Agent', { description: 'no type given' }, 'a1'),
          agentToolUse('Agent', { subagent_type: '', description: 'empty type' }, 'a2'),
          agentToolUse('Agent', undefined, 'a3'),
        ],
      },
    },
  ]);

  assert.deepEqual(
    result.agents.map((agent) => agent.type),
    ['general-purpose', 'general-purpose', 'general-purpose'],
  );
  assert.equal(result.tools.length, 0);
});

test('parseTranscript treats Agent and Task alike and keeps both out of tools', async () => {
  const result = await parseTranscriptLines([
    {
      message: {
        content: [
          agentToolUse('Task', { subagent_type: 'Explore', model: 'haiku' }, 'task-1'),
          agentToolUse('Agent', { subagent_type: 'Plan', model: 'opus' }, 'agent-1'),
          { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/tmp/a.txt' } },
        ],
      },
    },
    {
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'task-1' },
          { type: 'tool_result', tool_use_id: 'agent-1' },
        ],
      },
    },
  ]);

  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    ['Read'],
  );
  assert.deepEqual(
    result.agents.map((agent) => [agent.id, agent.type, agent.model, agent.status]),
    [
      ['task-1', 'Explore', 'haiku', 'completed'],
      ['agent-1', 'Plan', 'opus', 'completed'],
    ],
  );
});

test('Agent and Task calls render the same agents line', async () => {
  const input = { subagent_type: 'Explore', model: 'haiku', description: 'find auth code' };

  for (const name of ['Agent', 'Task']) {
    const transcript = await parseTranscriptLines([
      { timestamp: new Date().toISOString(), message: { content: [agentToolUse(name, input)] } },
    ]);
    const line = renderAgentsLine({ transcript });
    assert.equal(
      stripVTControlCharacters(line ?? ''),
      '◐ Explore [haiku]: find auth code (<1s)',
      name,
    );
  }
});

test('parseTranscript returns undefined targets for unknown tools', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-hud-'));
  const filePath = path.join(dir, 'unknown-tools.jsonl');
  const lines = [
    JSON.stringify({
      message: {
        content: [{ type: 'tool_use', id: 'tool-1', name: 'UnknownTool', input: { foo: 'bar' } }],
      },
    }),
  ];

  await writeFile(filePath, lines.join('\n'), 'utf8');

  try {
    const result = await parseTranscript(filePath);
    assert.equal(result.tools.length, 1);
    assert.equal(result.tools[0].target, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('parseTranscript returns partial results when stream creation fails', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'claude-hud-'));
  const transcriptDir = path.join(dir, 'transcript-dir');
  await mkdir(transcriptDir);

  try {
    const result = await parseTranscript(transcriptDir);
    assert.equal(result.tools.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('countConfigs honors project and global config locations', async () => {
  const homeDir = await mkdtemp(path.join(tmpdir(), 'claude-hud-home-'));
  const projectDir = await mkdtemp(path.join(tmpdir(), 'claude-hud-project-'));
  const originalHome = process.env.HOME;
  process.env.HOME = homeDir;

  try {
    await mkdir(path.join(homeDir, '.claude', 'rules', 'nested'), { recursive: true });
    await writeFile(path.join(homeDir, '.claude', 'CLAUDE.md'), 'global', 'utf8');
    await writeFile(path.join(homeDir, '.claude', 'rules', 'rule.md'), '# rule', 'utf8');
    await writeFile(
      path.join(homeDir, '.claude', 'rules', 'nested', 'rule-nested.md'),
      '# rule nested',
      'utf8',
    );
    await writeFile(
      path.join(homeDir, '.claude', 'settings.json'),
      JSON.stringify({ mcpServers: { one: {} }, hooks: { onStart: {} } }),
      'utf8',
    );
    await writeFile(path.join(homeDir, '.claude.json'), '{bad json', 'utf8');

    await mkdir(path.join(projectDir, '.claude', 'rules'), { recursive: true });
    await writeFile(path.join(projectDir, 'CLAUDE.md'), 'project', 'utf8');
    await writeFile(path.join(projectDir, 'CLAUDE.local.md'), 'project-local', 'utf8');
    await writeFile(path.join(projectDir, '.claude', 'CLAUDE.md'), 'project-alt', 'utf8');
    await writeFile(
      path.join(projectDir, '.claude', 'CLAUDE.local.md'),
      'project-alt-local',
      'utf8',
    );
    await writeFile(path.join(projectDir, '.claude', 'rules', 'rule2.md'), '# rule2', 'utf8');
    await writeFile(
      path.join(projectDir, '.claude', 'settings.json'),
      JSON.stringify({ mcpServers: { two: {}, three: {} }, hooks: { onStop: {} } }),
      'utf8',
    );
    await writeFile(path.join(projectDir, '.claude', 'settings.local.json'), '{bad json', 'utf8');
    await writeFile(
      path.join(projectDir, '.mcp.json'),
      JSON.stringify({ mcpServers: { four: {} } }),
      'utf8',
    );

    const counts = await countConfigs(projectDir);
    assert.equal(counts.claudeMdCount, 5);
    assert.equal(counts.rulesCount, 3);
    assert.equal(counts.mcpCount, 4);
    assert.equal(counts.hooksCount, 2);
  } finally {
    process.env.HOME = originalHome;
    await rm(homeDir, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  }
});

test('countConfigs tolerates rule directory read errors', async () => {
  const homeDir = await mkdtemp(path.join(tmpdir(), 'claude-hud-home-'));
  const originalHome = process.env.HOME;
  process.env.HOME = homeDir;

  const rulesDir = path.join(homeDir, '.claude', 'rules');
  await mkdir(rulesDir, { recursive: true });
  fs.chmodSync(rulesDir, 0);

  try {
    const counts = await countConfigs();
    assert.equal(counts.rulesCount, 0);
  } finally {
    fs.chmodSync(rulesDir, 0o755);
    process.env.HOME = originalHome;
    await rm(homeDir, { recursive: true, force: true });
  }
});
