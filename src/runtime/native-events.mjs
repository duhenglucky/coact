// Observe transport activity without persisting partial text, tool arguments,
// thought blocks, or credentials. Activity never means a task has succeeded.
export function createStreamObserver(onEvent, { clock = Date.now, intervalMs = 30000 } = {}) {
  let lastAt = -Infinity, lastKind = null;
  return event => {
    const streaming = event.type === 'stream_event';
    const retry = event.type === 'system' && event.subtype === 'api_retry';
    const outputLimit = event.type === 'user' && event.isSynthetic === true
      && Array.isArray(event.message?.content)
      && event.message.content.some(block => block?.type === 'text' && typeof block.text === 'string'
        && block.text.startsWith('Output token limit hit.'));
    if (!streaming && !retry && !outputLimit) return false;
    let kind;
    if (outputLimit) kind = 'output_limit_retry';
    else if (retry) kind = 'request_retry';
    else {
      const item = event.event;
      if (item?.type === 'message_start') kind = 'response_started';
      if (item?.type === 'message_stop') kind = 'response_finished';
      if (item?.type === 'content_block_delta' && item.delta?.type === 'text_delta') kind = 'text_stream';
      if (item?.type === 'content_block_delta' && item.delta?.type === 'input_json_delta') kind = 'tool_input_stream';
    }
    const at = clock();
    if (kind && (kind !== lastKind || at - lastAt >= intervalMs)) {
      onEvent({ type: outputLimit ? 'adapter.retry' : 'adapter.activity', kind, substantive_progress: false });
      lastAt = at; lastKind = kind;
    }
    // Even unknown streamed events must not fall through into raw logging.
    return true;
  };
}

export function nativeFailure(event) {
  if (event.type === 'result' && event.is_error === true)
    return 'Native session reported an unsuccessful result; inspect the private provider diagnostic if needed';
  if (event.type !== 'error' && event.type !== 'turn.failed') return null;
  // Provider messages can contain credentials in arbitrary formats. Keep raw
  // diagnostics in the private native log; public events use fixed categories.
  const categories = {
    rate_limit_exceeded: 'Native model request was rate limited',
    rate_limit_error: 'Native model request was rate limited',
    authentication_error: 'Native model authentication failed',
    permission_error: 'Native model request was denied',
    context_length_exceeded: 'Native model context limit was reached',
    overloaded_error: 'Native model provider is overloaded',
  };
  const code = event.error?.code ?? event.error?.type ?? event.code;
  return typeof code === 'string' && Object.hasOwn(categories, code)
    ? categories[code] : 'Native model request failed; inspect the private provider diagnostic if needed';
}
