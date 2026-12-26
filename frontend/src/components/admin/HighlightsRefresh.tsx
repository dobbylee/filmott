'use client';

import { useState } from 'react';
import { RefreshCw, Check, AlertCircle } from 'lucide-react';
import api from '@/lib/api';
import { getErrorMessage } from '@/utils/error';

/** POST /api/highlights/refresh */
interface RefreshResult {
  running?: boolean;
  failedLists?: string[];
}

function resultMessage({ running, failedLists }: RefreshResult): string {
  if (running) return '수집 중입니다. 1분쯤 뒤 홈에 반영됩니다.';
  if (failedLists?.length) return `목록 ${failedLists.length}개는 갱신하지 못했습니다.`;
  return '갱신 완료';
}

interface RefreshState {
  status: 'idle' | 'loading' | 'success' | 'error';
  message: string;
}

const IDLE: RefreshState = { status: 'idle', message: '' };

export default function HighlightsRefresh() {
  const [{ status, message }, setState] = useState<RefreshState>(IDLE);

  const handleRefresh = async () => {
    setState({ status: 'loading', message: '' });
    try {
      const { data } = await api.post<RefreshResult>('/highlights/refresh');
      setState({ status: 'success', message: resultMessage(data) });
      // 3초 후 idle로 복원
      setTimeout(() => setState(IDLE), 3000);
    } catch (err) {
      setState({ status: 'error', message: getErrorMessage(err) });
    }
  };

  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-5">
      <h2 className="mb-4 text-lg font-bold text-white">OTT 인기작 갱신</h2>
      <p className="mb-5 text-sm text-white/40">
        홈의 OTT 인기작과 공개 예정작을 지금 다시 수집합니다.
      </p>
      <div className="flex flex-col gap-2 sm:max-w-sm">
        <button
          onClick={handleRefresh}
          disabled={status === 'loading'}
          className="flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-fuchsia-700 to-indigo-600 px-4 py-3 text-sm font-bold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {status === 'success' ? (
            <Check className="h-4 w-4" />
          ) : status === 'error' ? (
            <AlertCircle className="h-4 w-4" />
          ) : (
            <RefreshCw className={`h-4 w-4 ${status === 'loading' ? 'animate-spin' : ''}`} />
          )}
          지금 갱신
        </button>
        {message && (
          <p
            className={`text-center text-xs ${
              status === 'success' ? 'text-green-400' : 'text-red-400'
            }`}
          >
            {message}
          </p>
        )}
      </div>
    </section>
  );
}
