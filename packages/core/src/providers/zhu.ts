// Copyright (C) 2026 tommy0103 and contributors.
// SPDX-License-Identifier: AGPL-3.0-only

// Zhu session adapter.
//
// Zhu writes an append-only JSONL log at
// `~/.llms/sessions/YYYY/MM/DD/llms-<timestamp>-<uuid>.jsonl`. A subagent log
// nests under `~/.llms/sessions/agents/<parent-uuid>/` with the same filename
// shape. Every line is `{timestamp, type, payload}`; see Zhu's
// `docs/agent/session.md`. A compaction's `payload.messages` is replacement
// context, not transcript, so it is never indexed as new messages.

import { existsSync, readdirSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, normalize, relative, sep } from 'node:path';

import {
  normalizeTranscriptTimestamp,
  projectSlugFromPath,
  readLines,
  trunc,
  truncJson,
} from '../parsing.ts';
import { RetryableSourceReadError } from './source-read-error.ts';
import type {
  Cursor,
  DiscoverContext,
  HarnessKind,
  IndexUnit,
  InventoryIssue,
  MessageRecord,
  MessageVisibility,
  ProviderAdapter,
  RawLookup,
  RawRecord,
  SessionRecord,
  SubagentRecord,
  SummaryRecord,
  ToolCallRecord,
  ToolResultRecord,
  TranscriptRecord,
} from './types.ts';

type JsonRecord = Record<string, any>;

interface ZhuUnitMeta {
  readonly kind: 'session' | 'tombstone';
}

interface ZhuHeader extends JsonRecord {
  id?: string;
  cwd?: string;
  model?: string;
  cli_version?: string;
  timestamp?: string;
  git_branch?: string;
  parent_session?: string;
  alias?: string;
  title?: string;
  kind?: string;
  agent_type?: string;
  child?: JsonRecord;
}

interface ZhuFile {
  readonly path: string;
  readonly signature: string;
  readonly mtimeMs: number;
}

interface CursorParts {
  readonly signature: string;
  readonly size: number;
  readonly ctimeMs: number;
  readonly inode: number;
  readonly device: number;
  readonly birthtimeMs: number;
  readonly lines: number;
}

const SOURCE = 'zhu';
// v1 is the first canonical projection. Bump when ids, role normalization, or
// a visibility decision changes.
const ZHU_CANONICAL_TRANSCRIPT_MARKER = '__zhu_canonical_transcript_v2__';
const SESSION_FILE_RE = /^llms-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const SUMMARY_PREFIX = '__zhu_summary__';
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit']);
const TITLE_LIMIT = 160;

function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asRecord(value: unknown): JsonRecord | null {
  return isRecord(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function expandTilde(pathValue: string, homeDir: string): string {
  if (pathValue === '~') return homeDir;
  if (pathValue.startsWith('~/') || pathValue.startsWith('~\\')) return join(homeDir, pathValue.slice(2));
  return pathValue;
}

function resolveRoot(rootDir: string | undefined, homeDir: string): {
  root: string;
  requiresExplicitRoot: boolean;
  reason?: string;
} {
  const fallback = join(homeDir, '.llms', 'sessions');
  if (rootDir === undefined || rootDir.trim().length === 0) {
    return { root: fallback, requiresExplicitRoot: false };
  }
  const expanded = expandTilde(rootDir.trim(), homeDir);
  if (isAbsolute(expanded)) {
    return { root: normalize(expanded), requiresExplicitRoot: false };
  }
  return {
    root: fallback,
    requiresExplicitRoot: true,
    reason: 'Obelisk Zhu providerRoot must be absolute or start with ~',
  };
}

function rawSessionIdFromPath(path: string): string | null {
  const match = SESSION_FILE_RE.exec(basename(path));
  return match ? match[1]!.toLowerCase() : null;
}

function canonicalSessionId(rawId: string): string {
  return `${SOURCE}:${rawId.toLowerCase()}`;
}

function isSubagentPath(root: string, path: string): boolean {
  const parts = relative(root, path).split(sep);
  return parts.length >= 3 && parts[0] === 'agents';
}

function parentIdFromPath(root: string, path: string): string | null {
  const parts = relative(root, path).split(sep);
  return parts.length >= 3 && parts[0] === 'agents' ? parts[1] ?? null : null;
}

function fileSignature(stat: Stats): string {
  return [
    stat.mtimeMs,
    stat.size,
    stat.ctimeMs,
    stat.ino,
    stat.dev,
    stat.birthtimeMs,
  ].join(':');
}

function cursorParts(cursor: Cursor): CursorParts | null {
  if (cursor === null) return null;
  const parts = cursor.split(':');
  if (parts.length !== 7) return null;
  const size = Number(parts[1]);
  const ctimeMs = Number(parts[2]);
  const inode = Number(parts[3]);
  const device = Number(parts[4]);
  const birthtimeMs = Number(parts[5]);
  const lines = Number(parts[6]);
  if (![size, ctimeMs, inode, device, birthtimeMs, lines].every(Number.isFinite) || lines < 0) return null;
  return {
    signature: parts.slice(0, 6).join(':'),
    size,
    ctimeMs,
    inode,
    device,
    birthtimeMs,
    lines,
  };
}

function resumeSkip(cursor: Cursor, stat: Stats): { skip: number; full: boolean } {
  const parts = cursorParts(cursor);
  if (parts === null) return { skip: 0, full: true };
  const sameFile = parts.inode === stat.ino
    && parts.device === stat.dev
    && parts.birthtimeMs === stat.birthtimeMs;
  // Append-only sources grow. A same-size rewrite (for example `zhu sessions
  // slim`) is not resumable even when the inode survives.
  const resumable = sameFile
    && (stat.size > parts.size || (stat.size === parts.size && parts.ctimeMs === stat.ctimeMs));
  return resumable ? { skip: parts.lines, full: false } : { skip: 0, full: true };
}

function zhuTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  // Legacy logs may hold a naive timestamp; the format reads it as UTC.
  const zoned = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?$/.test(value)
    ? `${value}Z`
    : value;
  return normalizeTranscriptTimestamp(zoned);
}

function collapseLabel(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(' ').slice(0, TITLE_LIMIT);
}

function messageText(payload: JsonRecord): string | null {
  const content = typeof payload.content === 'string' ? payload.content : '';
  const legacyUi = typeof payload.ui_content === 'string' ? payload.ui_content : '';
  // Mirrors Zhu's LegacyMessage projection: without a structured payload, a
  // legacy `ui_content` string wins over `content`.
  const text = payload.payload === undefined || payload.payload === null
    ? (legacyUi.length > 0 ? legacyUi : content)
    : content;
  return text.length > 0 ? text : null;
}

function reasoningText(payload: JsonRecord): string | null {
  const reasoning = typeof payload.reasoning_content === 'string' ? payload.reasoning_content : '';
  return reasoning.length > 0 ? reasoning : null;
}

function localHarnessKind(localType: unknown): HarnessKind {
  const value = typeof localType === 'string' ? localType.toLowerCase() : '';
  switch (value) {
    case 'error':
    case 'failedattempt':
      return 'error';
    case 'slashcommandresult':
      return 'command';
    case 'verification':
      return 'result';
    case 'interrupted':
      return 'interruption';
    case 'info':
      return 'notification';
    default:
      return 'other';
  }
}

function classifyMessage(
  payload: JsonRecord,
  role: string,
  subagent: boolean,
): { isMeta: 0 | 1; harnessKind: HarnessKind | null; visibility: MessageVisibility } {
  const source = str(payload.source);
  if (source === 'compact_digest') {
    return { isMeta: 1, harnessKind: 'compaction', visibility: 'hidden' };
  }
  if (source === 'local') {
    return { isMeta: 1, harnessKind: localHarnessKind(payload.local_type), visibility: 'visible' };
  }
  if (source === 'synthetic') {
    return {
      isMeta: 1,
      harnessKind: role === 'user' && subagent ? 'task' : 'other',
      visibility: 'hidden',
    };
  }
  if (role === 'system') {
    return { isMeta: 1, harnessKind: 'reminder', visibility: 'visible' };
  }
  if (role !== 'user' && role !== 'assistant' && role !== 'tool') {
    return { isMeta: 1, harnessKind: 'other', visibility: 'visible' };
  }
  return { isMeta: 0, harnessKind: null, visibility: 'visible' };
}

function contentKind(payload: JsonRecord, role: string, text: string | null): string {
  if (role === 'tool') return 'tool_result';
  if (text !== null) return 'text';
  if (role === 'assistant' && Array.isArray(payload.tool_calls) && payload.tool_calls.length > 0) return 'tool_use';
  return 'unknown';
}

function usageTokens(payload: JsonRecord): { input: number | null; output: number | null } {
  const usage = asRecord(payload.usage);
  if (usage === null) return { input: null, output: null };
  const input = finiteNumber(usage.input_tokens) ?? 0;
  const cacheRead = finiteNumber(usage.cache_read_input_tokens) ?? 0;
  const cacheCreation = finiteNumber(usage.cache_creation_input_tokens) ?? 0;
  const output = finiteNumber(usage.output_tokens) ?? 0;
  return { input: input + cacheRead + cacheCreation, output };
}

function toolFilePath(name: string, input: unknown): string | null {
  if (!isRecord(input)) return null;
  if (!FILE_TOOLS.has(name) && typeof input.file_path !== 'string') return null;
  return str(input.file_path) ?? str(input.path);
}

interface ZhuToolCall {
  readonly rawId: string;
  readonly canonicalId: string;
  readonly name: string;
  readonly inputJson: string;
  readonly inputValue: JsonRecord | null;
  readonly filePath: string | null;
}

function toolCalls(payload: JsonRecord, sessionId: string, line: number): ZhuToolCall[] {
  if (!Array.isArray(payload.tool_calls)) return [];
  const calls: ZhuToolCall[] = [];
  for (const [index, raw] of payload.tool_calls.entries()) {
    const call = asRecord(raw);
    if (call === null) continue;
    const fn = asRecord(call.function) ?? call;
    const name = str(fn.name) ?? str(call.name);
    if (name === null) continue;
    const rawId = str(call.id) ?? `${line}:${index}`;
    const rawInput = fn.arguments ?? call.arguments;
    let inputJson: string;
    let inputValue: JsonRecord | null;
    if (typeof rawInput === 'string') {
      try {
        inputValue = asRecord(JSON.parse(rawInput));
        inputJson = truncJson(inputValue ?? {}) ?? '{}';
      } catch {
        inputValue = null;
        inputJson = truncJson({ arguments: rawInput }) ?? '{}';
      }
    } else {
      inputValue = asRecord(rawInput);
      inputJson = truncJson(rawInput ?? {}) ?? '{}';
    }
    calls.push({
      rawId,
      canonicalId: `${sessionId}:call:${encodeURIComponent(rawId)}`,
      name,
      inputJson: inputJson.length > 0 ? inputJson : '{}',
      inputValue,
      filePath: toolFilePath(name, inputValue),
    });
  }
  return calls;
}

function toolResultFilePath(payload: JsonRecord): string | null {
  const detail = asRecord(payload.payload);
  const edits = detail !== null && Array.isArray(detail.edits) ? detail.edits : [];
  for (const edit of edits) {
    const path = isRecord(edit) ? str(edit.file_path) : null;
    if (path !== null) return path;
  }
  return detail !== null ? str(detail.file_path) : null;
}

function toolResultIsError(payload: JsonRecord): 0 | 1 {
  if (payload.is_denied === true) return 1;
  const detail = asRecord(payload.payload);
  if (detail !== null && detail.is_error === true) return 1;
  const exitCode = finiteNumber(payload.exit_code) ?? (detail !== null ? finiteNumber(detail.exit_code) : null);
  return exitCode !== null && exitCode !== 0 ? 1 : 0;
}

function messageUuid(sessionId: string, line: number, suffix: 'msg' | 'thinking'): string {
  return `${sessionId}:m:${String(line).padStart(6, '0')}:${suffix}`;
}

function summaryId(sessionId: string, line: number): string {
  return `${sessionId}:${SUMMARY_PREFIX}:${String(line).padStart(6, '0')}`;
}

function listSessionFiles(
  root: string,
  report: (issue: InventoryIssue) => void,
): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && dir !== root) return;
      report({
        path: dir,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile() && SESSION_FILE_RE.test(entry.name)) {
        files.push(path);
      }
    }
  };
  walk(root);
  return files;
}

function changedPathMatches(root: string, path: string, changedPaths: readonly string[]): boolean {
  for (const changed of changedPaths) {
    const absolute = normalize(isAbsolute(changed) ? changed : join(root, changed));
    if (path === absolute) return true;
    if (path.startsWith(absolute.endsWith(sep) ? absolute : absolute + sep)) return true;
  }
  return false;
}

function projectedTextFromLine(record: JsonRecord, suffix: string | null): string | null {
  const payload = asRecord(record.payload);
  if (payload === null) return null;
  if (suffix === 'thinking') return reasoningText(payload);
  return messageText(payload);
}

export function createZhuProvider({
  rootDir,
  homeDir = homedir(),
}: {
  rootDir?: string;
  homeDir?: string;
} = {}): ProviderAdapter {
  const resolution = resolveRoot(rootDir, homeDir);
  const root = resolution.root;

  return {
    name: SOURCE,
    descriptor: {
      id: SOURCE,
      name: 'Zhu',
      vendor: 'Zhu',
      defaultRoot: root,
      color: '#ef4444',
      ...(resolution.requiresExplicitRoot ? { requiresExplicitRoot: true } : {}),
      ...(resolution.reason !== undefined ? { rootResolutionReason: resolution.reason } : {}),
    },
    indexVersionMarker: ZHU_CANONICAL_TRANSCRIPT_MARKER,
    sessionUnitKey: ({ jsonlPath }) => jsonlPath,
    watchTargets: (configuredRoot) => [{ kind: 'tree', path: configuredRoot }],

    discover(ctx: DiscoverContext): IndexUnit[] {
      const indexedSessions = ctx.indexedSessions?.() ?? [];
      if (!existsSync(root)) {
        if (indexedSessions.length > 0) {
          ctx.reportIncompleteInventory?.({ path: root, error: 'Source folder is unavailable' });
        }
        return [];
      }

      let inventoryComplete = true;
      const report = (issue: InventoryIssue): void => {
        inventoryComplete = false;
        ctx.reportIncompleteInventory?.(issue);
      };
      const paths = listSessionFiles(root, report);
      const bySession = new Map<string, ZhuFile[]>();
      for (const path of paths) {
        const rawId = rawSessionIdFromPath(path);
        if (rawId === null) continue;
        let stat: Stats;
        try {
          stat = statSync(path);
        } catch (error) {
          report({
            path,
            error: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        const entry: ZhuFile = {
          path,
          signature: fileSignature(stat),
          mtimeMs: stat.mtimeMs,
        };
        const entries = bySession.get(rawId) ?? [];
        entries.push(entry);
        bySession.set(rawId, entries);
      }

      const units: IndexUnit[] = [];
      const liveSessionIds = new Set<string>();
      for (const [rawId, entries] of bySession) {
        const sessionId = canonicalSessionId(rawId);
        liveSessionIds.add(sessionId);
        if (entries.length > 1) {
          inventoryComplete = false;
          ctx.reportIncompleteInventory?.({
            path: entries[0]!.path,
            error: `Multiple Zhu session files share identity ${sessionId}`,
          });
        }
        entries.sort((left, right) => right.mtimeMs - left.mtimeMs);
        const file = entries[0]!;
        if (ctx.changedPaths !== undefined && !changedPathMatches(root, file.path, ctx.changedPaths)) {
          continue;
        }
        const cursor = ctx.lastCursor(file.path);
        const parts = cursorParts(cursor);
        if (!ctx.force && parts !== null && parts.signature === file.signature) continue;
        units.push({
          key: file.path,
          sessionId,
          isSubagent: isSubagentPath(root, file.path),
          meta: { kind: 'session' } satisfies ZhuUnitMeta,
        });
      }

      if (inventoryComplete && ctx.indexedSessions !== undefined) {
        for (const indexed of indexedSessions) {
          if (indexed.jsonlPath.length === 0) continue;
          if (existsSync(indexed.jsonlPath)) continue;
          // A moved file keeps its identity; do not retract it through a
          // tombstone for the abandoned path.
          if (liveSessionIds.has(indexed.sessionId)) continue;
          if (ctx.changedPaths !== undefined
            && !changedPathMatches(root, indexed.jsonlPath, ctx.changedPaths)) continue;
          units.push({
            key: indexed.jsonlPath,
            sessionId: indexed.sessionId,
            retractSessionIds: [indexed.sessionId],
            meta: { kind: 'tombstone' } satisfies ZhuUnitMeta,
          });
        }
      }
      return units;
    },

    *parse(unit: IndexUnit, cursor: Cursor): Generator<TranscriptRecord, Cursor> {
      const meta = unit.meta as ZhuUnitMeta | undefined;
      if (meta?.kind === 'tombstone') return null;

      const before = statSync(unit.key);
      const beforeSignature = fileSignature(before);
      const { skip, full } = resumeSkip(cursor, before);
      const records: TranscriptRecord[] = [];
      if (full) records.push({ kind: 'delete-session', sessionId: unit.sessionId });

      const headerState: { value: ZhuHeader | null } = { value: null };
      let alias: string | null = null;
      let title: string | null = null;
      let firstPrompt: string | null = null;
      let startedAt: string | null = null;
      let endedAt: string | null = null;
      let gitBranch: string | null = null;
      let messageCount = 0;
      let usageInput = 0;
      let usageOutput = 0;
      let usageSeen = false;
      let lineNumber = 0;
      let cursorLines = 0;
      const toolFiles = new Map<string, string | null>();

      readLines(unit.key, (line, terminated) => {
        lineNumber++;
        let parsed: JsonRecord;
        try {
          const value: unknown = JSON.parse(line);
          if (!isRecord(value)) {
            if (terminated) cursorLines = lineNumber;
            return;
          }
          parsed = value;
        } catch {
          if (terminated) cursorLines = lineNumber;
          return;
        }
        // The last line may be cut mid-write; re-read it once newline-complete.
        if (!terminated) return;
        cursorLines = lineNumber;

        const eventType = str(parsed.type);
        const payload = asRecord(parsed.payload);
        const timestamp = zhuTimestamp(parsed.timestamp);
        if (timestamp !== null) {
          if (startedAt === null || timestamp < startedAt) startedAt = timestamp;
          if (endedAt === null || timestamp > endedAt) endedAt = timestamp;
        }

        if (eventType === 'session_meta' && payload !== null) {
          headerState.value = payload as ZhuHeader;
          const metaTimestamp = zhuTimestamp(payload.timestamp);
          if (metaTimestamp !== null && (startedAt === null || metaTimestamp < startedAt)) {
            startedAt = metaTimestamp;
          }
          const branch = str(payload.git_branch);
          if (branch !== null) gitBranch = branch;
          return;
        }

        if (eventType === 'alias' && payload !== null) {
          const next = str(payload.alias);
          if (next !== null) alias = next;
          return;
        }

        if (eventType === 'title' && payload !== null) {
          const next = str(payload.title);
          if (next !== null) title = next;
          return;
        }

        if (eventType === 'worktree' && payload !== null) {
          const worktree = asRecord(payload.worktree);
          const branch = worktree !== null ? str(worktree.branch) : null;
          if (branch !== null) gitBranch = branch;
          return;
        }

        if (eventType === 'compaction' && payload !== null) {
          if (lineNumber <= skip) return;
          const summary = str(payload.summary);
          if (summary === null) return;
          records.push({
            kind: 'summary',
            id: summaryId(unit.sessionId, lineNumber),
            session_id: unit.sessionId,
            timestamp,
            source: 'compaction',
            content: trunc(summary),
            visibility: 'visible',
          } satisfies SummaryRecord);
          return;
        }

        if (eventType !== 'message' || payload === null) return;

        const role = str(payload.role);
        if (role === null) return;
        const text: string | null = trunc(messageText(payload));
        if (role === 'user' && text !== null
          && str(payload.source) !== 'synthetic'
          && str(payload.source) !== 'local'
          && str(payload.source) !== 'compact_digest') {
          firstPrompt ??= text;
        }

        const calls = role === 'assistant' ? toolCalls(payload, unit.sessionId, lineNumber) : [];
        for (const call of calls) toolFiles.set(call.rawId, call.filePath);

        const subagent = unit.isSubagent === true || headerState.value?.kind === 'subagent';
        if (role === 'assistant') {
          const usage = usageTokens(payload);
          if (usage.input !== null || usage.output !== null) {
            usageSeen = true;
            usageInput += usage.input ?? 0;
            usageOutput += usage.output ?? 0;
          }
        }
        if (lineNumber <= skip) return;

        const classification = classifyMessage(payload, role, subagent);
        const usage = role === 'assistant' ? usageTokens(payload) : { input: null, output: null };
        const cwd = headerState.value !== null ? str(headerState.value.cwd) : null;
        const model = role === 'assistant' ? str(payload.origin_model) : null;
        const agentId = subagent ? unit.sessionId : null;
        const isSidechain = subagent ? 1 : 0;
        const uuid = messageUuid(unit.sessionId, lineNumber, 'msg');
        const contentType = contentKind(payload, role, text);
        records.push({
          kind: 'message',
          uuid,
          session_id: unit.sessionId,
          type: role,
          parent_uuid: null,
          timestamp,
          role,
          text,
          content_type: contentType,
          is_meta: classification.isMeta,
          ...(classification.harnessKind !== null ? { harness_kind: classification.harnessKind } : {}),
          visibility: classification.visibility,
          model,
          is_sidechain: isSidechain,
          agent_id: agentId,
          input_tokens: usage.input,
          output_tokens: usage.output,
          cwd,
          skill: null,
          source: SOURCE,
        } satisfies MessageRecord);
        messageCount += 1;

        const reasoning: string | null = trunc(reasoningText(payload));
        if (role === 'assistant' && reasoning !== null) {
          records.push({
            kind: 'message',
            uuid: messageUuid(unit.sessionId, lineNumber, 'thinking'),
            session_id: unit.sessionId,
            type: role,
            parent_uuid: null,
            timestamp,
            role,
            text: reasoning,
            content_type: 'thinking',
            is_meta: 0,
            visibility: 'visible',
            model,
            is_sidechain: isSidechain,
            agent_id: agentId,
            input_tokens: null,
            output_tokens: null,
            cwd,
            skill: null,
            source: SOURCE,
          } satisfies MessageRecord);
          messageCount += 1;
        }

        for (const call of calls) {
          records.push({
            kind: 'tool_call',
            id: call.canonicalId,
            message_uuid: uuid,
            session_id: unit.sessionId,
            name: call.name,
            presentation: call.name === 'Skill' ? 'skill' : 'default',
            input_json: call.inputJson,
            file_path: call.filePath,
          } satisfies ToolCallRecord);
        }

        if (role === 'tool') {
          const rawCallId = str(payload.tool_call_id);
          if (rawCallId !== null) {
            records.push({
              kind: 'tool_result',
              tool_use_id: `${unit.sessionId}:call:${encodeURIComponent(rawCallId)}`,
              message_uuid: uuid,
              session_id: unit.sessionId,
              content: trunc(text ?? ''),
              file_path: toolResultFilePath(payload) ?? toolFiles.get(rawCallId) ?? null,
              is_error: toolResultIsError(payload),
            } satisfies ToolResultRecord);
          }
        }
      });

      const after = statSync(unit.key);
      if (fileSignature(after) !== beforeSignature) {
        throw new RetryableSourceReadError(unit.key, 'Zhu session changed while it was being read');
      }

      const header = headerState.value;
      const subagent = unit.isSubagent === true || header?.kind === 'subagent';
      if (subagent && header !== null) {
        const parentRaw = str(header.parent_session) ?? parentIdFromPath(root, unit.key);
        if (parentRaw !== null) {
          const child = asRecord(header.child);
          const parentToolRaw = child !== null ? str(child.parent_tool_call_id) : null;
          const started = startedAt !== null ? Date.parse(startedAt) : NaN;
          const ended = endedAt !== null ? Date.parse(endedAt) : NaN;
          records.push({
            kind: 'subagent',
            agent_id: unit.sessionId,
            session_id: canonicalSessionId(parentRaw),
            parent_tool_use_id: parentToolRaw !== null
              ? `${canonicalSessionId(parentRaw)}:call:${encodeURIComponent(parentToolRaw)}`
              : null,
            agent_type: str(header.agent_type),
            description: child !== null ? str(child.description) : null,
            duration_ms: Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, ended - started) : null,
            total_tokens: usageSeen ? usageInput + usageOutput : null,
          } satisfies SubagentRecord);
        }
      }

      const headerAlias = header !== null ? str(header.alias) : null;
      const headerTitle = header !== null ? str(header.title) : null;
      const effectiveAlias = alias ?? headerAlias;
      const effectiveTitle = title ?? headerTitle;
      const label = effectiveAlias ?? effectiveTitle ?? (firstPrompt !== null ? collapseLabel(firstPrompt) : null);
      const cwd = header !== null ? str(header.cwd) : null;
      records.push({
        kind: 'session',
        id: unit.sessionId,
        title: label,
        project: cwd !== null ? projectSlugFromPath(cwd) : null,
        started_at: startedAt,
        ended_at: endedAt,
        git_branch: gitBranch ?? (header !== null ? str(header.git_branch) : null),
        version: header !== null ? str(header.cli_version) : null,
        message_count: messageCount,
        countMode: full ? 'total' : 'delta',
        jsonl_path: unit.key,
        source: SOURCE,
        started_by: subagent ? 'agent' : null,
      } satisfies SessionRecord);

      for (const record of records) yield record;
      return `${beforeSignature}:${cursorLines}`;
    },

    raw(input: RawLookup): RawRecord | null {
      const path = typeof input.session?.jsonl_path === 'string' ? input.session.jsonl_path : null;
      if (path === null) return null;
      const match = /:m:(\d{6}):(msg|thinking)$/.exec(input.messageUuid);
      if (match === null) return null;
      const target = Number(match[1]);
      const suffix = match[2] ?? null;
      let result: RawRecord | null = null;
      let lineNumber = 0;
      readLines(path, (line, terminated) => {
        if (!terminated) return;
        lineNumber++;
        if (lineNumber !== target) return;
        let projectedText: string | null = null;
        try {
          const record: unknown = JSON.parse(line);
          if (isRecord(record)) projectedText = projectedTextFromLine(record, suffix);
        } catch {
          // A torn source line has no projected text.
        }
        result = {
          text: line,
          totalLength: line.length,
          offset: 0,
          limit: line.length,
          hasMore: false,
          messageText: projectedText,
        };
        return false;
      });
      return result;
    },
  };
}
