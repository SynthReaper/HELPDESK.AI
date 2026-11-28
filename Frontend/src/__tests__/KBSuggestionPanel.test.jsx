// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import KBSuggestionPanel from '../user/components/KBSuggestionPanel';
import { api } from '../services/api';

vi.mock('../services/api', () => ({
    api: {
        getKbSuggestions: vi.fn(),
        logSelfServiceResolution: vi.fn(),
    },
}));

vi.mock('framer-motion', () => ({
    AnimatePresence: ({ children }) => <>{children}</>,
    motion: {
        section: ({ children, initial: _i, animate: _a, exit: _e, transition: _t, ...props }) => (
            <section {...props}>{children}</section>
        ),
        div: ({ children, initial: _i, animate: _a, exit: _e, transition: _t, ...props }) => (
            <div {...props}>{children}</div>
        ),
    },
}));

const MOCK_ARTICLES = [
    {
        id: 'kb-008',
        title: 'Password Reset Self-Service Guide',
        category: 'Account',
        relevance_score: 0.88,
        snippet: 'Go to the company SSO login page and select Forgot Password.',
        steps: [
            'Go to the company SSO login page and select Forgot Password.',
            'Verify your identity via your registered email or phone.',
            'Wait a few minutes for the change to sync across tools.',
        ],
    },
    {
        id: 'kb-001',
        title: 'VPN Authentication Error 401 — How to Fix',
        category: 'Network',
        relevance_score: 0.62,
        snippet: 'Clear saved VPN credentials and reconnect.',
        steps: ['Confirm your password has not expired.', 'Clear saved VPN credentials.'],
    },
];

describe('KBSuggestionPanel (Issue #4189)', () => {
    let container;
    let root;

    beforeEach(() => {
        globalThis.IS_REACT_ACT_ENVIRONMENT = true;
        vi.useFakeTimers();
        vi.clearAllMocks();
        api.getKbSuggestions.mockResolvedValue({ suggestions: MOCK_ARTICLES });
        api.logSelfServiceResolution.mockResolvedValue({ success: true, deflected: true });
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => {
            root.unmount();
        });
        container.remove();
        vi.useRealTimers();
    });

    const renderPanel = (props) => {
        act(() => {
            root.render(<KBSuggestionPanel {...props} />);
        });
    };

    it('debounces KB queries by 300ms and ignores queries shorter than 8 chars', async () => {
        renderPanel({ issueText: 'forgot', onDeflect: vi.fn() });

        await act(async () => {
            vi.advanceTimersByTime(350);
        });
        expect(api.getKbSuggestions).not.toHaveBeenCalled();

        renderPanel({ issueText: 'forgot pass', onDeflect: vi.fn() });
        await act(async () => {
            vi.advanceTimersByTime(150);
        });
        expect(api.getKbSuggestions).not.toHaveBeenCalled();

        renderPanel({ issueText: 'forgot password', onDeflect: vi.fn() });
        await act(async () => {
            vi.advanceTimersByTime(299);
        });
        expect(api.getKbSuggestions).not.toHaveBeenCalled();

        await act(async () => {
            vi.advanceTimersByTime(1);
        });
        expect(api.getKbSuggestions).toHaveBeenCalledTimes(1);
        expect(api.getKbSuggestions).toHaveBeenCalledWith(
            'forgot password',
            3,
            expect.objectContaining({ signal: expect.any(AbortSignal) })
        );
    });

    it('renders collapsible step-by-step cards and supports keyboard navigation', async () => {
        renderPanel({ issueText: 'forgot password', onDeflect: vi.fn() });

        await act(async () => {
            vi.advanceTimersByTime(300);
        });

        const buttons = Array.from(container.querySelectorAll('button[aria-expanded]'));
        expect(buttons).toHaveLength(2);
        const [firstHeader, secondHeader] = buttons;

        expect(firstHeader.getAttribute('aria-expanded')).toBe('true');
        expect(secondHeader.getAttribute('aria-expanded')).toBe('false');
        expect(container.textContent).toContain('Go to the company SSO login page');

        firstHeader.focus();
        await act(async () => {
            firstHeader.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        });
        expect(document.activeElement).toBe(secondHeader);

        await act(async () => {
            secondHeader.click();
        });
        expect(secondHeader.getAttribute('aria-expanded')).toBe('true');
        expect(firstHeader.getAttribute('aria-expanded')).toBe('false');
    });

    it('logs deflection and triggers onDeflect when clicking "This solved my issue"', async () => {
        const onDeflect = vi.fn();
        renderPanel({ issueText: 'forgot password', onDeflect });

        await act(async () => {
            vi.advanceTimersByTime(300);
        });

        const solveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent.includes('This solved my issue')
        );
        expect(solveBtn).toBeTruthy();

        await act(async () => {
            solveBtn.click();
        });

        expect(api.logSelfServiceResolution).toHaveBeenCalledWith({
            articleId: 'kb-008',
            queryText: 'forgot password',
            feedback: 'deflected',
        });
        expect(onDeflect).toHaveBeenCalledWith(MOCK_ARTICLES[0], 'forgot password');
    });

    it('does not reset form when feedback_recorded is false', async () => {
        const onDeflect = vi.fn();
        renderPanel({ issueText: 'forgot password', onDeflect });

        await act(async () => {
            vi.advanceTimersByTime(300);
        });

        api.logSelfServiceResolution.mockResolvedValueOnce({
            success: true,
            feedback_recorded: false,
        });

        const solveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent.includes('This solved my issue')
        );

        await act(async () => {
            solveBtn.click();
        });

        expect(onDeflect).not.toHaveBeenCalled();
        expect(container.textContent).toContain('Could not record self-service resolution');
    });

    it('keeps current suggestions when parent preserves an edited draft (onDeflect returns false)', async () => {
        const onDeflect = vi.fn().mockReturnValue(false);
        renderPanel({ issueText: 'forgot password', onDeflect });

        await act(async () => {
            vi.advanceTimersByTime(300);
        });

        const solveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent.includes('This solved my issue')
        );

        await act(async () => {
            solveBtn.click();
        });

        expect(onDeflect).toHaveBeenCalledWith(MOCK_ARTICLES[0], 'forgot password');
        expect(container.textContent).toContain('Password Reset Self-Service Guide');
    });

    it('disables solved and not-helpful actions while edited query differs from matchedQuery', async () => {
        const onDeflect = vi.fn();
        renderPanel({ issueText: 'forgot password', onDeflect });

        await act(async () => {
            vi.advanceTimersByTime(300);
        });

        // User edits description to a new query before the next debounced response finishes
        renderPanel({ issueText: 'printer offline on third floor', onDeflect });

        const solveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent.includes('This solved my issue')
        );
        const notHelpfulBtn = Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent.includes('Not helpful')
        );

        expect(solveBtn.disabled).toBe(true);
        expect(notHelpfulBtn.disabled).toBe(true);
    });

    it('records a single viewed interaction when first article auto-expands', async () => {
        renderPanel({ issueText: 'forgot password', onDeflect: vi.fn() });

        await act(async () => {
            vi.advanceTimersByTime(300);
        });

        expect(api.logSelfServiceResolution).toHaveBeenCalledTimes(1);
        expect(api.logSelfServiceResolution).toHaveBeenCalledWith({
            articleId: 'kb-008',
            queryText: 'forgot password',
            feedback: 'viewed',
        });

        // Collapse and reopen first card should not duplicate viewed feedback
        const firstHeader = container.querySelector('button[aria-expanded]');
        await act(async () => {
            firstHeader.click();
        });
        await act(async () => {
            firstHeader.click();
        });

        expect(api.logSelfServiceResolution).toHaveBeenCalledTimes(1);
    });

    it('reopens panel after dismiss when query changes A -> B -> A', async () => {
        renderPanel({ issueText: 'forgot password', onDeflect: vi.fn() });

        await act(async () => {
            vi.advanceTimersByTime(300);
        });

        const dismissBtn = container.querySelector('button[aria-label="Dismiss suggested solutions"]');
        expect(dismissBtn).toBeTruthy();

        await act(async () => {
            dismissBtn.click();
            vi.advanceTimersByTime(250);
        });
        expect(container.querySelector('[role="region"][aria-label="Suggested self-service solutions"]')).toBeNull();

        // Edit to B
        renderPanel({ issueText: 'printer offline now', onDeflect: vi.fn() });
        await act(async () => {
            vi.advanceTimersByTime(300);
        });
        expect(container.querySelector('[role="region"][aria-label="Suggested self-service solutions"]')).toBeTruthy();

        // Return to A — should still be open, not stuck dismissed
        renderPanel({ issueText: 'forgot password', onDeflect: vi.fn() });
        await act(async () => {
            vi.advanceTimersByTime(50);
        });
        expect(container.querySelector('[role="region"][aria-label="Suggested self-service solutions"]')).toBeTruthy();
    });
});
