/**
 *  MIT No Attribution
 *
 *  Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 *
 *  Permission is hereby granted, free of charge, to any person obtaining a copy of
 *  the Software without restriction, including without limitation the rights to
 *  use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 *  the Software, and to permit persons to whom the Software is furnished to do so.
 *
 *  THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 *  IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 *  FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 *  AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 *  LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 *  OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 *  SOFTWARE.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../../app/providers/api/ApiProvider';
import { ApiError } from '../../core/api/client';

/** Approval requests time out in minutes, so the inbox refreshes faster than the task list. */
const PENDING_REFRESH_MS = 10_000;

const approvalKeys = {
  pending: ['approvals', 'pending'] as const,
};

export function usePendingApprovals() {
  const api = useApi();
  return useQuery({
    queryKey: approvalKeys.pending,
    queryFn: () => api.listPending(),
    refetchInterval: PENDING_REFRESH_MS,
    // Every answer is a new object, also one that equals the last: "Asked" and "Expires" are read off the
    // clock, and are read again only when the answer the page holds changes.
    structuralSharing: false,
  });
}

export type Decision = { readonly kind: 'approve' } | { readonly kind: 'deny'; readonly reason?: string };

/** A lost response can follow a committed decision. Only an explicit rejection establishes the outcome. */
export function decisionErrorMessage(error: unknown): string {
  if (error instanceof ApiError && [400, 401, 403, 404, 409, 429].includes(error.status)) {
    return `Your answer was not saved: ${error.message}`;
  }
  const detail = error instanceof ApiError && error.status > 0 ? ` ${error.message}` : '';
  return `We could not confirm whether your answer was saved.${detail} Check the task activity before trying again.`;
}

/**
 * Approves or denies one request. `onDecided` runs from the hook, not from `mutate`:
 * refreshing the pending list removes the card that asked, and React Query skips
 * `mutate` callbacks once their component has unmounted.
 */
export function useDecide(taskId: string, requestId: string, onDecided?: (decision: Decision, errorMessage?: string) => void) {
  const api = useApi();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (decision: Decision) => {
      const approved = decision.kind === 'approve';
      const result = approved ? await api.approve(taskId, requestId) : await api.deny(taskId, requestId, decision.reason);
      if (result?.task_id !== taskId || result.request_id !== requestId || result.status !== (approved ? 'APPROVED' : 'DENIED')) {
        throw new Error('The response did not confirm the requested decision.');
      }
      return result;
    },
    onSuccess: (_result, decision) => onDecided?.(decision),
    onError: (error, decision) => onDecided?.(decision, decisionErrorMessage(error)),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey: approvalKeys.pending });
      await queryClient.invalidateQueries({ queryKey: ['tasks'] });
    },
  });
}
