import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { finalize } from 'rxjs/operators';

const MAX_ENTRIES = 200;

/**
 * Short in-memory cache of the public (guest) catalog data. Concurrent requests
 * for the same key share one database load. Admin changes and ratings clear it,
 * other changes (views, transcoding) become visible when an entry expires.
 * CATALOG_CACHE_TTL_MS=0 turns it off.
 */
@Injectable()
export class CatalogCache {
  private readonly entries = new Map<string, { expires: number; value: Promise<unknown> }>();

  private ttl(): number {
    const value = Number(process.env.CATALOG_CACHE_TTL_MS ?? 5000);
    return Number.isFinite(value) && value > 0 ? value : 0;
  }

  get<T>(key: string, load: () => Promise<T>): Promise<T> {
    const ttl = this.ttl();
    if (!ttl) return load();
    const now = Date.now();
    const hit = this.entries.get(key);
    if (hit && hit.expires > now) return hit.value as Promise<T>;
    this.entries.delete(key);
    // Search strings are user input, so the number of keys has to be bounded.
    if (this.entries.size >= MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value as string);
    const value = load();
    const entry = { expires: now + ttl, value };
    this.entries.set(key, entry);
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return value;
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Clears the catalog cache after every request that may change the catalog. */
@Injectable()
export class CatalogCacheInvalidator implements NestInterceptor {
  constructor(private readonly cache: CatalogCache) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const { method } = context.switchToHttp().getRequest<{ method: string }>();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next.handle();
    return next.handle().pipe(finalize(() => this.cache.clear()));
  }
}
