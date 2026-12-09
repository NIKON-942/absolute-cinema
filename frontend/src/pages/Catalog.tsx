import { ArrowLeft, ArrowRight, TriangleAlert } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useLanguage } from '@/context/LanguageContext';
import { useDebounce } from '@/hooks/useDebounce';
import { mediaService } from '@/services/mediaService';
import { MovieCard } from '@/components/MovieCard';
import { Spinner } from '@/components/Spinner';
import { EmptyState } from '@/components/EmptyState';
import { AGE_RATINGS } from '@/utils/ageRatings';
import type { CountryDto, GenreDto, MovieDto, MovieSort, Paginated } from '@/types';

const PAGE_SIZE = 20;

const inputClass =
  'w-full rounded-lg border border-cinema-border bg-cinema-panel px-3 py-2 text-sm text-cinema-text placeholder:text-cinema-muted focus:border-cinema-amber/60 focus:outline-none';

/** Catalog page: search, filters (genre, year, country, age) and sorting. Filters are kept in the URL. */
export default function Catalog() {
  const { t } = useLanguage();
  const [searchParams, setSearchParams] = useSearchParams();

  // form state (search text is debounced before hitting the API)
  const [search, setSearch] = useState(searchParams.get('search') ?? '');
  const debouncedSearch = useDebounce(search, 400);

  const genre = searchParams.get('genre') ?? '';
  const genreIdsParam = searchParams.get('genreIds') ?? '';
  const year = searchParams.get('year') ?? '';
  const yearFrom = searchParams.get('yearFrom') ?? '';
  const yearTo = searchParams.get('yearTo') ?? '';
  const country = searchParams.get('country') ?? '';
  const ageRating = searchParams.get('ageRating') ?? '';
  // filters live in the URL query, so a page can be shared
  const sort = (searchParams.get('sort') ?? 'popularity') as MovieSort;
  const page = Math.max(1, Number(searchParams.get('page') ?? '1') || 1);

  const [genres, setGenres] = useState<GenreDto[]>([]);
  const [countries, setCountries] = useState<CountryDto[]>([]);
  const [data, setData] = useState<Paginated<MovieDto> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    mediaService.genres().then(setGenres).catch(() => setGenres([]));
    mediaService.countries().then(setCountries).catch(() => setCountries([]));
  }, []);

  const selectedGenreIds = useMemo(() => genreIdsParam
    ? genreIdsParam.split(',').filter(id => /^\d+$/.test(id)).map(Number)
    : genres.filter(g => g.name === genre).map(g => g.id), [genreIdsParam, genre, genres]);

  // keep URL in sync (shareable filter state)
  useEffect(() => {
    const next = new URLSearchParams();
    if (debouncedSearch.trim()) next.set('search', debouncedSearch.trim());
    if (genreIdsParam) next.set('genreIds', genreIdsParam);
    else if (genre) next.set('genre', genre);
    if (year) next.set('year', year);
    if (yearFrom) next.set('yearFrom', yearFrom);
    if (yearTo) next.set('yearTo', yearTo);
    if (country.trim()) next.set('country', country.trim());
    if (ageRating) next.set('ageRating', ageRating);
    if (sort !== 'popularity') next.set('sort', sort);
    if (page > 1) next.set('page', String(page));
    setSearchParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearch, genre, genreIdsParam, year, yearFrom, yearTo, country, ageRating, sort, page]);

  // fetch movies
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(false);
    mediaService
      .list({
        search: debouncedSearch.trim() || undefined,
        genre: genre || undefined,
        genreIds: genreIdsParam ? selectedGenreIds : undefined,
        year: year ? Number(year) : undefined,
        yearFrom: yearFrom ? Number(yearFrom) : undefined,
        yearTo: yearTo ? Number(yearTo) : undefined,
        country: country.trim() || undefined,
        ageRating: ageRating || undefined,
        sort,
        page,
        limit: PAGE_SIZE,
      })
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch(() => {
        if (!cancelled) setError(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedSearch, genre, genreIdsParam, year, yearFrom, yearTo, country, ageRating, sort, page]);

  // number of pages from the total count
  const totalPages = useMemo(() => (data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1), [data]);

  // changes one filter and goes to the first page
  const setParam = (key: string, value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    if (key === 'genreIds') next.delete('genre');
    setSearchParams(next);
  };

  // switches the page and scrolls up
  const goPage = (p: number) => {
    setParam('page', String(p));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const hasFilters = Boolean(debouncedSearch.trim() || genre || genreIdsParam || year || yearFrom || yearTo || country.trim() || ageRating);

  return (
    <div className="mx-auto max-w-7xl px-4 py-8">
      <header className="mb-6">
        <h1 className="text-2xl font-extrabold text-cinema-text sm:text-3xl">{t('catalog.title')}</h1>
        <p className="mt-1 text-sm text-cinema-muted">
          {data ? t('catalog.foundCount', { count: data.total }) : t('common.loading')}
        </p>
      </header>

      {/* filter bar */}
      <div className="mb-8 grid grid-cols-2 gap-3 rounded-2xl border border-cinema-border bg-cinema-panel/60 p-4 md:grid-cols-3 lg:grid-cols-6">
        <div className="col-span-2 md:col-span-3 lg:col-span-2">
          <label htmlFor="catalog-search" className="mb-1 block text-xs font-semibold text-cinema-muted">{t('catalog.search')}</label>
          <div className="relative">
            <svg className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-cinema-muted" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" strokeLinecap="round" />
            </svg>
            <input
              id="catalog-search"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('catalog.searchPlaceholder')}
              className={`${inputClass} pl-9`}
            />
          </div>
        </div>
        <div>
          <p className="mb-1 block text-xs font-semibold text-cinema-muted">{t('catalog.genre')}</p>
          <details className="relative">
            <summary className={`${inputClass} cursor-pointer`}>{selectedGenreIds.length ? t('catalog.selectedGenres', { count: selectedGenreIds.length }) : t('catalog.allGenres')}</summary>
            <div className="absolute left-0 top-full z-20 mt-2 max-h-72 w-64 overflow-auto rounded-xl border border-cinema-border bg-cinema-panel p-3 shadow-card">
              <p className="mb-2 text-xs text-cinema-muted">{t('catalog.genresHint')}</p>
              {genres.map(g => (
                <label key={g.id} className="flex cursor-pointer items-center gap-2 rounded px-2 py-2 text-sm text-cinema-text hover:bg-cinema-card">
                  <input type="checkbox" checked={selectedGenreIds.includes(g.id)} onChange={() => setParam('genreIds', (selectedGenreIds.includes(g.id) ? selectedGenreIds.filter(id => id !== g.id) : [...selectedGenreIds, g.id]).join(','))} />
                  {g.name}
                </label>
              ))}
              {selectedGenreIds.length > 0 && <button type="button" onClick={() => setParam('genreIds', '')} className="mt-2 text-xs font-semibold text-cinema-accent">{t('catalog.reset')}</button>}
            </div>
          </details>
        </div>
        <div className="col-span-2 grid grid-cols-2 gap-2">
          <div>
            <label htmlFor="catalog-year-from" className="mb-1 block text-xs font-semibold text-cinema-muted">{t('catalog.yearFrom')}</label>
            <input
              id="catalog-year-from"
              type="number"
              min={1900}
              max={2030}
              value={yearFrom}
              onChange={(e) => setParam('yearFrom', e.target.value)}
              placeholder={t('catalog.anyYear')}
              className={inputClass}
            />
          </div>
          <div>
            <label htmlFor="catalog-year-to" className="mb-1 block text-xs font-semibold text-cinema-muted">{t('catalog.yearTo')}</label>
            <input
              id="catalog-year-to"
              type="number"
              min={1900}
              max={2030}
              value={yearTo}
              onChange={(e) => setParam('yearTo', e.target.value)}
              placeholder={t('catalog.anyYear')}
              className={inputClass}
            />
          </div>
        </div>
        <div className="col-span-2 md:col-span-1">
          <label htmlFor="catalog-country" className="mb-1 block text-xs font-semibold text-cinema-muted">{t('catalog.country')}</label>
          <select id="catalog-country" value={country} onChange={(e) => setParam('country', e.target.value)} className={inputClass}>
            <option value="">{t('catalog.anyCountry')}</option>
            {countries.map((c) => (
              <option key={c.id} value={c.name}>{c.name}</option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="catalog-age-rating" className="mb-1 block text-xs font-semibold text-cinema-muted">{t('catalog.ageRating')}</label>
          <select id="catalog-age-rating" value={ageRating} onChange={(e) => setParam('ageRating', e.target.value)} className={inputClass}>
            <option value="">{t('catalog.anyRating')}</option>
            {AGE_RATINGS.map((r) => (
              <option key={r} value={r}>{r}</option>
            ))}
          </select>
        </div>
        <div className="col-span-2 md:col-span-1 lg:col-span-2 lg:col-start-6">
          <label htmlFor="catalog-sort" className="mb-1 block text-xs font-semibold text-cinema-muted">{t('catalog.sort')}</label>
          <div className="flex gap-2">
            <select id="catalog-sort" value={sort} onChange={(e) => setParam('sort', e.target.value)} className={inputClass}>
              <option value="popularity">{t('catalog.sortPopularity')}</option>
              <option value="rating">{t('catalog.sortRating')}</option>
              <option value="newest">{t('catalog.sortNewest')}</option>
            </select>
            {hasFilters && (
              <button
                type="button"
                onClick={() => { setSearch(''); setSearchParams({}); }}
                className="shrink-0 cursor-pointer rounded-lg border border-cinema-border px-3 text-xs font-semibold text-cinema-muted transition hover:border-cinema-red/50 hover:text-cinema-red"
              >
                {t('catalog.reset')}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* results */}
      <h2 className="sr-only">{t('catalog.results')}</h2>
      {error ? (
        <EmptyState icon={<TriangleAlert size={40} aria-hidden="true" className="inline-block shrink-0 align-middle" />} title={t('errors.server')} />
      ) : loading ? (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className="overflow-hidden rounded-xl border border-cinema-border bg-cinema-card">
              <div className="aspect-[2/3] w-full animate-pulse bg-cinema-panel" />
            </div>
          ))}
        </div>
      ) : !data || data.items.length === 0 ? (
        <EmptyState title={t('catalog.noResults')} subtitle={t('catalog.noResultsHint')} />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {data.items.map((m) => (
              <div key={m.id} className="flex">
                <MovieCard movie={m} />
              </div>
            ))}
          </div>

          {/* pagination */}
          {totalPages > 1 && (
            <nav className="mt-10 flex items-center justify-center gap-2" aria-label={t('catalog.pagination')}>
              <button
                type="button"
                disabled={page <= 1}
                onClick={() => goPage(page - 1)}
                className="cursor-pointer rounded-lg border border-cinema-border px-3 py-2 text-sm text-cinema-soft transition hover:border-cinema-amber/60 disabled:cursor-default disabled:opacity-30"
              >
                <ArrowLeft size={16} aria-hidden="true" className="inline-block shrink-0 align-middle" /> {t('catalog.prev')}
              </button>
              {Array.from({ length: totalPages }, (_, i) => i + 1)
                .filter((p) => p === 1 || p === totalPages || Math.abs(p - page) <= 1)
                .map((p, idx, arr) => (
                  <span key={p} className="flex items-center gap-2">
                    {idx > 0 && p - arr[idx - 1] > 1 && <span className="text-cinema-muted">…</span>}
                    <button
                      type="button"
                      onClick={() => goPage(p)}
                      aria-current={p === page ? 'page' : undefined}
                      className={`h-9 w-9 cursor-pointer rounded-lg text-sm font-bold transition ${
                        p === page ? 'bg-cinema-amber text-cinema-ink' : 'border border-cinema-border text-cinema-soft hover:border-cinema-amber/60'
                      }`}
                    >
                      {p}
                    </button>
                  </span>
                ))}
              <button
                type="button"
                disabled={page >= totalPages}
                onClick={() => goPage(page + 1)}
                className="cursor-pointer rounded-lg border border-cinema-border px-3 py-2 text-sm text-cinema-soft transition hover:border-cinema-amber/60 disabled:cursor-default disabled:opacity-30"
              >
                {t('catalog.next')} <ArrowRight size={16} aria-hidden="true" className="inline-block shrink-0 align-middle" />
              </button>
            </nav>
          )}
          {loading && data && <div className="mt-6 flex justify-center"><Spinner /></div>}
        </>
      )}
    </div>
  );
}
