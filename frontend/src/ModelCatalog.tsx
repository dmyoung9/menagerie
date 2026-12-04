import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { useState } from 'react';
import { ModelCard } from './ModelCard';
import { VariantDialog } from './VariantDialog';
import { parameterSize } from './variants';
import './catalog.css';

import type { useCatalogSearch } from './hooks/use-catalog-search';
import type { api as request } from './ui';
import type { HostSnapshot, HostSettings } from './types';
import { readApi } from './ui';
import { array } from './decode';
import { catalogModel } from './contracts';
import { go, repoPath } from '@/navigation';
type Props = {
  api: typeof request;
  host: HostSnapshot;
  settings?: HostSettings;
  queued: () => void;
  catalog: ReturnType<typeof useCatalogSearch>;
};
export function ModelCatalog({ api, host, settings, queued, catalog }: Props) {
  const {
    query,
    setQuery,
    rows,
    setRows,
    error,
    setError,
    busy,
    setBusy,
    searched,
    setSearched,
  } = catalog;
  const [model, setModel] = useState<string | null>(null);
  async function search() {
    setError('');
    setBusy(true);
    setSearched(false);
    setRows([]);
    try {
      setRows(
        await readApi(
          '/api/catalog/hf?q=' + encodeURIComponent(query),
          array(catalogModel),
          undefined,
          api,
        ),
      );
      setSearched(true);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      role="region"
      className="mb-5 min-w-0 model-catalog"
      aria-label="Model catalog"
    >
      <form
        className="toolbar"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        <Input
          aria-label="Catalog search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search Hugging Face models or organizations"
        />
        <Button variant="default" disabled={busy} type="submit">
          {busy ? 'Searching…' : 'Search catalog'}
        </Button>
      </form>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      {searched && !rows.length && <p>No matching models found.</p>}
      {rows.some(
        (row) =>
          row.capabilities?.decision_model ||
          [
            ...(row.capabilities?.input || []),
            ...(row.capabilities?.output || []),
          ].some((mode) => ['audio', 'image', 'video'].includes(mode)),
      ) && (
        <p className="mb-3 text-sm text-muted-foreground">
          Capability labels come from the publisher. Check the variant for
          compatible files.
        </p>
      )}
      <div className="catalog-grid">
        {rows.map((row) => {
          const name = row.id;
          const tags: string[] = row.tags || [];
          const formats = [
            'GGUF',
            'Safetensors',
            'MLX',
            'AWQ',
            'GPTQ',
            'FP8',
          ].filter(
            (t) =>
              tags.some((tag) => tag.toLowerCase() === t.toLowerCase()) ||
              new RegExp(`(?:^|[-_/])${t}(?:$|[-_/])`, 'i').test(name),
          );
          const media = ['image', 'audio', 'video'];
          const capabilities = [
            ...media
              .filter((mode) => row.capabilities?.input?.includes(mode))
              .map((mode) => mode[0].toUpperCase() + mode.slice(1) + ' input'),
            ...media
              .filter((mode) => row.capabilities?.output?.includes(mode))
              .map((mode) => mode[0].toUpperCase() + mode.slice(1) + ' output'),
            ...(row.capabilities?.decision_model ? ['Typed decisions'] : []),
          ];
          const params = parameterSize(name);
          return (
            <ModelCard
              key={name}
              name={name}
              url={`https://huggingface.co/${name}`}
              chips={[
                'Hugging Face',
                ...capabilities,
                ...formats,
                ...(params !== 'Unspecified' ? [params] : []),
                ...(row.gated ? ['Gated'] : []),
              ]}
              footer={`${(row.downloads || 0).toLocaleString()} downloads`}
            >
              <div className="actions">
                <Button
                  variant="default"
                  type="button"
                  onClick={() =>
                    go(
                      repoPath(name, {
                        returnTo: 'models/discover',
                        view: 'about',
                      }),
                    )
                  }
                >
                  Explore model
                </Button>
                <Button
                  variant="outline"
                  type="button"
                  onClick={() => setModel(name)}
                >
                  Choose variant
                </Button>
              </div>
            </ModelCard>
          );
        })}
      </div>
      {model && (
        <VariantDialog
          key={model}
          source="hf"
          name={model}
          host={host}
          settings={settings}
          api={api}
          close={() => setModel(null)}
          queued={queued}
          openModel={setModel}
        />
      )}
    </section>
  );
}
