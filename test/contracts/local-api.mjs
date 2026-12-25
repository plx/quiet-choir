// Local fake APIs for real-CLI envelope capture. No upstream transport exists in this server.
import { createServer } from 'node:http';

/** The HTTP failures that the Codex error scenarios answer with. */
const codexHttpErrors = {
  'codex-auth': [401, 'invalid_api_key', 'Incorrect API key provided (fake)'],
  'codex-rate-limit-429': [429, 'rate_limit_exceeded', 'Rate limit reached (fake)'],
  'codex-overloaded-500': [500, null, 'The server had an error (fake)'],
  'codex-overloaded-503': [503, 'server_is_overloaded', 'Our servers are overloaded (fake)'],
  'codex-unknown-model': [
    404,
    'model_not_found',
    'The model `gpt-5.5` does not exist or you do not have access to it.',
  ],
  // A closed plan window and a spent API quota: Codex tells them from the type, not from the code.
  'codex-usage-limit': [
    429,
    null,
    'The usage limit has been reached (fake)',
    { type: 'usage_limit_reached', plan_type: 'plus', resets_at: 1893456000 },
  ],
  'codex-quota-exceeded': [
    429,
    'insufficient_quota',
    'You exceeded your current quota (fake)',
    { type: 'insufficient_quota' },
  ],
  // The API refuses the access token, and then /oauth/token below refuses to renew it.
  'codex-login-expired': [401, 'token_expired', 'Provided authentication token is expired (fake)'],
};

function json(response, status, value, headers = {}) {
  response.writeHead(status, {
    'content-type': 'application/json',
    'request-id': 'req_fixture',
    ...headers,
  });
  response.end(JSON.stringify(value));
}
function event(response, value) {
  response.write(`event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`);
}
/** Start an answer, and cut the connection before the first event. */
function loseConnection(response) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_fixture' });
  response.write(': \n\n');
  setTimeout(() => response.destroy(), 50);
}
function anthropic(response, body, scenario, requestedTool, requestedText, headers) {
  const usage = {
    input_tokens: 7,
    output_tokens: 3,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  };
  const structured = body.tools?.find((tool) => /structured/iu.test(tool.name));
  const last = body.messages?.at(-1);
  const receivedToolResult =
    Array.isArray(last?.content) && last.content.some((block) => block.type === 'tool_result');
  // An answer that breaks the schema every time.
  const loop = scenario === 'claude-turn-limit' || scenario === 'claude-structured-retries';
  const tool =
    requestedTool ||
    ((loop || scenario === 'claude-structured-success') &&
      structured &&
      (!receivedToolResult || loop));
  const block = tool
    ? {
        type: 'tool_use',
        id: requestedTool?.id ?? 'toolu_fixture',
        name: requestedTool?.name ?? structured.name,
        input: {},
      }
    : { type: 'text', text: '' };
  const text =
    requestedText ??
    (scenario === 'claude-structured-success' ? 'done' : 'hello from captured claude');
  const input = requestedTool?.input ?? (loop ? { answer: 42 } : { answer: 'captured answer' });
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'request-id': 'req_fixture',
    ...headers,
  });
  event(response, {
    type: 'message_start',
    message: {
      id: 'msg_fixture',
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage,
    },
  });
  event(response, { type: 'content_block_start', index: 0, content_block: block });
  event(response, {
    type: 'content_block_delta',
    index: 0,
    delta: tool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(input) }
      : { type: 'text_delta', text },
  });
  event(response, { type: 'content_block_stop', index: 0 });
  event(response, {
    type: 'message_delta',
    delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 3 },
  });
  event(response, { type: 'message_stop' });
  response.end();
}
function responses(response, scenario, count, step) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const id = `resp_fixture_${count}`;
  event(response, { type: 'response.created', response: { id } });
  if (scenario === 'codex-web-search-success') {
    event(response, {
      type: 'response.output_item.added',
      item: { type: 'web_search_call', id: 'ws_fixture', status: 'in_progress' },
    });
    event(response, {
      type: 'response.output_item.done',
      item: {
        type: 'web_search_call',
        id: 'ws_fixture',
        status: 'completed',
        action: { type: 'search', query: 'quiet-choir contract fixture' },
      },
    });
  }
  if (step) {
    event(response, { type: 'response.output_item.done', item: step });
    event(response, {
      type: 'response.completed',
      response: { id, usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } },
    });
    response.end();
    return;
  }
  if (scenario === 'codex-reconnect-success' && count === 1) {
    event(response, {
      type: 'response.output_item.added',
      item: { type: 'message', role: 'assistant', id: 'msg_fixture', content: [] },
    });
    setTimeout(() => response.destroy(), 50);
    return;
  }
  const text =
    scenario === 'codex-structured-success'
      ? '{"answer":"captured answer"}'
      : 'hello from captured codex';
  event(response, {
    type: 'response.output_item.done',
    item: {
      type: 'message',
      role: 'assistant',
      id: 'msg_fixture',
      content: [{ type: 'output_text', text }],
    },
  });
  event(response, {
    type: 'response.completed',
    response: {
      id,
      usage: {
        input_tokens: scenario === 'codex-usage-success' ? 100 : 10,
        input_tokens_details: {
          cached_tokens: scenario === 'codex-usage-success' ? 40 : 0,
          cache_write_tokens: scenario === 'codex-usage-success' ? 20 : 0,
        },
        output_tokens: scenario === 'codex-usage-success' ? 30 : 3,
        output_tokens_details: { reasoning_tokens: scenario === 'codex-usage-success' ? 12 : 0 },
        total_tokens: scenario === 'codex-usage-success' ? 130 : 13,
      },
    },
  });
  response.end();
}

/** Function tools in a tool list, with the namespace each is nested in (if any). */
function flattenTools(tools, namespace) {
  return (Array.isArray(tools) ? tools : []).flatMap((tool) =>
    tool?.type === 'namespace'
      ? flattenTools(tool.tools, tool.name)
      : typeof tool?.name === 'string'
        ? [{ name: tool.name, ...(namespace === undefined ? {} : { namespace }) }]
        : [],
  );
}

/**
 * The scripted model turn for the MCP scenario. Codex 0.160 defers MCP tools behind `tool_search`,
 * so the model searches first, then calls the `echo` tool by the namespace and name that the
 * request or the tool_search output offered, and answers once the call returned. Returns `{ item }`
 * for a tool step, `{}` for the closing message, or `{ error }` when the tool is never offered so
 * that drift fails loudly.
 */
function mcpStep(body) {
  const input = Array.isArray(body.input) ? body.input : [];
  if (input.some((item) => item?.type === 'function_call_output')) return {};
  const offered = [
    ...flattenTools(body.tools),
    ...input.flatMap((item) =>
      item?.type === 'tool_search_output' ? flattenTools(item.tools) : [],
    ),
  ].find((candidate) => /echo/iu.test(candidate.name));
  if (offered)
    return {
      item: {
        type: 'function_call',
        id: 'fc_fixture',
        call_id: 'call_fixture',
        ...(offered.namespace === undefined ? {} : { namespace: offered.namespace }),
        name: offered.name,
        arguments: '{"text":"contract"}',
      },
    };
  const search = (body.tools ?? []).some((candidate) => candidate?.type === 'tool_search');
  if (search && !input.some((item) => item?.type === 'tool_search_call'))
    return {
      item: {
        type: 'tool_search_call',
        id: 'ts_fixture',
        call_id: 'call_search_fixture',
        execution: 'client',
        arguments: { query: 'echo' },
      },
    };
  return {
    error: {
      error: {
        type: 'invalid_request_error',
        code: 'fixture_tool_missing',
        message: 'MCP fixture tool not offered (fake)',
      },
    },
  };
}

export async function fakeApi(scenario, options = {}) {
  let count = 0;
  let claudeCalls = 0;
  const requests = [];
  const server = createServer(async (request, response) => {
    try {
      let text = '';
      for await (const bytes of request) text += bytes;
      const body = JSON.parse(text || '{}');
      // Record only shape diagnostics, never headers or credential values.
      requests.push({
        url: request.url,
        model: body.model ?? null,
        stream: body.stream ?? null,
        // Tool kinds, names and the web search access flag only: enough to assert what Codex
        // offered, never its instructions.
        tools: Array.isArray(body.tools)
          ? body.tools.map((tool) => ({
              type: tool?.type ?? null,
              name: tool?.name ?? null,
              ...(typeof tool?.external_web_access === 'boolean'
                ? { externalWebAccess: tool.external_web_access }
                : {}),
            }))
          : [],
      });
      options.onRequest?.({ url: request.url, body });
      if (request.url === '/oauth/token')
        return json(response, 401, {
          error: { code: 'refresh_token_expired', message: 'The refresh token has expired (fake)' },
        });
      if (request.url.includes('count_tokens')) return json(response, 200, { input_tokens: 7 });
      if (request.url.startsWith('/v1/messages')) {
        if (scenario === 'claude-connection-lost') return loseConnection(response);
        if (scenario === 'claude-request-timeout') return;
        if (scenario === 'claude-stream-idle') {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.write(': \n\n');
          return;
        }
        if (scenario === 'claude-api-error')
          return json(response, 400, {
            type: 'error',
            error: { type: 'invalid_request_error', message: 'Contract fixture API error (fake)' },
          });
        // A scripted model: `{ tool }`, `{ text }` or `{ status, type }` for this request, with `headers`.
        const turn = options.turn?.(body);
        if (turn?.status)
          return json(
            response,
            turn.status,
            { type: 'error', error: { type: turn.type, message: 'Contract fixture error (fake)' } },
            { 'x-should-retry': 'false', ...turn.headers },
          );
        if (!body.stream)
          return json(response, 200, {
            id: 'msg_fixture',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text: turn?.text ?? 'hello from captured claude' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 7, output_tokens: 3 },
          });
        anthropic(
          response,
          body,
          scenario,
          turn?.tool ?? (claudeCalls++ === 0 ? options.tool : undefined),
          turn?.text,
          turn?.headers,
        );
      } else if (request.url.includes('/responses')) {
        if (scenario === 'codex-connection-lost') return loseConnection(response);
        if (scenario === 'codex-invalid-schema')
          return json(response, 400, {
            error: {
              type: 'invalid_request_error',
              code: 'invalid_json_schema',
              param: 'text.format.schema',
              message:
                "Invalid schema for response_format 'output': required must include every property (fake).",
            },
          });
        if (Object.hasOwn(codexHttpErrors, scenario)) {
          const [status, code, message, fields] = codexHttpErrors[scenario];
          return json(response, status, {
            error: { type: 'invalid_request_error', code, message, ...fields },
          });
        }
        // The conversation is too long for the model, which the API says inside its stream.
        if (scenario === 'codex-context-window') {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          event(response, { type: 'response.created', response: { id: 'resp_fixture' } });
          event(response, {
            type: 'response.failed',
            response: {
              id: 'resp_fixture',
              status: 'failed',
              error: {
                code: 'context_length_exceeded',
                message: 'Your input exceeds the context window of this model (fake)',
              },
            },
          });
          return response.end();
        }
        // Doctor probe scenarios: the server rejects the invalid effort or the unknown model first.
        if (scenario === 'codex-doctor-effort-first')
          return json(response, 400, {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              code: null,
              message:
                "[ReasoningEffortParam] [reasoning.effort] [invalid_enum_value] Invalid value: 'bogus'. Supported values are: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', and 'max'.",
              param: null,
            },
            status: 400,
          });
        if (scenario === 'codex-doctor-model-first')
          return json(response, 404, {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              code: 'model_not_found',
              message: `The model \`${body.model}\` does not exist or you do not have access to it.`,
              param: null,
            },
            status: 404,
          });
        // The refusal a ChatGPT-account sign-in gets for a model it does not offer.
        if (scenario === 'codex-doctor-chatgpt-model')
          return json(response, 400, {
            detail: `The '${body.model}' model is not supported when using Codex with a ChatGPT account.`,
          });
        // A scripted model: the item that answers this request.
        let step = options.turn?.(body);
        if (scenario === 'codex-mcp-tool-success') {
          step = mcpStep(body);
          if (step.error) return json(response, 400, step.error);
          step = step.item;
        }
        // A tool that Codex has no item type for; it views the image that the contract put in cwd.
        if (
          scenario === 'codex-tool-call-success' &&
          !body.input?.some((item) => item?.type === 'function_call_output')
        )
          step = {
            type: 'function_call',
            id: 'fc_fixture',
            call_id: 'call_fixture',
            name: 'view_image',
            arguments: '{"path":"image.png"}',
          };
        responses(response, scenario, ++count, step);
      } else
        json(response, 404, { error: { message: 'No upstream API: local contract server only.' } });
    } catch (error) {
      json(response, 500, { error: { message: error.message } });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}
