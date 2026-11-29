// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CreateTicket from '../user/pages/CreateTicket';
import { api } from '../services/api';

const mockNavigate = vi.hoisted(() => vi.fn());
const voiceState = vi.hoisted(() => ({ recognitionInstance: null }));

vi.mock('react-router-dom', () => ({
    useNavigate: () => mockNavigate,
}));

vi.mock('../services/translationService', () => ({
    translateText: vi.fn((text) => Promise.resolve(text)),
    SUPPORTED_LANGUAGES: [{ code: 'en', label: 'English' }],
}));

vi.mock('tesseract.js', () => ({
    default: { recognize: vi.fn().mockResolvedValue({ data: { text: '' } }) },
}));

vi.mock('../services/api', () => ({
    api: {
        getKbSuggestions: vi.fn(),
        logSelfServiceResolution: vi.fn(),
    },
}));

vi.mock('framer-motion', () => ({
    AnimatePresence: ({ children }) => <>{children}</>,
    motion: {
        div: ({ children, initial: _i, animate: _a, exit: _e, transition: _t, ...props }) => (
            <div {...props}>{children}</div>
        ),
        section: ({ children, initial: _i, animate: _a, exit: _e, transition: _t, ...props }) => (
            <section {...props}>{children}</section>
        ),
        span: ({ children, initial: _i, animate: _a, exit: _e, transition: _t, ...props }) => (
            <span {...props}>{children}</span>
        ),
    },
}));

describe('CreateTicket voice + deflection regression (Issue #4189)', () => {
    let container;
    let root;

    beforeEach(() => {
        globalThis.IS_REACT_ACT_ENVIRONMENT = true;
        vi.useFakeTimers();
        vi.clearAllMocks();
        voiceState.recognitionInstance = null;

        api.getKbSuggestions.mockResolvedValue({
            suggestions: [
                {
                    id: 'kb-008',
                    title: 'Password Reset Self-Service Guide',
                    category: 'Account',
                    relevance_score: 0.9,
                    steps: ['Reset via SSO portal.'],
                },
            ],
        });

        window.SpeechRecognition = class MockSpeechRecognition {
            constructor() {
                voiceState.recognitionInstance = this;
            }
            start() {}
            stop() {}
        };
        window.AudioContext = class MockAudioContext {
            createMediaStreamSource() {
                return { connect: vi.fn() };
            }
            createAnalyser() {
                return { fftSize: 64, frequencyBinCount: 16, getByteFrequencyData: vi.fn() };
            }
            close() {}
        };
        window.MediaRecorder = class MockMediaRecorder {
            constructor() {
                this.state = 'inactive';
            }
            start() {
                this.state = 'recording';
            }
            stop() {
                this.state = 'inactive';
            }
        };
        Object.defineProperty(navigator, 'mediaDevices', {
            configurable: true,
            value: {
                getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }),
            },
        });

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

    it('preserves a committed voice edit when a pending deflection resolves', async () => {
        let resolveDeflect;
        api.logSelfServiceResolution.mockImplementation(({ feedback }) => {
            if (feedback === 'deflected') {
                return new Promise((resolve) => {
                    resolveDeflect = resolve;
                });
            }
            return Promise.resolve({ success: true, feedback_recorded: true });
        });

        act(() => {
            root.render(<CreateTicket />);
        });

        const textarea = container.querySelector('textarea');
        expect(textarea).toBeTruthy();

        // Type initial issue and wait for 300ms debounced suggestions
        await act(async () => {
            const setter = Object.getOwnPropertyDescriptor(
                window.HTMLTextAreaElement.prototype,
                'value'
            ).set;
            setter.call(textarea, 'forgot password');
            textarea.dispatchEvent(new Event('input', { bubbles: true }));
            vi.advanceTimersByTime(300);
        });

        const solveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
            b.textContent.includes('This solved my issue')
        );
        expect(solveBtn).toBeTruthy();

        // Start deflection (stays pending)
        await act(async () => {
            solveBtn.click();
        });

        // Start voice dictation and commit a voice edit while deflection is pending
        const micBtn = Array.from(container.querySelectorAll('button')).find((b) =>
            b.closest('.from-emerald-50\\/50')
        );
        expect(micBtn).toBeTruthy();
        await act(async () => {
            micBtn.click();
        });

        expect(voiceState.recognitionInstance).toBeTruthy();
        await act(async () => {
            voiceState.recognitionInstance.onresult({
                resultIndex: 0,
                results: [{ isFinal: true, 0: { transcript: 'and printer offline' } }],
            });
        });

        expect(textarea.value).toContain('and printer offline');

        // Resolve the earlier pending deflection — edited text must remain intact
        await act(async () => {
            resolveDeflect({ success: true, feedback_recorded: true });
        });

        expect(textarea.value).toContain('and printer offline');
    });
});
