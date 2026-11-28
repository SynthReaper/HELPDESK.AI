import { useEffect, useRef, useState, useCallback } from 'react';
import { api } from '../services/api';

export const KB_DEBOUNCE_MS = 300;
export const KB_MIN_QUERY_CHARS = 8;

/**
 * Debounced real-time knowledge base search hook for pre-submission deflection.
 *
 * - Debounces input by 300ms
 * - Cancels stale in-flight requests via AbortController
 * - Guards against out-of-order responses with a monotonic request ID
 * - Caches normalized successful queries in memory
 */
export function useDebouncedKBSearch(
    query,
    { debounceMs = KB_DEBOUNCE_MS, minChars = KB_MIN_QUERY_CHARS, limit = 3 } = {}
) {
    const [suggestions, setSuggestions] = useState([]);
    const [matchedQuery, setMatchedQuery] = useState('');
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState(null);

    const requestIdRef = useRef(0);
    const abortControllerRef = useRef(null);
    const cacheRef = useRef(new Map());

    const clearSuggestions = useCallback(() => {
        if (abortControllerRef.current) {
            abortControllerRef.current.abort();
            abortControllerRef.current = null;
        }
        requestIdRef.current += 1;
        setSuggestions([]);
        setMatchedQuery('');
        setIsLoading(false);
        setError(null);
    }, []);

    const trimmed = (query || '').trim().slice(0, 500);
    const isTooShort = trimmed.length < minChars;

    useEffect(() => {
        if (isTooShort) {
            if (abortControllerRef.current) {
                abortControllerRef.current.abort();
                abortControllerRef.current = null;
            }
            requestIdRef.current += 1;
            return undefined;
        }

        const cacheKey = `${trimmed.toLowerCase()}::${limit}`;
        const hasCached = cacheRef.current.has(cacheKey);
        const delayMs = hasCached ? 0 : debounceMs;

        const timerId = setTimeout(async () => {
            if (hasCached) {
                requestIdRef.current += 1;
                setSuggestions(cacheRef.current.get(cacheKey));
                setMatchedQuery(trimmed);
                setIsLoading(false);
                setError(null);
                return;
            }

            if (abortControllerRef.current) {
                abortControllerRef.current.abort();
            }

            const controller = new AbortController();
            abortControllerRef.current = controller;
            const currentRequestId = ++requestIdRef.current;

            setIsLoading(true);
            setError(null);

            try {
                const result = await api.getKbSuggestions(trimmed, limit, {
                    signal: controller.signal,
                });

                if (currentRequestId === requestIdRef.current) {
                    const nextSuggestions = result.suggestions || [];
                    if (!result.error) {
                        cacheRef.current.set(cacheKey, nextSuggestions);
                        setMatchedQuery(trimmed);
                    } else {
                        setMatchedQuery('');
                        setError('Unable to load knowledge base suggestions.');
                    }
                    setSuggestions(nextSuggestions);
                }
            } catch (err) {
                if (err?.name === 'AbortError' || err?.name === 'CanceledError') {
                    return;
                }
                if (currentRequestId === requestIdRef.current) {
                    setError('Unable to load knowledge base suggestions.');
                    setMatchedQuery('');
                    setSuggestions([]);
                }
            } finally {
                if (currentRequestId === requestIdRef.current) {
                    setIsLoading(false);
                }
            }
        }, delayMs);

        return () => {
            clearTimeout(timerId);
            if (abortControllerRef.current) {
                abortControllerRef.current.abort();
            }
        };
    }, [trimmed, isTooShort, debounceMs, limit]);

    return {
        suggestions: isTooShort ? [] : suggestions,
        matchedQuery: isTooShort ? '' : matchedQuery,
        isLoading: isTooShort ? false : isLoading,
        error: isTooShort ? null : error,
        clearSuggestions,
    };
}

export default useDebouncedKBSearch;
