import { useState } from 'react';
import type { CatalogModel } from '@/types';

export function useCatalogSearch() {
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<CatalogModel[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [searched, setSearched] = useState(false);
  return {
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
  };
}
