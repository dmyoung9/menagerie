// Shared domain groups for new and existing deployment configuration.
// A runtime's advertised schema decides which controls each view can show.
export const SAMPLING_KEYS = [
  'temp',
  'top-p',
  'top-k',
  'min-p',
  'presence-penalty',
  'repeat-penalty',
];

export const GENERATION_KEYS = [...SAMPLING_KEYS, 'reasoning-budget'];

export const ATTENTION_KEYS = ['flash-attn', 'cache-type-k', 'cache-type-v'];
export const BATCH_KEYS = [
  'threads',
  'threads-batch',
  'batch-size',
  'ubatch-size',
];
