// Editorial list, separate from Hub trending. Reasons describe intended use,
// not comparative benchmark results. Keep each task to two starting points.
export const starters = {
  everyday: [
    {
      name: 'Qwen2.5 3B',
      repo: 'bartowski/Qwen2.5-3B-Instruct-GGUF',
      reason: 'Start here for drafting and summarizing text.',
    },
    {
      name: 'Qwen2.5 0.5B',
      repo: 'Qwen/Qwen2.5-0.5B-Instruct-GGUF',
      reason: 'A smaller starting point for short, simple prompts.',
    },
  ],
  coding: [
    {
      name: 'Qwen2.5 Coder 3B',
      repo: 'bartowski/Qwen2.5-Coder-3B-Instruct-GGUF',
      reason: 'Try this for explaining code or writing small snippets.',
    },
    {
      name: 'Qwen2.5 Coder 0.5B',
      repo: 'Qwen/Qwen2.5-Coder-0.5B-Instruct-GGUF',
      reason: 'A smaller option for brief coding questions.',
    },
  ],
  images: [
    {
      name: 'LFM3 VL 2B',
      repo: 'LiquidAI/LFM3-VL-2B-GGUF',
      reason: 'A compact starting point for asking questions about images.',
    },
    {
      name: 'Qwen3 VL 4B',
      repo: 'unsloth/Qwen3-VL-4B-Instruct-GGUF',
      reason: 'Another option for screenshots, images, and documents.',
    },
  ],
} as const;

export type StarterTask = keyof typeof starters;
