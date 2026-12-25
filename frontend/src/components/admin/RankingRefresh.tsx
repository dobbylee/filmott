'use client';

import { useState } from 'react';
import { RefreshCw, Check, AlertCircle } from 'lucide-react';
import api from '@/lib/api';
import { getErrorMessage } from '@/utils/error';

interface CategoryConfig {
  key: string;
  label: string;
}

const HIGHLIGHTS_KEY = 'streaming-highlights';

const CATEGORIES: CategoryConfig[] = [
  { key: HIGHLIGHTS_KEY, label: 'OTT 인기작·공개 예정작' },
  { key: 'daily-box-office', label: '일별 박스오피스' },
  { key: 'weekly-box-office', label: '주간 박스오피스' },
  { key: 'trending-all-day', label: '트렌딩 일간' },
  { key: 'trending-all-week', label: '트렌딩 주간' },
];

/** OTT 인기작 갱신만 running·failedLists를 돌려준다. */
interface RefreshResult {
  running?: boolean;
  failedLists?: string[];
}

function resultMessage({ running, failedLists }: RefreshResult): string {
  if (running) return '수집 중입니다. 1분쯤 뒤 홈에 반영됩니다.';
  if (failedLists?.length) return `목록 ${failedLists.length}개는 갱신하지 못했습니다.`;
  return '갱신 완료';
}

type ButtonStatus = 'idle' | 'loading' | 'success' | 'error';

interface CategoryState {
  status: ButtonStatus;
  message: string;
}

export default function RankingRefresh() {
  const [states, setStates] = useState<Record<string, CategoryState>>(
    Object.fromEntries(CATEGORIES.map((c) => [c.key, { status: 'idle' as ButtonStatus, message: '' }]))
  );

  const handleRefresh = async (category: string) => {
    setStates((prev) => ({
      ...prev,
      [category]: { status: 'loading', message: '' },
    }));

    try {
      const { data } = await api.post<RefreshResult>(
        category === HIGHLIGHTS_KEY
          ? '/highlights/refresh'
          : `/rankings/refresh/${category}`,
      );
      setStates((prev) => ({
        ...prev,
        [category]: { status: 'success', message: resultMessage(data) },
      }));
      // 3초 후 idle로 복원
      setTimeout(() => {
        setStates((prev) => ({
          ...prev,
          [category]: { status: 'idle', message: '' },
        }));
      }, 3000);
    } catch (err) {
      const message = getErrorMessage(err);
      setStates((prev) => ({
        ...prev,
        [category]: { status: 'error', message },
      }));
    }
  };

  return (
    <section className="rounded-2xl border border-white/10 bg-white/[0.02] p-5">
      <h2 className="mb-4 text-lg font-bold text-white">랭킹 갱신</h2>
      <p className="mb-5 text-sm text-white/40">
        각 카테고리의 랭킹 데이터를 수동으로 갱신합니다.
      </p>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {CATEGORIES.map((category) => {
          const state = states[category.key];
          return (
            <div key={category.key} className="flex flex-col gap-2">
              <button
                onClick={() => handleRefresh(category.key)}
                disabled={state.status === 'loading'}
                className="flex items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-fuchsia-700 to-indigo-600 px-4 py-3 text-sm font-bold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {state.status === 'loading' ? (
                  <RefreshCw className="h-4 w-4 animate-spin" />
                ) : state.status === 'success' ? (
                  <Check className="h-4 w-4" />
                ) : state.status === 'error' ? (
                  <AlertCircle className="h-4 w-4" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
                {category.label}
              </button>
              {state.message && (
                <p
                  className={`text-center text-xs ${
                    state.status === 'success' ? 'text-green-400' : 'text-red-400'
                  }`}
                >
                  {state.message}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
