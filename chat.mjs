const fields = new Set([
  'model','messages','tools','tool_choice','parallel_tool_calls','stream','stream_options',
  'temperature','top_p','top_k','max_tokens','max_completion_tokens','stop','seed','min_p',
  'presence_penalty','frequency_penalty','repetition_penalty','reasoning_effort','chat_template_kwargs',
  'response_format'
]);
const messageFields = new Set(['role','name','content','reasoning_content','reasoning','tool_calls','tool_call_id']);
const roles = new Set(['system','developer','user','assistant','tool']);
export const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;

// Check both ends of the connection. In particular, do not let an invitation
// turn into a way to ask a participant's engine to load a file or remote image.
export function chatError(body) {
  if (!body || typeof body.model !== 'string' || !modelPattern.test(body.model) ||
      !Array.isArray(body.messages) || !body.messages.length ||
      (body.stream !== undefined && typeof body.stream !== 'boolean')) return 'invalid_chat';
  if (Object.keys(body).some(k => !fields.has(k))) return 'unsupported_parameter';
  if (body.max_completion_tokens !== undefined && body.max_tokens !== undefined) return 'ambiguous_tokens';
  const cap = body.max_completion_tokens ?? body.max_tokens;
  if (cap != null && (!Number.isSafeInteger(cap) || cap < 1 || cap > 4194304)) return 'invalid_tokens';
  for (const msg of body.messages) {
    if (!msg || !roles.has(msg.role) || Object.keys(msg).some(k => !messageFields.has(k)) ||
        !(msg.content == null || typeof msg.content === 'string' ||
          (Array.isArray(msg.content) && msg.content.every(p => p?.type === 'text' &&
            typeof p.text === 'string' && Object.keys(p).length === 2)))) return 'text_and_tools_only';
  }
  return null;
}
