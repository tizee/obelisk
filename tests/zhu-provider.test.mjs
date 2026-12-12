// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createZhuProvider } from '../packages/core/src/providers/zhu.ts';
import { assembleSessionDetail } from '../packages/core/src/session-detail.ts';
import { persist } from '../packages/core/src/persist.ts';
import { assertHarnessConformance } from './harness-conformance.mjs';
import { makeTempDir } from './temp-dirs.mjs';

const SCHEMA = readFileSync(new URL('../packages/core/src/schema.sql', import.meta.url), 'utf8');
const FIXTURES = new URL('./fixtures/zhu/', import.meta.url);

const SESSION_IDS = {
  compaction: '01a1d000-0000-7000-8000-000000000582',
  title: '01a1f000-0000-7000-8000-000000000645',
  subagent: '01a1c000-0000-7000-8000-000000000581',
  subagentParent: '01a1c000-0000-7000-8000-000000000580',
  toolWrite: '01a0f000-0000-7000-8000-000000000402',
};

function fixture(name) {
  return readFileSync(new URL(name, FIXTURES), 'utf8');
}

function writeFixture(root, name, { sessionId, parentId, date = '2026/11/07' } = {}) {
  const filename = `llms-2026-11-07T12-00-00-${sessionId}.jsonl`;
  const path = parentId === undefined
    ? join(root, date, filename)
    : join(root, 'agents', parentId, filename);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, fixture(name));
  return path;
}

function drain(generator) {
  const values = [];
  let step = generator.next();
  while (!step.done) {
    values.push(step.value);
    step = generator.next();
  }
  return { values, cursor: step.value };
}

function byKind(values, kind) {
  return values.filter((record) => record.kind === kind);
}

function parseOnly(root, options = {}) {
  const provider = createZhuProvider({ rootDir: root });
  const units = provider.discover({ lastCursor: () => null, ...options });
  assert.equal(units.length, 1);
  return { provider, unit: units[0], ...drain(provider.parse(units[0], null)) };
}

test('Zhu root resolution keeps the documented default and rejects relative overrides', () => {
  const home = makeTempDir('obelisk-zhu-home-');
  const defaultRoot = join(home, '.llms', 'sessions');

  assert.deepEqual(createZhuProvider({ homeDir: home }).descriptor, {
    id: 'zhu',
    name: 'Zhu',
    vendor: 'Zhu',
    defaultRoot,
    color: '#ef4444',
  });
  assert.equal(createZhuProvider({ rootDir: '~/custom', homeDir: home }).descriptor.defaultRoot, join(home, 'custom'));
  const relative = createZhuProvider({ rootDir: 'relative-sessions', homeDir: home }).descriptor;
  assert.equal(relative.defaultRoot, defaultRoot);
  assert.equal(relative.requiresExplicitRoot, true);
  assert.match(relative.rootResolutionReason ?? '', /absolute/);
});

test('Zhu reports an unusable root instead of treating it as empty', () => {
  const root = join(makeTempDir('obelisk-zhu-root-file-'), 'sessions');
  writeFileSync(root, 'not a directory');
  const provider = createZhuProvider({ rootDir: root });
  const issues = [];
  const units = provider.discover({
    lastCursor: () => null,
    reportIncompleteInventory(issue) { issues.push(issue); },
  });
  assert.deepEqual(units, []);
  assert.equal(issues[0]?.path, root);
  assert.match(issues[0]?.error ?? '', /ENOTDIR|not a directory/i);
});

test('Zhu treats a missing root as incomplete only when prior sessions exist', () => {
  const root = join(makeTempDir('obelisk-zhu-missing-'), 'absent');
  const provider = createZhuProvider({ rootDir: root });
  const issues = [];
  const context = {
    lastCursor: () => null,
    reportIncompleteInventory(issue) { issues.push(issue); },
  };
  assert.deepEqual(provider.discover(context), []);
  assert.deepEqual(issues, []);
  assert.deepEqual(provider.discover({
    ...context,
    indexedSessions: () => [{ sessionId: 'zhu:prior', jsonlPath: join(root, 'gone.jsonl') }],
  }), []);
  assert.deepEqual(issues, [{ path: root, error: 'Source folder is unavailable' }]);
});

test('Zhu parses compaction, alias, image prompt and usage into the canonical transcript', () => {
  const root = makeTempDir('obelisk-zhu-compaction-');
  const path = writeFixture(root, 'compaction-alias.jsonl', { sessionId: SESSION_IDS.compaction });
  const { provider, unit, values, cursor } = parseOnly(root);

  assertHarnessConformance(values);
  assert.deepEqual(values[0], {
    kind: 'delete-session',
    sessionId: `zhu:${SESSION_IDS.compaction}`,
  });
  assert.match(cursor, /^[^:]+:[^:]+:[^:]+:[^:]+:[^:]+:[^:]+:\d+$/);

  const session = byKind(values, 'session')[0];
  assert.deepEqual(
    (({ id, title, project, source, message_count, countMode, started_at, ended_at }) => ({
      id, title, project, source, message_count, countMode, started_at, ended_at,
    }))(session),
    {
      id: `zhu:${SESSION_IDS.compaction}`,
      title: 'cut demo',
      project: '-work-demo',
      source: 'zhu',
      message_count: 4,
      countMode: 'total',
      started_at: '2026-11-07T12:00:00.000Z',
      ended_at: '2026-11-07T12:00:07.000Z',
    },
  );

  const messages = byKind(values, 'message');
  assert.deepEqual(messages.map((message) => [message.role, message.content_type, message.text]), [
    ['user', 'text', 'before the cut'],
    ['assistant', 'text', 'old answer'],
    ['user', 'text', 'what is in this picture'],
    ['assistant', 'text', 'A small test image.'],
  ]);
  assert.deepEqual(
    [messages.at(-1).input_tokens, messages.at(-1).output_tokens],
    [300, 8],
  );
  assert.deepEqual(byKind(values, 'summary').map((record) => [record.source, record.content]), [
    ['compaction', 'Earlier: one question, one answer.'],
  ]);
  // The compaction replacement message is context, not a fifth transcript row.
  assert.equal(messages.some((message) => message.text?.includes('<summary>')), false);

  const raw = provider.raw({
    source: 'zhu',
    messageUuid: messages[0].uuid,
    session: { id: session.id, jsonl_path: path },
    agentId: null,
    cursor,
  });
  assert.match(raw.text, /"before the cut"/);
  assert.equal(raw.messageText, 'before the cut');

  const direct = assembleSessionDetail(values);
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  persist(db, unit, provider.parse(unit, null));
  const persisted = assembleSessionDetail({
    session: db.prepare('SELECT * FROM sessions').get(),
    messages: db.prepare('SELECT * FROM messages ORDER BY timestamp,uuid').all(),
    toolCalls: db.prepare('SELECT * FROM tool_calls').all(),
    toolResults: db.prepare('SELECT * FROM tool_results').all(),
    summaries: db.prepare('SELECT * FROM summaries').all(),
  });
  assert.deepEqual(persisted, direct);
  db.close();
});

test('Zhu projects tool calls and legacy tool results', () => {
  const root = makeTempDir('obelisk-zhu-tools-');
  writeFixture(root, 'tool-write.jsonl', { sessionId: SESSION_IDS.toolWrite });
  const { unit, values } = parseOnly(root);
  assert.equal(unit.isSubagent, false);
  assertHarnessConformance(values);

  const messages = byKind(values, 'message');
  assert.deepEqual(messages.map((message) => [message.role, message.content_type, message.text]), [
    ['user', 'text', 'write the note'],
    ['assistant', 'tool_use', null],
    ['tool', 'tool_result', messages[2].text],
    ['assistant', 'text', 'Done.'],
  ]);
  assert.match(messages[2].text, /^Overwrote \/work\/demo\/note\.md/);

  const call = byKind(values, 'tool_call')[0];
  assert.equal(call.name, 'Write');
  assert.equal(call.file_path, '/work/demo/note.md');
  assert.match(call.input_json, /"file_path":"\/work\/demo\/note\.md"/);
  const result = byKind(values, 'tool_result')[0];
  assert.equal(result.tool_use_id, call.id);
  assert.equal(result.file_path, '/work/demo/note.md');
  assert.equal(result.is_error, 0);
  assert.equal(result.message_uuid, messages[2].uuid);

  const editRoot = makeTempDir('obelisk-zhu-edit-');
  writeFixture(editRoot, 'tool-edit-legacy.jsonl', { sessionId: '01a1e000-0000-7000-8000-000000000489' });
  const edit = parseOnly(editRoot).values;
  assert.equal(byKind(edit, 'tool_call')[0].file_path, '/work/demo/main.rs');
  assert.equal(byKind(edit, 'tool_result')[0].file_path, '/work/demo/main.rs');
  assert.match(byKind(edit, 'tool_result')[0].content, /Edited \/work\/demo\/main\.rs/);
});

test('Zhu links a subagent session to its parent tool call', () => {
  const root = makeTempDir('obelisk-zhu-subagent-');
  writeFixture(root, 'subagent-child.jsonl', {
    sessionId: SESSION_IDS.subagent,
    parentId: SESSION_IDS.subagentParent,
  });
  const { unit, values } = parseOnly(root);
  assert.equal(unit.isSubagent, true);
  assertHarnessConformance(values);

  const session = byKind(values, 'session')[0];
  assert.equal(session.started_by, 'agent');
  const messages = byKind(values, 'message');
  assert.deepEqual(messages.map((message) => [message.role, message.is_meta, message.harness_kind]), [
    ['user', 1, 'task'],
    ['assistant', 0, undefined],
  ]);
  assert.equal(messages[0].is_sidechain, 1);
  assert.equal(messages[0].visibility, 'hidden');
  assert.equal(messages[0].agent_id, session.id);

  const subagent = byKind(values, 'subagent')[0];
  assert.deepEqual(
    (({ agent_id, session_id, parent_tool_use_id, agent_type, description }) => ({
      agent_id, session_id, parent_tool_use_id, agent_type, description,
    }))(subagent),
    {
      agent_id: `zhu:${SESSION_IDS.subagent}`,
      session_id: `zhu:${SESSION_IDS.subagentParent}`,
      parent_tool_use_id: `zhu:${SESSION_IDS.subagentParent}:call:call_task1`,
      agent_type: 'explore',
      description: 'find the config',
    },
  );
});

test('Zhu resumes an appended log without duplicating earlier messages', () => {
  const root = makeTempDir('obelisk-zhu-incremental-');
  const path = writeFixture(root, 'session-title.jsonl', { sessionId: SESSION_IDS.title });
  const provider = createZhuProvider({ rootDir: root });
  const firstUnit = provider.discover({ lastCursor: () => null })[0];
  const first = drain(provider.parse(firstUnit, null));
  assert.equal(byKind(first.values, 'session')[0].title, 'Flaky relay test');
  assert.equal(byKind(first.values, 'session')[0].message_count, 2);

  writeFileSync(path, [
    '{"timestamp":"2026-11-19T15:00:05Z","type":"title","payload":{"title":"Renamed relay test"}}',
    '{"timestamp":"2026-11-19T15:00:06Z","type":"message","payload":{"role":"user","content":"one more","source":"user"}}',
    '',
  ].join('\n'), { flag: 'a' });

  const secondUnits = provider.discover({ lastCursor: (key) => key === path ? first.cursor : null });
  assert.equal(secondUnits.length, 1);
  const second = drain(provider.parse(secondUnits[0], first.cursor));
  assert.equal(second.values.some((record) => record.kind === 'delete-session'), false);
  assert.deepEqual(byKind(second.values, 'message').map((message) => message.text), ['one more']);
  const session = byKind(second.values, 'session')[0];
  assert.equal(session.title, 'Renamed relay test');
  assert.equal(session.countMode, 'delta');
  assert.equal(session.message_count, 1);

  const ids = new Set([...first.values, ...second.values]
    .filter((record) => record.kind === 'message')
    .map((record) => record.uuid));
  assert.equal(ids.size, 3);
  assert.equal(provider.discover({ lastCursor: (key) => key === path ? second.cursor : null }).length, 0);
});

test('Zhu ignores a torn final line until it is complete', () => {
  const root = makeTempDir('obelisk-zhu-torn-');
  const path = writeFixture(root, 'session-title.jsonl', { sessionId: SESSION_IDS.title });
  const complete = '{"timestamp":"2026-11-19T15:00:05Z","type":"message","payload":{"role":"user","content":"torn message","source":"user"}}';
  writeFileSync(path, complete.slice(0, 40), { flag: 'a' });

  const provider = createZhuProvider({ rootDir: root });
  const firstUnit = provider.discover({ lastCursor: () => null })[0];
  const first = drain(provider.parse(firstUnit, null));
  assert.equal(byKind(first.values, 'message').length, 2);
  assert.equal(byKind(first.values, 'message').some((message) => message.text === 'torn message'), false);

  writeFileSync(path, complete.slice(40) + '\n', { flag: 'a' });
  const secondUnit = provider.discover({ lastCursor: (key) => key === path ? first.cursor : null })[0];
  const second = drain(provider.parse(secondUnit, first.cursor));
  assert.deepEqual(byKind(second.values, 'message').map((message) => message.text), ['torn message']);
});

test('Zhu detects a same-size rewrite and replays the session', () => {
  const root = makeTempDir('obelisk-zhu-rewrite-');
  const path = writeFixture(root, 'session-title.jsonl', { sessionId: SESSION_IDS.title });
  const provider = createZhuProvider({ rootDir: root });
  const firstUnit = provider.discover({ lastCursor: () => null })[0];
  const first = drain(provider.parse(firstUnit, null));
  const before = statSync(path);

  const rewritten = fixture('session-title.jsonl').replace('Flaky relay test', 'Flaky relay TEST');
  assert.equal(rewritten.length, fixture('session-title.jsonl').length);
  writeFileSync(path, rewritten);
  utimesSync(path, before.atime, before.mtime);

  const secondUnits = provider.discover({ lastCursor: (key) => key === path ? first.cursor : null });
  assert.equal(secondUnits.length, 1);
  const second = drain(provider.parse(secondUnits[0], first.cursor));
  assert.equal(second.values.some((record) => record.kind === 'delete-session'), true);
  assert.equal(byKind(second.values, 'session')[0].title, 'Flaky relay TEST');
  assert.equal(byKind(second.values, 'session')[0].countMode, 'total');
});

test('Zhu retracts a deleted session only from a complete inventory', () => {
  const root = makeTempDir('obelisk-zhu-tombstone-');
  const path = writeFixture(root, 'session-title.jsonl', { sessionId: SESSION_IDS.title });
  const provider = createZhuProvider({ rootDir: root });
  const firstUnit = provider.discover({ lastCursor: () => null })[0];
  const first = drain(provider.parse(firstUnit, null));
  rmSync(path);

  const units = provider.discover({
    lastCursor: () => first.cursor,
    indexedSessions: () => [{ sessionId: `zhu:${SESSION_IDS.title}`, jsonlPath: path }],
  });
  assert.equal(units.length, 1);
  assert.deepEqual(units[0].retractSessionIds, [`zhu:${SESSION_IDS.title}`]);
  assert.deepEqual(drain(provider.parse(units[0], first.cursor)).values, []);
});

test('Zhu checkout keeps its messages in the main conversation', () => {
  const root = makeTempDir('obelisk-zhu-checkout-');
  const path = writeFixture(root, 'session-title.jsonl', { sessionId: SESSION_IDS.title });
  const lines = fixture('session-title.jsonl').trimEnd().split('\n').map(JSON.parse);
  Object.assign(lines[0].payload, { kind: 'main', parent_session: SESSION_IDS.subagentParent, fork_point: 1 });
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  const { values } = parseOnly(root);
  assert.deepEqual(byKind(values, 'subagent'), []);
  assert.equal(byKind(values, 'message')[0].is_sidechain, 0);
  assert.equal(byKind(values, 'message')[0].visibility, 'visible');
});

test('Zhu raw expansion returns the full answer and thinking beyond the index limit', () => {
  const root = makeTempDir('obelisk-zhu-full-');
  const path = writeFixture(root, 'session-title.jsonl', { sessionId: SESSION_IDS.title });
  const body = 'a'.repeat(100_000);
  const payload = { role: 'assistant', content: body, reasoning_content: body + '!' };
  writeFileSync(path, JSON.stringify({ type: 'message', payload }) + '\n', { flag: 'a' });
  const { values, provider } = parseOnly(root);
  const messages = byKind(values, 'message').filter((row) => row.text?.startsWith('aaaa'));
  assert.equal(messages.length, 2);
  for (const message of messages) {
    const full = message.content_type === 'thinking' ? payload.reasoning_content : body;
    assert.ok(message.text.length < full.length);
    const raw = provider.raw({ messageUuid: message.uuid, session: { jsonl_path: path } });
    assert.ok(raw.messageText === full);
  }
});
