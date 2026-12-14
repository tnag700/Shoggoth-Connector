// Public inference metadata only. Never copy headers, startup arguments, chat templates,
// slot contents, system prompts, file paths or environment variables to the shared gateway.
const allowed = new Set((
  'id name model display_name object type version build_info build revision architecture family families format size '+
  'created created_at modified_at expires_at digest parameter_size quantization_level quantization file_type '+
  'context_length context_window max_model_len max_input_tokens max_output_tokens max_tokens n_ctx n_ctx_train n_batch '+
  'n_ubatch n_embd n_layer n_head n_head_kv n_vocab n_gpu_layers n_parallel n_threads n_threads_batch '+
  'total_slots max_queue_size max_queue supports_queue model_alias model_type model_family capabilities '+
  'is_sleeping models_autoload chat_template_caps modalities input_modalities output_modalities '+
  'size_vram size_bytes model_size params parameter_count weights precision dtype kv_cache_type flash_attn '+
  'cache_type_k cache_type_v batch_size rope_scaling rope_freq_base rope_freq_scale embeddings reranking '+
  'temperature top_k top_p min_p typical_p seed n_predict repeat_penalty repeat_last_n presence_penalty '+
  'frequency_penalty dry_multiplier dry_base dry_allowed_length dry_penalty_last_n mirostat mirostat_tau '+
  'mirostat_eta dynatemp_range dynatemp_exponent samplers reasoning_budget reasoning_format reasoning_effort '+
  'stream model_count supports_reasoning supports_structured_outputs supports_tools supports_thinking supports_vision supports_embeddings supports_completion '+
  'has_vision supports_image_input supports_images supports_function_calling has_tools tool_calls tool_call function_calling '+
  'supported_parameters input image supports_tool_use tools tool_use tool_choice parallel_tool_calls thinking vision completion chat supported enabled '+
  'citations code_execution structured_outputs image_input pdf_input adaptive effort low medium high '+
  'model_info details meta default_generation_settings generation_settings basalt server models running '+
  'active loaded available processing queued truncated owned_by status asleep video reasoning supported_efforts '+
  'supports_tool_calls supports_parallel_tool_calls supports_reasoning_effort supports_system_role supports_preserve_reasoning '+
  'slots is_processing state tok_s generated prompt_tokens prefill_done reused ttft_s draft_len ctx_used drafts_offered '+
  'drafts_accepted prompt_ms max_context_length max_output_tokens context_source'
).split(' '));
const numericModelProperty = /^[a-z0-9._-]{1,60}\.(?:context_length|embedding_length|block_count|head_count|head_count_kv|feed_forward_length|parameter_count|vocab_size|freq_base)$/i;

function pick(value,depth) {
  if (depth > 6) return;
  if (typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    if (value.length > 200 || /[\x00-\x1f\\]|:\/\/|^\/|^\w:\/|bearer |sk-[\w-]{8,}|[A-Za-z0-9_-]{40,}/i.test(value)) return;
    return value;
  }
  if (Array.isArray(value)) return value.slice(0,32).map(v=>pick(v,depth+1)).filter(v=>v!==undefined);
  if (!value || typeof value !== 'object') return;
  const result = {};
  for (const [k,v] of Object.entries(value)) {
    if (!allowed.has(k) && !(numericModelProperty.test(k) && Number.isFinite(v))) continue;
    // Capability declarations are flags or small lists, never tool definitions or arbitrary input.
    if (['tools','tool_calls','input','supported_parameters'].includes(k) && Array.isArray(v)) {
      result[k]=v.filter(item=>['text','image','image_url','audio','video','pdf','tools','tool_calls','function_calling'].includes(item)).slice(0,16);
      continue;
    }
    if (['input','supported_parameters'].includes(k)) continue;
    if (['has_vision','supports_image_input','supports_images','supports_function_calling','has_tools','supports_tool_use',
        'image','tool_call','tool_calls','function_calling','tools'].includes(k) && typeof v!=='boolean') {
      const flags={};
      for (const field of ['supported','enabled']) if (typeof v?.[field]==='boolean') flags[field]=v[field];
      if (Object.keys(flags).length) result[k]=flags;
      continue;
    }
    if (k==='digest' && typeof v==='string' && /^(sha256:)?[a-f0-9]{64}$/.test(v)) { result[k]=v; continue; }
    const field = pick(v,depth+1);
    if (field!==undefined) result[k]=field;
  }
  return result;
}

export function publicDetails(value) {
  const clean = pick(value,0);
  if (!clean || Array.isArray(clean) || typeof clean!=='object') return {};
  if (Buffer.byteLength(JSON.stringify(clean)) > 65536) return {truncated:true};
  return clean;
}

export function engineLabel(protocol,model,props) {
  if (protocol==='ollama') return 'Ollama';
  if (props?.basalt) return 'Basalt';
  for (const value of [props?.build_info,props?.engine,props?.server_name,model?.owned_by]) {
    if (typeof value!=='string') continue;
    const name=value.trim().split(/\s+/,1)[0].toLowerCase();
    switch (name) {
      case 'basalt': return 'Basalt';
      case 'polystrata': return 'PolyStrata';
      case 'strata': return 'Strata';
      case 'seppia': return 'Seppia';
      case 'llamacpp': case 'llama.cpp': case 'llama-server': return 'llama.cpp';
      case 'ollama': return 'Ollama';
      case 'vllm': return 'vLLM';
      case 'sglang': return 'SGLang';
      case 'lmstudio': case 'lm-studio': return 'LM Studio';
    }
  }
  return protocol==='anthropic' ? 'Anthropic Messages' : 'OpenAI-совместимый сервер';
}
