import { Input } from '@/components/ui/input';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { ArrowUpRight, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useState } from 'react';
import { ModelCard } from './ModelCard';
import { VariantDialog } from './VariantDialog';
import { parameterSize } from './variants';
import './catalog.css';

import type {
  CatalogFormat,
  CatalogSelection,
  CatalogSort,
  useCatalogSearch,
} from './hooks/use-catalog-search';
import type { api as request } from './ui';
import type { HostSnapshot, HostSettings } from './types';
import { readApi } from './ui';
import { array } from './decode';
import { catalogModel } from './contracts';
import { go, repoPath } from '@/navigation';
const PAGE_SIZE = 24;
const MAX_OFFSET = 240;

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
    sort,
    setSort,
    format,
    setFormat,
    results,
    setResults,
    error,
    setError,
    pending,
    setPending,
  } = catalog;
  const [model, setModel] = useState<string | null>(null);
  const rows = results?.rows ?? [];
  const sortLink = {
    trending_score: 'trending',
    downloads: 'downloads',
    last_modified: 'modified',
  };
  let hf = new URL('https://huggingface.co/models');
  const resultQuery = results?.query ?? query.trim();
  const repoLink = resultQuery.match(
    /^https:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)(?:[/?#]|$)/i,
  );
  const label = repoLink?.[1] ?? resultQuery;
  if (repoLink) hf = new URL(repoLink[1], 'https://huggingface.co');
  if (resultQuery && !repoLink) hf.searchParams.set('search', resultQuery);
  if (results?.format && !repoLink)
    hf.searchParams.set('library', results.format);
  if (results && !repoLink) hf.searchParams.set('sort', sortLink[results.sort]);

  async function search(selection: CatalogSelection, offset = 0) {
    setError('');
    setPending(offset ? 'more' : 'search');
    const params = new URLSearchParams({
      q: selection.query,
      sort: selection.sort,
      offset: String(offset),
      limit: String(PAGE_SIZE + 1),
    });
    if (selection.format) params.set('format', selection.format);
    try {
      const page = await readApi(
        '/api/catalog/hf?' + params,
        array(catalogModel),
        undefined,
        api,
      );
      const visible = page.slice(0, PAGE_SIZE);
      const nextOffset =
        page.length > PAGE_SIZE && offset + PAGE_SIZE <= MAX_OFFSET
          ? offset + PAGE_SIZE
          : null;
      setResults((previous) => {
        const values = new Map(
          (offset ? (previous?.rows ?? []) : []).map((row) => [row.id, row]),
        );
        for (const row of visible) {
          if (!values.has(row.id)) values.set(row.id, row);
        }
        return { ...selection, rows: [...values.values()], nextOffset };
      });
    } catch (e) {
      setError((e as Error).message || String(e));
    } finally {
      setPending(null);
    }
  }
  return (
    <section
      role="region"
      className="mb-5 min-w-0 model-catalog"
      aria-label="Model catalog"
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!pending) void search({ query: query.trim(), sort, format });
        }}
      >
        <div className="flex min-w-0 gap-2">
          <Input
            aria-label="Catalog search"
            maxLength={512}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search models or paste a Hugging Face link"
          />
          <Button variant="default" disabled={!!pending} type="submit">
            <Search />
            {pending === 'search' ? 'Searching…' : 'Search catalog'}
          </Button>
        </div>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm">
            Format
            <NativeSelect
              disabled={!!pending}
              value={format}
              onChange={(e) => {
                const value = e.target.value as CatalogFormat;
                setFormat(value);
                if (results)
                  void search({ query: query.trim(), sort, format: value });
              }}
            >
              <NativeSelectOption value="">All formats</NativeSelectOption>
              <NativeSelectOption value="gguf">GGUF</NativeSelectOption>
              <NativeSelectOption value="safetensors">
                Safetensors
              </NativeSelectOption>
            </NativeSelect>
          </label>
          <label className="flex items-center gap-2 text-sm">
            Sort by
            <NativeSelect
              disabled={!!pending}
              value={sort}
              onChange={(e) => {
                const value = e.target.value as CatalogSort;
                setSort(value);
                if (results)
                  void search({ query: query.trim(), sort: value, format });
              }}
            >
              <NativeSelectOption value="trending_score">
                Trending
              </NativeSelectOption>
              <NativeSelectOption value="downloads">
                Most downloaded
              </NativeSelectOption>
              <NativeSelectOption value="last_modified">
                Recently updated
              </NativeSelectOption>
            </NativeSelect>
          </label>
          <a
            className="ml-auto inline-flex items-center gap-1 text-sm underline"
            href={hf.href}
            target="_blank"
            rel="noreferrer"
          >
            {repoLink ? 'Open on Hugging Face' : 'Search on Hugging Face'}{' '}
            <ArrowUpRight size={14} aria-hidden="true" />
          </a>
        </div>
      </form>
      {error && (
        <p role="alert" className="error-text">
          {error}
          {results ? ' Showing the last successful results.' : ''}
        </p>
      )}
      <p
        className="mb-3 min-h-5 break-words text-sm text-muted-foreground"
        role="status"
      >
        {pending === 'search'
          ? 'Searching Hugging Face…'
          : results
            ? rows.length
              ? `Showing ${rows.length} ${rows.length === 1 ? 'result' : 'results'}${resultQuery ? ` for “${label}”` : ''}${results.format ? ` · ${results.format === 'gguf' ? 'GGUF' : 'Safetensors'}` : ''}`
              : `No matching models${resultQuery ? ` for “${label}”` : ''}. Try another name or choose All formats.`
            : 'Try a model name, a link, or a publisher followed by /.'}
      </p>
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
              footer={[
                row.likes
                  ? `${row.likes.toLocaleString()} ${row.likes === 1 ? 'like' : 'likes'}`
                  : '',
                row.downloads != null
                  ? `${row.downloads.toLocaleString()} ${row.downloads === 1 ? 'download' : 'downloads'}`
                  : '',
              ]
                .filter(Boolean)
                .join(' · ')}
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
      {results?.nextOffset != null && (
        <Button
          className="mt-4"
          variant="outline"
          disabled={!!pending}
          onClick={() => void search(results, results.nextOffset ?? 0)}
        >
          {pending === 'more' ? 'Loading more…' : 'Load more models'}
        </Button>
      )}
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
