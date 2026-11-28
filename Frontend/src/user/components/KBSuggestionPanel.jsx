import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
    BookOpen,
    CheckCircle2,
    ChevronDown,
    Loader2,
    Sparkles,
    ThumbsDown,
    X,
} from 'lucide-react';
import { Card } from '../../components/ui/card';
import { Button } from '../../components/ui/button';
import { api } from '../../services/api';
import { useDebouncedKBSearch, KB_DEBOUNCE_MS, KB_MIN_QUERY_CHARS } from '../../hooks/useDebouncedKBSearch';

/**
 * Interactive pre-submission self-service deflection widget.
 *
 * Debounces user input by 300ms, fetches top 3 KB solutions, renders
 * accessible collapsible step-by-step guides, and supports one-click
 * ticket cancellation ("This solved my issue") without creating a ticket.
 */
const KBSuggestionPanel = ({
    issueText,
    onDeflect,
    onDismiss,
    inputRef,
    isSubmitting = false,
    onDeflectingChange,
}) => {
    const baseId = useId();
    const normalizedIssue = (issueText || '').trim().slice(0, 500);

    const [expandedState, setExpandedState] = useState({ suggestionsRef: null, id: undefined });
    const [dismissedQuery, setDismissedQuery] = useState(null);
    const [deflectingId, setDeflectingId] = useState(null);
    const [deflectErrorState, setDeflectErrorState] = useState({ query: '', message: '' });
    const [dismissedArticlesState, setDismissedArticlesState] = useState({ query: '', ids: [] });
    const viewedIdsRef = useRef(new Set());
    const headerRefs = useRef([]);

    const { suggestions, matchedQuery, isLoading, clearSuggestions } = useDebouncedKBSearch(issueText, {
        debounceMs: KB_DEBOUNCE_MS,
        minChars: KB_MIN_QUERY_CHARS,
        limit: 3,
    });

    const dismissed =
        normalizedIssue.length >= KB_MIN_QUERY_CHARS && dismissedQuery === normalizedIssue;
    const deflectError =
        deflectErrorState.query === normalizedIssue ? deflectErrorState.message : '';
    const dismissedArticleIds = useMemo(
        () => (dismissedArticlesState.query === normalizedIssue ? dismissedArticlesState.ids : []),
        [dismissedArticlesState, normalizedIssue]
    );

    const visibleSuggestions = useMemo(
        () => suggestions.filter((s) => !dismissedArticleIds.includes(String(s.id))),
        [suggestions, dismissedArticleIds]
    );

    const expandedId =
        expandedState.suggestionsRef === suggestions
            ? expandedState.id
            : (suggestions[0]?.id ?? null);

    const isQueryStale = Boolean(matchedQuery && normalizedIssue !== matchedQuery);
    const shouldShow = !dismissed && (isLoading || visibleSuggestions.length > 0);

    // Record view only when the panel and expanded article are actually visible
    useEffect(() => {
        if (!shouldShow || isLoading || !expandedId) {
            return;
        }
        const activeArticle = visibleSuggestions.find((s) => s.id === expandedId);
        if (!activeArticle || viewedIdsRef.current.has(String(activeArticle.id))) {
            return;
        }
        viewedIdsRef.current.add(String(activeArticle.id));
        api.logSelfServiceResolution({
            articleId: activeArticle.id,
            queryText: matchedQuery || normalizedIssue,
            feedback: 'viewed',
        });
    }, [shouldShow, isLoading, expandedId, visibleSuggestions, matchedQuery, normalizedIssue]);

    const handleToggleCard = (article) => {
        const nextId = expandedId === article.id ? null : article.id;
        setExpandedState({ suggestionsRef: suggestions, id: nextId });
    };

    const handleThisSolvedIt = async (article) => {
        if (isSubmitting || deflectingId !== null || isQueryStale) {
            return;
        }
        const queryAtClick = issueText;
        const feedbackQuery = matchedQuery || normalizedIssue;
        setDeflectErrorState({ query: normalizedIssue, message: '' });
        setDeflectingId(article.id);
        onDeflectingChange?.(true);
        try {
            const result = await api.logSelfServiceResolution({
                articleId: article.id,
                queryText: feedbackQuery,
                feedback: 'deflected',
            });
            if (!result?.success || result?.feedback_recorded === false) {
                setDeflectErrorState({
                    query: normalizedIssue,
                    message:
                        'Could not record self-service resolution. Please try again or submit your ticket.',
                });
                return;
            }
            const didReset = onDeflect?.(article, queryAtClick);
            if (didReset !== false) {
                clearSuggestions();
                setExpandedState({ suggestionsRef: suggestions, id: null });
            }
        } finally {
            setDeflectingId(null);
            onDeflectingChange?.(false);
        }
    };

    const handleNotHelpful = async (article) => {
        if (isQueryStale) {
            return;
        }
        setDismissedArticlesState((prev) => ({
            query: normalizedIssue,
            ids:
                prev.query === normalizedIssue
                    ? [...prev.ids, String(article.id)]
                    : [String(article.id)],
        }));
        await api.logSelfServiceResolution({
            articleId: article.id,
            queryText: matchedQuery || normalizedIssue,
            feedback: 'not_helpful',
        });
    };

    const handleDismissPanel = () => {
        setDismissedQuery(normalizedIssue);
        onDismiss?.();
        inputRef?.current?.focus();
    };

    const handleHeaderKeyDown = (e, index, article) => {
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            const nextIndex = (index + 1) % visibleSuggestions.length;
            headerRefs.current[nextIndex]?.focus();
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            const prevIndex = (index - 1 + visibleSuggestions.length) % visibleSuggestions.length;
            headerRefs.current[prevIndex]?.focus();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            if (expandedId === article.id) {
                setExpandedState({ suggestionsRef: suggestions, id: null });
            } else {
                handleDismissPanel();
            }
        }
    };

    return (
        <AnimatePresence mode="wait">
            {shouldShow && (
                <motion.section
                    key="kb-suggestion-panel"
                    role="region"
                    aria-label="Suggested self-service solutions"
                    aria-busy={isLoading}
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -8 }}
                    transition={{ duration: 0.2 }}
                    className="w-full"
                >
                    <div className="sr-only" aria-live="polite">
                        {isLoading
                            ? 'Searching knowledge base for solutions.'
                            : `${visibleSuggestions.length} suggested solution${visibleSuggestions.length === 1 ? '' : 's'} found.`}
                    </div>

                    <Card className="p-5 bg-white border border-emerald-200/80 shadow-sm rounded-3xl relative">
                        <div className="flex items-start justify-between gap-3 mb-4">
                            <div className="flex items-center gap-2.5">
                                <div className="p-1.5 bg-emerald-100 text-emerald-600 rounded-xl shrink-0">
                                    {isLoading ? (
                                        <Loader2 className="w-4 h-4 animate-spin" />
                                    ) : (
                                        <Sparkles className="w-4 h-4" />
                                    )}
                                </div>
                                <div>
                                    <h3 className="text-sm font-bold text-gray-900">
                                        {isLoading ? 'Checking knowledge base…' : 'Possible Instant Fixes'}
                                    </h3>
                                    <p className="text-xs text-gray-500">
                                        Try these steps before submitting a ticket
                                    </p>
                                </div>
                            </div>

                            <button
                                type="button"
                                onClick={handleDismissPanel}
                                className="p-1.5 rounded-full text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                                aria-label="Dismiss suggested solutions"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>

                        {isLoading && visibleSuggestions.length === 0 ? (
                            <div className="space-y-2.5" aria-hidden="true">
                                {[0, 1, 2].map((idx) => (
                                    <div
                                        key={idx}
                                        className="h-16 rounded-2xl bg-gray-100 animate-pulse border border-gray-100"
                                    />
                                ))}
                            </div>
                        ) : (
                            <div className="space-y-3">
                                {visibleSuggestions.map((article, index) => {
                                    const isOpen = expandedId === article.id;
                                    const headerId = `${baseId}-header-${index}`;
                                    const panelId = `${baseId}-panel-${index}`;
                                    const steps =
                                        Array.isArray(article.steps) && article.steps.length > 0
                                            ? article.steps
                                            : article.snippet
                                              ? [article.snippet]
                                              : [];
                                    const matchPercent =
                                        typeof article.relevance_score === 'number'
                                            ? Math.min(99, Math.max(50, Math.round(article.relevance_score * 100)))
                                            : null;

                                    return (
                                        <div
                                            key={article.id}
                                            className={`rounded-2xl border transition-colors ${
                                                isOpen
                                                    ? 'border-emerald-300 bg-emerald-50/40'
                                                    : 'border-gray-200 bg-gray-50/50 hover:border-emerald-200'
                                            }`}
                                        >
                                            <button
                                                ref={(el) => {
                                                    headerRefs.current[index] = el;
                                                }}
                                                id={headerId}
                                                type="button"
                                                aria-expanded={isOpen}
                                                aria-controls={panelId}
                                                onClick={() => handleToggleCard(article)}
                                                onKeyDown={(e) => handleHeaderKeyDown(e, index, article)}
                                                className="w-full text-left p-3.5 flex items-start justify-between gap-3 rounded-2xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                                            >
                                                <div className="flex items-start gap-2.5 min-w-0">
                                                    <BookOpen className="w-4 h-4 text-emerald-600 mt-0.5 shrink-0" />
                                                    <div className="min-w-0">
                                                        <p className="text-sm font-bold text-gray-900 leading-snug">
                                                            {article.title}
                                                        </p>
                                                        <div className="flex flex-wrap items-center gap-1.5 mt-1">
                                                            {article.category && (
                                                                <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-white border border-gray-200 text-gray-600">
                                                                    {article.category}
                                                                </span>
                                                            )}
                                                            {matchPercent !== null && (
                                                                <span className="text-[11px] font-semibold text-emerald-700">
                                                                    {matchPercent}% match
                                                                </span>
                                                            )}
                                                        </div>
                                                    </div>
                                                </div>

                                                <ChevronDown
                                                    className={`w-4 h-4 text-gray-500 shrink-0 mt-1 transition-transform duration-200 ${
                                                        isOpen ? 'rotate-180 text-emerald-600' : ''
                                                    }`}
                                                />
                                            </button>

                                            <AnimatePresence initial={false}>
                                                {isOpen && (
                                                    <motion.div
                                                        id={panelId}
                                                        role="region"
                                                        aria-labelledby={headerId}
                                                        initial={{ opacity: 0, height: 0 }}
                                                        animate={{ opacity: 1, height: 'auto' }}
                                                        exit={{ opacity: 0, height: 0 }}
                                                        transition={{ duration: 0.2 }}
                                                        className="overflow-hidden"
                                                    >
                                                        <div className="px-4 pb-4 pt-1 border-t border-emerald-100/80 space-y-3">
                                                            {steps.length > 0 && (
                                                                <ol className="space-y-2 text-xs text-gray-700 list-decimal list-inside">
                                                                    {steps.map((step, stepIdx) => (
                                                                        <li key={stepIdx} className="leading-relaxed">
                                                                            <span>{step}</span>
                                                                        </li>
                                                                    ))}
                                                                </ol>
                                                            )}

                                                            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                                                                <Button
                                                                    type="button"
                                                                    size="sm"
                                                                    disabled={isSubmitting || deflectingId !== null || isQueryStale}
                                                                    onClick={() => handleThisSolvedIt(article)}
                                                                    className="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs rounded-xl px-3 py-2 flex items-center gap-1.5 border-none shadow-sm focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-50"
                                                                >
                                                                    {deflectingId === article.id ? (
                                                                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                                                                    ) : (
                                                                        <CheckCircle2 className="w-3.5 h-3.5" />
                                                                    )}
                                                                    This solved my issue — Cancel Ticket
                                                                </Button>

                                                                <button
                                                                    type="button"
                                                                    disabled={isQueryStale}
                                                                    onClick={() => handleNotHelpful(article)}
                                                                    className="inline-flex items-center gap-1 text-xs font-medium text-gray-500 hover:text-gray-700 px-2 py-1.5 rounded-lg hover:bg-white transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 disabled:opacity-50"
                                                                >
                                                                    <ThumbsDown className="w-3.5 h-3.5" />
                                                                    Not helpful
                                                                </button>
                                                            </div>
                                                        </div>
                                                    </motion.div>
                                                )}
                                            </AnimatePresence>
                                        </div>
                                    );
                                })}
                            </div>
                        )}

                        {deflectError && (
                            <p role="alert" className="text-xs text-red-600 mt-3 font-medium">
                                {deflectError}
                            </p>
                        )}

                        <p className="text-[11px] text-gray-400 mt-4">
                            Still stuck? Continue filling out the form to submit your ticket as usual.
                        </p>
                    </Card>
                </motion.section>
            )}
        </AnimatePresence>
    );
};

export default KBSuggestionPanel;
