import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyAgyToolCall,
  extractThinkingSummary,
  extractToolSettlement,
  sessionSupportsAgyMcpTools,
} from '../src/tool-relay.mjs';

test('classifies web search and URL fetch into mcp__agy__web', () => {
  const webSearch = classifyAgyToolCall({
    toolCallId: 'tc_web_1',
    name: 'search_web',
    kind: 'search',
    rawInput: { query: 'MiniMax Code' },
  });
  assert.equal(webSearch.category, 'web');
  assert.equal(webSearch.mcpToolName, 'mcp__agy__web');

  const urlFetch = classifyAgyToolCall({
    toolCallId: 'tc_web_2',
    name: 'read_url_content',
    kind: 'fetch',
    rawInput: { Url: 'https://example.com' },
  });
  assert.equal(urlFetch.category, 'web');
  assert.equal(urlFetch.mcpToolName, 'mcp__agy__web');
});

test('classifies update_steps into mcp__agy__agent with stepsPreview', () => {
  const call = classifyAgyToolCall({
    toolCallId: 'tc_steps_1',
    name: 'update_steps',
    kind: 'other',
    rawInput: {
      steps: [
        { title: 'Inspect bridge', status: 'done' },
        { title: 'Run tests', status: 'in_progress' },
      ],
    },
  });
  assert.equal(call.category, 'agent');
  assert.equal(call.mcpToolName, 'mcp__agy__agent');
  assert.match(call.mcpArgs.steps_preview, /\[x\] Inspect bridge/);
  assert.match(call.mcpArgs.steps_preview, /\[~\] Run tests/);
});

test('extractToolSettlement detects non-zero exit_code and cleans exit-0 boilerplate', () => {
  const failed = extractToolSettlement(
    {
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 2.\nsyntax error' } }],
    },
    { category: 'execute' },
  );
  assert.equal(failed.isError, true);
  assert.match(failed.output, /syntax error/);

  const ok = extractToolSettlement(
    {
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 0.\nCommand output:\nhello world\n' } }],
    },
    { category: 'execute' },
  );
  assert.equal(ok.isError, false);
  assert.equal(ok.output, 'hello world');
});

test('sessionSupportsAgyMcpTools detects both direct MCP tools and PTC run_code descriptions', () => {
  const ctx = { aux: false, cwd: '/tmp' };
  assert.equal(
    sessionSupportsAgyMcpTools(ctx, {
      stream: true,
      tools: [{ type: 'function', function: { name: 'mcp__agy__read', parameters: {} } }],
    }),
    true,
  );
  assert.equal(
    sessionSupportsAgyMcpTools(ctx, {
      stream: true,
      tools: [{ type: 'function', function: { name: 'run_code', description: 'Available: mcp__agy__execute' } }],
    }),
    true,
  );
  assert.equal(
    sessionSupportsAgyMcpTools(ctx, {
      stream: true,
      tools: [{ type: 'function', function: { name: 'read_file', description: 'local tool' } }],
    }),
    false,
  );
});

test('extractThinkingSummary returns concise first lead sentence', () => {
  const summary = extractThinkingSummary('**Inspect bridge** I will check the tool relay batching logic first.\nThen verify TPS metrics.');
  assert.ok(summary.length > 0 && summary.length <= 220);
  assert.match(summary, /Inspect bridge|tool relay/);
});
