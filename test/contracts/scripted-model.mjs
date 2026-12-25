// A model that says what a script tells it, for real CLIs on loopback. No upstream transport exists
// here. A step is `{ text }`, `{ tool, input }` or `{ tools: [{ tool, input }, ...] }`; `tool` names
// a tool as Claude Code offers it, or its last part, and the server finds the offered one. A request
// whose step is `{ hang: true }` gets no answer.
import { createServer } from 'node:http';

const write = (response, value) =>
  response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);

/** Every function tool a request offers, with the namespace that Codex nests it in. */
function offered(body) {
  const flatten = (tools, namespace) =>
    (Array.isArray(tools) ? tools : []).flatMap((tool) =>
      tool?.type === 'namespace'
        ? flatten(tool.tools, tool.name)
        : typeof tool?.name === 'string'
          ? [{ ...tool, namespace }]
          : [],
    );
  return [
    ...flatten(body.tools),
    ...(Array.isArray(body.input) ? body.input : []).flatMap((item) =>
      item?.type === 'tool_search_output' ? flatten(item.tools) : [],
    ),
  ];
}

function anthropic(response, body, step, count) {
  const usage = { input_tokens: 100, output_tokens: 10 };
  write(response, {
    type: 'message_start',
    message: {
      id: `msg_${count}`,
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage,
    },
  });
  const calls = step.tools ?? (step.tool ? [step] : []);
  const blocks = calls.length ? calls : [step];
  blocks.forEach((block, index) => {
    write(response, {
      type: 'content_block_start',
      index,
      content_block: block.tool
        ? { type: 'tool_use', id: `toolu_${count}_${index}`, name: block.tool, input: {} }
        : { type: 'text', text: '' },
    });
    write(response, {
      type: 'content_block_delta',
      index,
      delta: block.tool
        ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
        : { type: 'text_delta', text: block.text },
    });
    write(response, { type: 'content_block_stop', index });
  });
  write(response, {
    type: 'message_delta',
    delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 10 },
  });
  write(response, { type: 'message_stop' });
}

function openai(response, body, step, count) {
  const id = `resp_${count}`;
  const calls = step.tools ?? (step.tool ? [step] : []);
  write(response, { type: 'response.created', response: { id } });
  const items = calls.length
    ? calls.map((call, index) => {
        if (call.item) return call.item;
        const tool = offered(body).find(({ name }) => name === call.tool);
        if (!tool) throw new Error(`Codex did not offer ${call.tool}.`);
        return {
          type: 'function_call',
          id: `fc_${count}_${index}`,
          call_id: `call_${count}_${index}`,
          ...(tool.namespace === undefined ? {} : { namespace: tool.namespace }),
          name: tool.name,
          arguments: JSON.stringify(call.input),
        };
      })
    : [
        {
          type: 'message',
          role: 'assistant',
          id: `msg_${count}`,
          content: [{ type: 'output_text', text: step.text }],
        },
      ];
  for (const item of items) write(response, { type: 'response.output_item.done', item });
  write(response, {
    type: 'response.completed',
    response: { id, usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 } },
  });
}

/**
 * `script(body, count)` returns the step of the count-th request, from 0. `port` makes the URL that of
 * an earlier model.
 */
export async function scriptedModel(script, port = 0) {
  const requests = [];
  const problems = [];
  const server = createServer(async (request, response) => {
    try {
      let text = '';
      for await (const bytes of request) text += bytes;
      const body = text ? JSON.parse(text) : {};
      const claude = request.url.startsWith('/v1/messages');
      if (request.url.includes('count_tokens') || !(claude || request.url.includes('/responses'))) {
        response.writeHead(request.url.includes('count_tokens') ? 200 : 404, {
          'content-type': 'application/json',
        });
        response.end('{"input_tokens":7}');
        return;
      }
      const count = requests.push({ body, offered: offered(body) }) - 1;
      const step = script(body, count);
      if (step.hang) return;
      response.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_fixture' });
      (claude ? anthropic : openai)(response, body, step, count);
      response.end();
    } catch (error) {
      problems.push(error);
      response.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port,
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    problems,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
