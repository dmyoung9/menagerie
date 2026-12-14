import { Cpu, Triangle } from 'lucide-react';

/** Distinguish the Prism build visually, without using the label to route it. */
export function EngineGlyph({ identity }: { identity: string }) {
  const prism = /\bprism\b|llama-prism/i.test(identity);
  return (
    <span
      className={
        'model-tile-icon ' +
        (prism
          ? 'text-violet-600 dark:text-violet-300'
          : 'text-emerald-700 dark:text-emerald-300')
      }
    >
      {prism ? <Triangle aria-hidden="true" /> : <Cpu aria-hidden="true" />}
    </span>
  );
}
