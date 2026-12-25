/** Deterministic provider fixtures for the public routing tool protocol. */
export function routingContext(body) {
  const context = JSON.parse(body.messages[1].content);
  return { ...context, flows: body.tools.filter(tool => !['continue', 'no_match', 'clarify'].includes(tool.function.name)).map(tool => {
    const boundary = tool.function.description.indexOf(': ');
    return { id: tool.function.description.slice(0, boundary), description: tool.function.description.slice(boundary + 2) };
  }) };
}
export function routingResponse(body, flow) {
  const context = routingContext(body);
  const index = context.flows.findIndex(candidate => candidate.id === flow);
  const name = flow === null ? (context.activeFlow === null ? 'no_match' : 'continue') : index < 0 ? 'unavailable' : body.tools[index].function.name;
  return Response.json({ choices: [{ message: { tool_calls: [{ type: 'function', function: { name, arguments: '{}' } }] } }] });
}

/** Existing component fixtures focus on routing/execution; provide the preceding intent call. */
export function withIntent(transport) {
  if (!transport) return transport;
  return async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.messages?.[0]?.content.startsWith('Name the intent, not the words:')) {
      return Response.json({ choices: [{ message: { content: 'Respond to the current message.' }, finish_reason: 'stop' }] });
    }
    return transport(url, init);
  };
}
