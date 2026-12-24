'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/contexts/AuthContext';
import api from '@/lib/api';
import { getErrorMessage } from '@/utils/error';

export default function DeleteAccountSection() {
  const router = useRouter();
  const { logout } = useAuth();
  const [showConfirm, setShowConfirm] = useState(false);
  const [error, setError] = useState('');

  const handleDelete = async () => {
    try {
      await api.delete('/users/me');
      const loggedOut = await logout();
      if (loggedOut) {
        router.push('/');
        // 이미 받아 둔 메인 화면에 탈퇴 전 닉네임이 남지 않게 한다.
        router.refresh();
      }
    } catch (err) {
      setError(getErrorMessage(err));
    }
  };

  return (
    <div className="rounded-xl border border-red-500/20 bg-white/[0.02] p-5">
      <h2 className="mb-2 text-sm font-semibold text-red-400">회원 탈퇴</h2>
      <p className="mb-4 text-xs text-white/40">
        탈퇴하면 복구할 수 없습니다. 작성한 리뷰는 익명으로 유지됩니다.
      </p>

      {error && (
        <p className="mb-3 text-sm text-red-400">{error}</p>
      )}

      {showConfirm ? (
        <div className="flex gap-3">
          <button
            onClick={handleDelete}
            className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:opacity-90 transition-opacity"
          >
            정말 탈퇴합니다
          </button>
          <button
            onClick={() => setShowConfirm(false)}
            className="rounded-lg border border-white/10 px-4 py-2 text-sm font-medium text-white/50 hover:bg-white/5 transition-colors"
          >
            취소
          </button>
        </div>
      ) : (
        <button
          onClick={() => setShowConfirm(true)}
          className="rounded-lg border border-red-500/30 px-4 py-2 text-sm font-medium text-red-400 hover:bg-red-500/10 transition-colors"
        >
          회원 탈퇴
        </button>
      )}
    </div>
  );
}
