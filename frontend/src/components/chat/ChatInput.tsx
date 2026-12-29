'use client';

import { useState, useRef, useCallback, useEffect } from 'react';
import { Send } from 'lucide-react';
import {
  MAX_CHAT_MESSAGE_LENGTH,
  truncateChatMessage,
} from '@/lib/chat-constraints';

interface ChatInputProps {
  onSend: (message: string) => void;
  disabled?: boolean;
  initialText?: string;
}

export default function ChatInput({
  onSend,
  disabled = false,
  initialText = '',
}: ChatInputProps) {
  const [text, setText] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const autoResize = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    // max 3줄 (약 72px)
    const maxHeight = 72;
    el.style.height = `${Math.min(el.scrollHeight, maxHeight)}px`;
  }, []);

  useEffect(() => {
    if (!initialText) return;

    const frameId = requestAnimationFrame(() => {
      setText(
        (currentText) => currentText || truncateChatMessage(initialText),
      );
      autoResize();
      textareaRef.current?.focus();
    });

    return () => cancelAnimationFrame(frameId);
  }, [autoResize, initialText]);

  const handleSubmit = () => {
    const trimmed = text.trim();
    if (!trimmed || disabled) return;
    onSend(trimmed);
    setText('');
    // blur()로 모바일에서 확대된 화면을 되돌린다.
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.blur();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const canSend = text.trim().length > 0 && !disabled;

  return (
    <div className="flex items-center gap-2 rounded-2xl border border-white/10 bg-white/5 px-3 py-2">
      <textarea
        ref={textareaRef}
        value={text}
        onChange={(e) => {
          setText(truncateChatMessage(e.target.value));
          autoResize();
        }}
        onKeyDown={handleKeyDown}
        placeholder="메시지를 입력하세요."
        disabled={disabled}
        maxLength={MAX_CHAT_MESSAGE_LENGTH}
        rows={1}
        className="flex-1 resize-none bg-transparent text-base text-white placeholder-white/40 outline-none disabled:opacity-50 leading-8"
        style={{ minHeight: '32px' }}
      />
      <button
        onClick={handleSubmit}
        disabled={!canSend}
        className={`flex-shrink-0 flex items-center justify-center w-8 h-8 rounded-full transition-all ${
          canSend
            ? 'bg-gradient-to-br from-fuchsia-700 to-indigo-600 text-white shadow-[0_0_10px_rgba(192,38,211,0.4)] hover:shadow-[0_0_20px_rgba(192,38,211,0.6)]'
            : 'bg-white/5 text-white/20'
        }`}
        aria-label="전송"
      >
        <Send className="w-4 h-4" />
      </button>
    </div>
  );
}
