import { useState } from 'react';
import type { CatalogModel } from '@/types';

export type CatalogSort = 'trending_score' | 'downloads' | 'last_modified';
export type CatalogFormat = '' | 'gguf' | 'safetensors';
export type CatalogSelection = {
  query: string;
  sort: CatalogSort;
  format: CatalogFormat;
};
export type CatalogResults = CatalogSelection & {
  rows: CatalogModel[];
  nextOffset: number | null;
};

export function useCatalogSearch() {
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<CatalogSort>('trending_score');
  const [format, setFormat] = useState<CatalogFormat>('');
  const [results, setResults] = useState<CatalogResults | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<'search' | 'more' | null>(null);
  return {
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
  };
}
