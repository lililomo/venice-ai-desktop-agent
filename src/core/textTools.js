'use strict';

const { tryParseJson, newId } = require('./util');

/**
 * Tool protocol for models without native function calling: the model writes
 * <tool_call>{json}</tool_call> blocks and gets <tool_result> blocks back.
 */
function textToolInstructions(tools) {
  const list = tools
    .map((t) => `## ${t.name}\n${t.description}\nArguments (JSON Schema): ${JSON.stringify(t.parameters)}`)
    .join('\n\n');
  return `
# Tools
You can use tools. To call one, write a block in exactly this format, with a JSON object inside:

<tool_call>
{"name": "list_files", "arguments": {"path": "."}}
</tool_call>

Rules:
- You may write several <tool_call> blocks in one reply. After the last block, STOP writing and wait.
- The results arrive in the next message inside <tool_result> blocks. Never write <tool_result> yourself and never guess results.
- When no tool is needed, answer normally with no <tool_call> block.

Available tools:

${list}
`;
}

function parseTextToolCalls(content) {
  let text = content || '';
  // Drop anything after a hallucinated tool result.
  const cut = text.search(/<tool_result\b/i);
  if (cut >= 0) text = text.slice(0, cut);

  const calls = [];
  const re = /<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/gi;
  let m;
  while ((m = re.exec(text))) {
    const raw = m[1].trim();
    if (!raw) continue;
    const parsed = tryParseJson(raw);
    const id = newId('txt_');
    if (parsed && typeof parsed.name === 'string') {
      const args = parsed.arguments ?? parsed.parameters ?? parsed.args ?? {};
      calls.push({ id, type: 'function', function: { name: parsed.name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } });
    } else {
      calls.push({ id, type: 'function', function: { name: '__invalid__', arguments: raw } });
    }
  }
  return { calls, content: text.trimEnd() };
}

function formatTextToolResults(results) {
  return results.map((r) => `<tool_result name="${r.name}">\n${r.output}\n</tool_result>`).join('\n\n');
}

module.exports = { textToolInstructions, parseTextToolCalls, formatTextToolResults };
