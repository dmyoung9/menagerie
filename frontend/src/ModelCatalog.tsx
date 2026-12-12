import { Input } from '@/components/ui/input';
import {
  NativeSelect,
  NativeSelectOption,
} from '@/components/ui/native-select';
import { ArrowUpRight, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useEffect, useEffectEvent, useState } from 'react';
import { ModelCard } from './ModelCard';
import { SignInRequiredBadge } from '@/components/sign-in-required-badge';
import { VariantDialog } from './VariantDialog';
import { DiscoverGuide, type StarterChoice } from './DiscoverGuide';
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
import { array } from './decode';
import { catalogModel } from './contracts';
import { go, repoPath } from '@/navigation';
const HF_MODEL_URL =
  /^https:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)(?:[/?#]|$)/i;
const HF_MODEL_ID =
  /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
function exactModelRepo(query: string) {
  return (
    query.match(HF_MODEL_URL)?.[1] ??
    (HF_MODEL_ID.test(query) ? query : undefined)
  );
}
const HF_PINNED_MODEL_URL =
  /^https:\/\/huggingface\.co\/([\w.-]+\/[\w.-]+)\/(?:tree|blob|resolve|commit)\/([a-f0-9]{40})(?=[/?#]|$)/i;
const PAGE_SIZE = 24;
const MAX_OFFSET = 240;

type Props = {
  api: typeof request;
  host: HostSnapshot;
  settings?: HostSettings;
  partialOffloadSupported?: boolean;
  queued: () => void;
  catalog: ReturnType<typeof useCatalogSearch>;
};
export function ModelCatalog({
  api,
  host,
  settings,
  partialOffloadSupported,
  queued,
  catalog,
}: Props) {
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
    request,
  } = catalog;
  const [model, setModel] = useState<string | null>(null);
  const [starter, setStarter] = useState<StarterChoice>();
  const [pinnedRevision, setPinnedRevision] = useState<string>();
  function openModel(repo: string, choice?: StarterChoice, revision?: string) {
    setStarter(choice);
    setPinnedRevision(revision);
    setModel(repo);
  }
  const rows = results?.rows ?? [];
  const sortLink = {
    trending_score: 'trending',
    downloads: 'downloads',
    last_modified: 'modified',
  };
  let hf = new URL('https://huggingface.co/models');
  const resultQuery = results?.query ?? query.trim();
  const repoLink = exactModelRepo(resultQuery);
  const pinnedLink = results?.query.match(HF_PINNED_MODEL_URL);
  const label = repoLink ?? resultQuery;
  if (repoLink) hf = new URL(repoLink, 'https://huggingface.co');
  if (resultQuery && !repoLink) hf.searchParams.set('search', resultQuery);
  if (results?.format && !repoLink)
    hf.searchParams.set('library', results.format);
  if (results && !repoLink) hf.searchParams.set('sort', sortLink[results.sort]);

  const controlsBusy = pending === 'search' || pending === 'more';
  async function search(
    selection: CatalogSelection,
    offset = 0,
    initial = false,
  ) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setPending(initial ? 'browse' : offset ? 'more' : 'search');
    const params = new URLSearchParams({
      q: selection.query,
      sort: selection.sort,
      offset: String(offset),
      limit: String(PAGE_SIZE + 1),
    });
    const exactLink = exactModelRepo(selection.query);
    if (selection.format && !exactLink) params.set('format', selection.format);
    try {
      const path = '/api/catalog/hf?' + params;
      const response = await api(path, undefined, controller.signal);
      if (request.current !== controller) return;
      const page = array(catalogModel)(response, path);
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
      if (request.current === controller)
        setError((e as Error).message || String(e));
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending(null);
      }
    }
  }

  const loadTrending = useEffectEvent(() => {
    if (!results && !error && !request.current)
      void search({ query: '', sort: 'trending_score', format: '' }, 0, true);
  });
  useEffect(() => {
    loadTrending();
  }, []);
  const isTrending = results?.query === '' && results.sort === 'trending_score';
  return (
    <section
      role="region"
      className="mb-5 min-w-0 model-catalog"
      aria-label="Model catalog"
    >
      <DiscoverGuide
        api={api}
        host={host}
        settings={settings}
        partialOffloadSupported={partialOffloadSupported}
        open={openModel}
      />
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!controlsBusy) void search({ query: query.trim(), sort, format });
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
          <Button variant="default" disabled={controlsBusy} type="submit">
            <Search />
            {pending === 'search' ? 'Searching…' : 'Search catalog'}
          </Button>
        </div>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm">
            Format
            <NativeSelect
              disabled={controlsBusy}
              value={format}
              onChange={(e) => {
                const value = e.target.value as CatalogFormat;
                setFormat(value);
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
              disabled={controlsBusy}
              value={sort}
              onChange={(e) => {
                const value = e.target.value as CatalogSort;
                setSort(value);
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
        {pending === 'browse'
          ? 'Loading trending models…'
          : pending === 'search'
            ? 'Searching Hugging Face…'
            : results
              ? rows.length
                ? `${isTrending ? 'Trending on Hugging Face · ' : ''}Showing ${rows.length} ${rows.length === 1 ? 'result' : 'results'}${resultQuery ? ` for “${label}”` : ''}${results.format && !repoLink ? ` · ${results.format === 'gguf' ? 'GGUF' : 'Safetensors'}` : ''}`
                : `No matching models${resultQuery ? ` for “${label}”` : ''}. ${repoLink ? 'Check the link and whether you can access the repository.' : 'Try another name or choose All formats.'}`
              : error
                ? 'Search again to retry.'
                : 'Loading trending models…'}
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
          const [publisher, modelName] = name.split('/', 2);
          const revision =
            pinnedLink?.[1].toLowerCase() === name.toLowerCase()
              ? pinnedLink[2].toLowerCase()
              : undefined;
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
          const params = parameterSize(name);
          const popularity = [
            row.likes
              ? `${row.likes.toLocaleString()} ${row.likes === 1 ? 'like' : 'likes'}`
              : '',
            row.downloads != null
              ? `${row.downloads.toLocaleString()} ${row.downloads === 1 ? 'download' : 'downloads'}`
              : '',
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <ModelCard
              key={name}
              name={name}
              displayName={modelName || name}
              source={modelName ? publisher : 'Hugging Face'}
              avatarUrl={
                modelName && /^[a-z0-9][a-z0-9_-]*$/i.test(publisher)
                  ? 'https://huggingface.co/api/avatars/' +
                    encodeURIComponent(publisher)
                  : undefined
              }
              url={`https://huggingface.co/${name}`}
              hints={row.capabilities ? [row.capabilities] : []}
              facts={[
                {
                  label: 'Formats',
                  value: formats.join(' · ') || 'Not listed',
                },
                ...(params !== 'Unspecified'
                  ? [{ label: 'Parameters', value: params }]
                  : []),
                ...(popularity
                  ? [{ label: 'Popularity', value: popularity }]
                  : []),
              ]}
              status={row.gated ? <SignInRequiredBadge /> : undefined}
              actions={
                <>
                  <Button
                    variant="default"
                    type="button"
                    onClick={() =>
                      go(
                        repoPath(name, {
                          revision,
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
                    disabled={Boolean(row.gated)}
                    onClick={() => openModel(name, undefined, revision)}
                  >
                    Choose variant
                  </Button>
                </>
              }
            />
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
          openModel={openModel}
          starter={starter?.repo === model ? starter : undefined}
          pinnedRevision={pinnedRevision}
        />
      )}
    </section>
  );
}
