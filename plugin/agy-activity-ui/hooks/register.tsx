import type { IconName, Json, Register, RenderCatalogElement, RenderNode, ToolGroupCall } from '@minimax/mcode-plugin-extension';
import { Box, Button, Code, Spinner, Tag, Text } from '@minimax/mcode-plugin-extension/ui';
import { state } from './state';

export { state };

type InputRecord = Record<string, Json>;

const MAX_STATE_KEYS = 40;
const MAX_DETAIL_CHARS = 4500;

interface NormalizedCall {
  toolCallId: string;
  tool: string;
  server?: string;
  input: Json;
  isRunning: boolean;
  isErrored: boolean;
  isInterrupted: boolean;
  output?: Json;
}

function asRecord(value: Json | undefined): InputRecord | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as InputRecord;
}

function readStr(rec: InputRecord | undefined, ...keys: string[]): string {
  if (!rec) return '';
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function readNum(rec: InputRecord | undefined, key: string): number | null {
  if (!rec) return null;
  const val = rec[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function compact(text: string, maxLen = 110): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

function basename(filePath: string): string {
  const clean = filePath.replace(/[\\/]+$/, '');
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function toolCategory(toolName: string): string {
  const lower = toolName.trim().toLowerCase();
  const parts = lower.split('__');
  return parts.length >= 3 ? parts.slice(2).join('__') : lower;
}

function categoryIcon(category: string, origTool: string, isErrored: boolean): IconName {
  if (isErrored) return 'error';
  switch (category) {
    case 'read':
      return 'file';
    case 'execute':
      return 'terminal';
    case 'edit':
      return 'edit';
    case 'search':
      return 'search';
    case 'web':
      return origTool.toLowerCase().includes('search') ? 'search' : 'link';
    case 'agent':
      return 'user';
    default:
      return 'code';
  }
}

function inferCodeLanguage(filePath: string, content: string): string {
  if (/^(?:--- |\+\+\+ |@@ -\d+)/m.test(content)) return 'diff';
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript';
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs') || lower.endsWith('.jsx')) return 'javascript';
  if (lower.endsWith('.py')) return 'python';
  if (lower.endsWith('.go')) return 'go';
  if (lower.endsWith('.rs')) return 'rust';
  if (lower.endsWith('.json')) return 'json';
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'yaml';
  if (lower.endsWith('.md')) return 'markdown';
  if (lower.endsWith('.sh') || lower.endsWith('.zsh') || lower.endsWith('.bash')) return 'bash';
  if (lower.endsWith('.css') || lower.endsWith('.scss')) return 'css';
  if (lower.endsWith('.html')) return 'html';
  if (lower.endsWith('.sql')) return 'sql';
  return 'text';
}

function stripSystemReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/gi, '').trim();
}

function extractOutputText(output: Json | undefined): string {
  if (output === undefined || output === null) return '';
  if (typeof output === 'string') return stripSystemReminders(output);
  const rec = asRecord(output);
  if (rec) {
    if (typeof rec.text === 'string') return stripSystemReminders(rec.text);
    if (Array.isArray(rec.content)) {
      const texts: string[] = [];
      for (const item of rec.content) {
        const block = asRecord(item);
        if (block && block.type === 'text' && typeof block.text === 'string') {
          const cleaned = stripSystemReminders(block.text);
          if (cleaned) texts.push(cleaned);
        }
      }
      if (texts.length) return texts.join('\n').trim();
    }
    if (typeof rec.error === 'string') return stripSystemReminders(rec.error);
  }
  try {
    return stripSystemReminders(JSON.stringify(output, null, 2));
  } catch {
    return '';
  }
}

function extractExitCodeFromOutput(outputText: string): number | null {
  const m = /(?:Command exited with code|Exit code:)\s*(-?\d+)/i.exec(outputText);
  return m ? Number(m[1]) : null;
}

function formatLineRange(startLine: number | null, endLine: number | null): string {
  if (!startLine) return '';
  if (endLine && endLine !== startLine) return `（${startLine}–${endLine}）`;
  return `（${startLine}）`;
}

function toggleKey(map: Record<string, boolean>, id: string): Record<string, boolean> {
  const next: Record<string, boolean> = { ...map };
  if (next[id]) {
    delete next[id];
  } else if (category === 'agent') {
    const meta = [roleVal, origTool].filter(Boolean).join(' · ');
    if (meta) {
      body.push(Text({ size: 'xs', tone: 'secondary', children: meta }));
    }
    if (stepsPreview) {
      body.push(Code({ source: stepsPreview, language: 'markdown', wrap: true }));
    }
    if (clippedOut) {
      body.push(Code({ source: clippedOut, language: 'text', wrap: true }));
    } else if (call.isRunning) {
      body.push(Text({ size: 'xs', tone: 'tertiary', children: '正在执行中…' }));
    } else if (!stepsPreview && isTrivialDone) {
      body.push(Text({ size: 'xs', tone: 'tertiary', children: '已完成（无额外返回内容）' }));
    }
  } else {
    next[id] = true;
    const keys = Object.keys(next);
    if (keys.length > MAX_STATE_KEYS) {
      delete next[keys[0]];
    }
  }
  return next;
}

function formatRowHeadline(call: NormalizedCall): {
  category: string;
  label: string;
  added: number | null;
  removed: number | null;
  model: string;
  exitCode: number | null;
} {
  const rec = asRecord(call.input);
  const category = toolCategory(call.tool);
  const pathVal = readStr(rec, 'path');
  const cmdVal = readStr(rec, 'command');
  const patternVal = readStr(rec, 'pattern');
  const urlVal = readStr(rec, 'url');
  const roleVal = readStr(rec, 'role');
  const modelVal = readStr(rec, 'model');
  const summaryVal = readStr(rec, 'summary', 'title');
  const origTool = readStr(rec, 'tool_name');
  const startLine = readNum(rec, 'start_line');
  const endLine = readNum(rec, 'end_line');
  const added = readNum(rec, 'added');
  const removed = readNum(rec, 'removed');

  const phase = call.isInterrupted
    ? 'interrupted'
    : call.isErrored
      ? 'error'
      : call.isRunning
        ? 'running'
        : 'done';

  let verb = '';
  let target = '';

  switch (category) {
    case 'read':
      verb =
        phase === 'running'
          ? '正在读取文件'
          : phase === 'error'
            ? '读取文件（失败）'
            : phase === 'interrupted'
              ? '读取文件（已中止）'
              : '已读取文件';
      target = (pathVal ? basename(pathVal) : summaryVal) + formatLineRange(startLine, endLine);
      break;
    case 'execute':
      verb =
        phase === 'running'
          ? '正在执行'
          : phase === 'error'
            ? '终端（失败）'
            : phase === 'interrupted'
              ? '终端（已中止）'
              : '已执行';
      target = cmdVal || summaryVal;
      break;
    case 'edit':
      verb =
        phase === 'running'
          ? '正在编辑文件'
          : phase === 'error'
            ? '编辑文件（失败）'
            : phase === 'interrupted'
              ? '编辑文件（已中止）'
              : '已编辑文件';
      target = pathVal || summaryVal;
      break;
    case 'search':
      verb =
        phase === 'running'
          ? '正在搜索'
          : phase === 'error'
            ? '搜索（失败）'
            : phase === 'interrupted'
              ? '搜索（已中止）'
              : '已搜索';
      target = patternVal || summaryVal || pathVal;
      break;
    case 'web': {
      const isWebSearch = origTool.toLowerCase().includes('search');
      verb = isWebSearch
        ? phase === 'running'
          ? '正在搜索网页'
          : phase === 'error'
            ? '搜索网页（失败）'
            : phase === 'interrupted'
              ? '搜索网页（已中止）'
              : '已搜索网页'
        : phase === 'running'
          ? '正在读取网页'
          : phase === 'error'
            ? '读取网页（失败）'
            : phase === 'interrupted'
              ? '读取网页（已中止）'
              : '已读取网页';
      target = patternVal || urlVal || summaryVal;
      break;
    }
    case 'agent':
      verb =
        phase === 'running'
          ? '正在委派代理'
          : phase === 'error'
            ? '委派代理（失败）'
            : phase === 'interrupted'
              ? '委派代理（已中止）'
              : '已完成代理';
      target = roleVal || summaryVal || origTool;
      break;
    default:
      verb =
        phase === 'running'
          ? '正在调用工具'
          : phase === 'error'
            ? '工具调用（失败）'
            : phase === 'interrupted'
              ? '工具调用（已中止）'
              : '已调用工具';
      target = summaryVal || origTool || category;
      break;
  }

  const outText = call.isErrored ? extractOutputText(call.output) : '';
  const exitCode = category === 'execute' && call.isErrored ? extractExitCodeFromOutput(outText) : null;
  const cleanTarget = compact(target, 105);
  return {
    category,
    label: cleanTarget ? `${verb} ${cleanTarget}` : verb,
    added,
    removed,
    model: modelVal,
    exitCode,
  };
}

function renderDetailPanel(call: NormalizedCall, category: string): RenderCatalogElement {
  const rec = asRecord(call.input);
  const pathVal = readStr(rec, 'path');
  const cmdVal = readStr(rec, 'command');
  const toolSummary = readStr(rec, 'tool_summary');
  const patternVal = readStr(rec, 'pattern');
  const urlVal = readStr(rec, 'url');
  const origTool = readStr(rec, 'tool_name');
  const roleVal = readStr(rec, 'role');
  const stepsPreview = readStr(rec, 'steps_preview');
  const startLine = readNum(rec, 'start_line');
  const endLine = readNum(rec, 'end_line');

  const rawOut = extractOutputText(call.output);
  const isTrivialDone = !call.isErrored && (rawOut === '' || rawOut === 'Completed.');
  const clippedOut =
    isTrivialDone
      ? ''
      : rawOut.length > MAX_DETAIL_CHARS
        ? `${rawOut.slice(0, MAX_DETAIL_CHARS)}\n…（已截断，完整输出 ${rawOut.length} 字符）`
        : rawOut;

  const body: RenderNode[] = [];

  if (category === 'execute') {
    if (toolSummary) {
      body.push(Text({ size: 'xs', tone: 'secondary', children: toolSummary }));
    }
    if (cmdVal) {
      body.push(Code({ source: `$ ${cmdVal}`, language: 'bash', wrap: true }));
    }
    if (clippedOut) {
      body.push(Code({ source: clippedOut, language: 'text', wrap: true }));
    } else if (call.isRunning) {
      body.push(Text({ size: 'xs', tone: 'tertiary', children: '命令正在执行中…' }));
    }
  } else if (category === 'read') {
    if (pathVal) {
      body.push(
        Text({
          size: 'xs',
          tone: 'secondary',
          mono: true,
          children: `${pathVal}${formatLineRange(startLine, endLine)}`,
        }),
      );
    }
    if (clippedOut) {
      body.push(Code({ source: clippedOut, language: inferCodeLanguage(pathVal, clippedOut), wrap: false }));
    } else if (call.isRunning) {
      body.push(Text({ size: 'xs', tone: 'tertiary', children: '正在读取文件…' }));
    }
  } else if (category === 'edit') {
    if (pathVal) {
      body.push(Text({ size: 'xs', tone: 'secondary', mono: true, children: pathVal }));
    }
    if (clippedOut) {
      body.push(Code({ source: clippedOut, language: inferCodeLanguage(pathVal, clippedOut), wrap: true }));
    } else if (call.isRunning) {
      body.push(Text({ size: 'xs', tone: 'tertiary', children: '正在写入改动…' }));
    }
  } else if (category === 'agent') {
    const meta = [roleVal, origTool].filter(Boolean).join(' · ');
    if (meta) {
      body.push(Text({ size: 'xs', tone: 'secondary', children: meta }));
    }
    if (stepsPreview) {
      body.push(Code({ source: stepsPreview, language: 'markdown', wrap: true }));
    }
    if (clippedOut) {
      body.push(Code({ source: clippedOut, language: 'text', wrap: true }));
    } else if (call.isRunning) {
      body.push(Text({ size: 'xs', tone: 'tertiary', children: '正在执行中…' }));
    } else if (!stepsPreview && isTrivialDone) {
      body.push(Text({ size: 'xs', tone: 'tertiary', children: '已完成（无额外返回内容）' }));
    }
  } else {
    const meta = [origTool, patternVal || urlVal || pathVal].filter(Boolean).join(' · ');
    if (meta) {
      body.push(Text({ size: 'xs', tone: 'secondary', children: meta }));
    }
    if (clippedOut) {
      body.push(Code({ source: clippedOut, language: 'text', wrap: true }));
    } else if (call.isRunning) {
      body.push(Text({ size: 'xs', tone: 'tertiary', children: '正在执行中…' }));
    } else if (isTrivialDone) {
      body.push(Text({ size: 'xs', tone: 'tertiary', children: '已完成（无额外返回内容）' }));
    }
  }

  return Box({
    key: `detail-${call.toolCallId}`,
    direction: 'column',
    gap: '1.5',
    padding: '2',
    background: 'secondary',
    border: true,
    radius: 'md',
    children: body,
  });
}

function renderAgyToolRow(
  call: NormalizedCall,
  isExpanded: boolean,
  actions: { onPress: () => Promise<void> | void },
): RenderCatalogElement {
  const { category, label, added, removed, model, exitCode } = formatRowHeadline(call);
  const rowChildren: RenderNode[] = [];

  if (call.isRunning) {
    rowChildren.push(Spinner({ key: `spin-${call.toolCallId}` }));
  }

  const rec = asRecord(call.input);
  const origTool = readStr(rec, 'tool_name');

  rowChildren.push(
    Button({
      key: `btn-${call.toolCallId}`,
      variant: 'plain',
      size: 'sm',
      icon: categoryIcon(category, origTool, call.isErrored),
      label,
      onPress: actions.onPress,
    }),
  );

  if (category === 'edit' && added !== null && added > 0) {
    rowChildren.push(Tag({ key: `add-${call.toolCallId}`, label: `+${added}`, tone: 'success' }));
  }
  if (category === 'edit' && removed !== null && removed > 0) {
    rowChildren.push(Tag({ key: `del-${call.toolCallId}`, label: `-${removed}`, tone: 'danger' }));
  }
  if (category === 'agent' && model) {
    rowChildren.push(Tag({ key: `model-${call.toolCallId}`, label: model }));
  }
  if (call.isErrored) {
    rowChildren.push(
      Tag({
        key: `err-${call.toolCallId}`,
        label: exitCode !== null ? `exit ${exitCode}` : '失败',
        tone: 'danger',
      }),
    );
  } else if (call.isInterrupted) {
    rowChildren.push(Tag({ key: `int-${call.toolCallId}`, label: '已中止', tone: 'warning' }));
  }

  const row = Box({
    key: `row-${call.toolCallId}`,
    direction: 'row',
    align: 'center',
    gap: '1.5',
    wrap: true,
    paddingY: isExpanded ? undefined : '1',
    children: rowChildren,
  });

  if (!isExpanded) {
    return row;
  }

  return Box({
    key: `wrap-${call.toolCallId}`,
    direction: 'column',
    gap: '1',
    paddingY: '1',
    children: [row, renderDetailPanel(call, category)],
  });
}

function summarizeGroupCalls(calls: readonly ToolGroupCall[]): {
  summaryText: string;
  errorCount: number;
  runningCount: number;
} {
  const readFiles = new Set<string>();
  const editFiles = new Set<string>();
  let executeCount = 0;
  let searchCount = 0;
  let webCount = 0;
  let agentCount = 0;
  let otherCount = 0;
  let errorCount = 0;
  let runningCount = 0;

  for (const call of calls) {
    if (call.isErrored) errorCount += 1;
    if (call.isRunning) runningCount += 1;
    const cat = toolCategory(call.tool);
    const rec = asRecord(call.input);
    const targetPath = readStr(rec, 'path') || readStr(rec, 'summary') || call.toolCallId;
    switch (cat) {
      case 'read':
        readFiles.add(targetPath);
        break;
      case 'edit':
        editFiles.add(targetPath);
        break;
      case 'execute':
        executeCount += 1;
        break;
      case 'search':
        searchCount += 1;
        break;
      case 'web':
        webCount += 1;
        break;
      case 'agent':
        agentCount += 1;
        break;
      default:
        otherCount += 1;
        break;
    }
  }

  const parts: string[] = [];
  if (editFiles.size > 0) parts.push(`编辑 ${editFiles.size} 个文件`);
  if (readFiles.size > 0) parts.push(`查看 ${readFiles.size} 个文件`);
  if (executeCount > 0) parts.push(`执行 ${executeCount} 条命令`);
  if (searchCount > 0) parts.push(`搜索 ${searchCount} 次`);
  if (webCount > 0) parts.push(`检索网页 ${webCount} 次`);
  if (agentCount > 0) parts.push(`委派代理 ${agentCount} 次`);
  if (otherCount > 0) parts.push(`使用 ${otherCount} 个工具`);

  return {
    summaryText: parts.length ? parts.join('，') : `执行 ${calls.length} 项操作`,
    errorCount,
    runningCount,
  };
}

export const register: Register = (on) => {
  on('ui.render', { site: 'tool-use', server: 'agy' }, (ctx, e) => {
    const expandedMap = ctx.state.get('expandedCalls');
    const isExpanded = Boolean(expandedMap[e.props.toolCallId]);
    return renderAgyToolRow(e.props, isExpanded, {
      onPress: async () => {
        const current = ctx.state.get('expandedCalls');
        await ctx.state.set('expandedCalls', toggleKey(current, e.props.toolCallId));
      },
    });
  });

  on('ui.render', { site: 'tool-group' }, async (ctx, e, next) => {
    const { calls, isActive, isExpanded, isCallsOnly } = e.props;
    if (!calls.length || !calls.every((c) => c.server === 'agy')) {
      return next();
    }

    const { summaryText, errorCount } = summarizeGroupCalls(calls);

    if (!isCallsOnly) {
      const hostNode = await next();
      if (isExpanded) return hostNode;
      const metaChildren: RenderNode[] = [
        Text({ size: 'xs', tone: 'secondary', children: summaryText }),
      ];
      if (errorCount > 0) {
        metaChildren.push(Tag({ key: 'mixed-err', label: `${errorCount} 项失败`, tone: 'danger' }));
      }
      return Box({
        direction: 'column',
        gap: '1',
        children: [
          hostNode,
          Box({
            key: 'mixed-summary',
            direction: 'row',
            align: 'center',
            gap: '1.5',
            children: metaChildren,
          }),
        ],
      });
    }

    const groupKey = calls[0].toolCallId;
    const expandedGroups = ctx.state.get('expandedGroups');
    const isOpen = isActive || Boolean(expandedGroups[groupKey]);
    const expandedCalls = ctx.state.get('expandedCalls');

    const headerChildren: RenderNode[] = [];
    if (isActive) {
      headerChildren.push(Spinner({ key: `gspin-${groupKey}` }));
    }
    headerChildren.push(
      Button({
        key: `gtoggle-${groupKey}`,
        variant: 'plain',
        size: 'sm',
        icon: isOpen ? 'chevron-down' : 'chevron-right',
        label: summaryText,
        onPress: async () => {
          const cur = ctx.state.get('expandedGroups');
          await ctx.state.set('expandedGroups', toggleKey(cur, groupKey));
        },
      }),
    );
    if (errorCount > 0) {
      headerChildren.push(Tag({ key: `gerr-${groupKey}`, label: `${errorCount} 项失败`, tone: 'danger' }));
    }

    const children: RenderNode[] = [
      Box({
        key: `gheader-${groupKey}`,
        direction: 'row',
        align: 'center',
        gap: '1.5',
        children: headerChildren,
      }),
    ];

    if (isOpen) {
      children.push(
        Box({
          key: `glist-${groupKey}`,
          direction: 'column',
          gap: '1',
          paddingX: '2',
          children: calls.map((call) =>
            renderAgyToolRow(call, Boolean(expandedCalls[call.toolCallId]), {
              onPress: async () => {
                const cur = ctx.state.get('expandedCalls');
                await ctx.state.set('expandedCalls', toggleKey(cur, call.toolCallId));
              },
            }),
          ),
        }),
      );
    }

    return Box({
      key: `group-${groupKey}`,
      direction: 'column',
      gap: '1',
      children,
    });
  });
};
