import { InfiniteFooter } from '@/components/infinite-footer';
import { MakeRoom } from './components/make-room';
import { CatalogSearchFilters } from '@/components/catalog-search-filters';
import { Input } from '@/components/ui/input';
import { ArrowUpRight, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useEffect, useEffectEvent, useState } from 'react';
import { DiscoverResult } from './DiscoverResult';
import { VariantDialog } from './VariantDialog';
import { DiscoverGuide, type StarterChoice } from './DiscoverGuide';
import './catalog.css';

import type {
  CatalogSelection,
  useCatalogSearch,
} from './hooks/use-catalog-search';
import type { api as request } from './ui';
import type { HostSnapshot, HostSettings } from './types';
import { array } from './decode';
import { catalogModel } from './contracts';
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
  const [moreError, setMoreError] = useState('');
  const [model, setModel] = useState<string | null>(null);
  const [starter, setStarter] = useState<StarterChoice>();
  const [pinnedRevision, setPinnedRevision] = useState<string>();
  function openModel(repo: string, choice?: StarterChoice, revision?: string) {
    setStarter(choice);
    setPinnedRevision(revision);
    setModel(repo);
  }
  const rows = results?.rows ?? [];
  const repoLink = exactModelRepo(results?.query ?? query.trim());
  const count =
    results?.total === undefined
      ? `${rows.length}`
      : `${rows.length} out of ${results.total}`;
  const modelNoun = (results?.total ?? rows.length) === 1 ? 'model' : 'models';
  const pinnedLink = results?.query.match(HF_PINNED_MODEL_URL);
  const controlsBusy = pending === 'search';
  async function search(
    selection: CatalogSelection,
    offset = 0,
    initial = false,
  ) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setError('');
    setMoreError('');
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
        return {
          ...selection,
          rows: [...values.values()],
          nextOffset,
          // An extra result at the offset ceiling doesn't tell us the total.
          total: page.length <= PAGE_SIZE ? values.size : undefined,
        };
      });
    } catch (e) {
      if (request.current === controller) {
        if (offset) setMoreError('More models could not load.');
        else setError((e as Error).message || String(e));
      }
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
            <Search aria-hidden="true" />
            Search
          </Button>
        </div>
        <CatalogSearchFilters
          format={format}
          sort={sort}
          disabled={controlsBusy}
          onFormatChange={(value) => {
            setFormat(value);
            void search({ query: query.trim(), sort, format: value });
          }}
          onSortChange={(value) => {
            setSort(value);
            void search({ query: query.trim(), sort: value, format });
          }}
        />
        {repoLink && (
          <a
            className="w-fit inline-flex items-center gap-1 text-sm underline"
            href={new URL(repoLink, 'https://huggingface.co').href}
            target="_blank"
            rel="noreferrer"
          >
            Open on Hugging Face <ArrowUpRight size={14} aria-hidden="true" />
          </a>
        )}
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
              ? `Showing ${count} ${modelNoun}`
              : error
                ? 'Search again to retry.'
                : 'Loading trending models…'}
      </p>
      <MakeRoom
        className="catalog-grid"
        surface="grid"
        order={rows.map(({ id }) => id)}
      >
        {rows.map((row) => (
          <DiscoverResult
            key={row.id}
            row={row}
            revision={
              pinnedLink?.[1].toLowerCase() === row.id.toLowerCase()
                ? pinnedLink[2].toLowerCase()
                : undefined
            }
          />
        ))}
      </MakeRoom>
      <InfiniteFooter
        more={results?.nextOffset != null && !error}
        busy={pending !== null && results?.nextOffset != null}
        error={moreError}
        load={() => {
          if (!request.current && results?.nextOffset != null)
            void search(results, results.nextOffset);
        }}
        progress={results?.nextOffset ?? 0}
        label="more models"
      />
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
