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

import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { renderRoute } from '../../helpers/render';
import { mockData, server, TEST_API_BASE } from '../../helpers/server';

describe('useDecide', () => {
  // Shown red: treated ambiguous errors as unsaved or accepted mismatched confirmations (seeded locally on 007745f6, 2026-12-16)
  it.each([
    ['lost connection', () => HttpResponse.error()],
    ['gateway timeout', () => new HttpResponse(null, { status: 504 })],
    ['unreadable acceptance', () => HttpResponse.text('incomplete', { status: 202 })],
    ['missing decision', () => HttpResponse.json({ data: {} }, { status: 202 })],
    ['decision for another request', () => HttpResponse.json({
      data: { task_id: mockData.pending[0]?.task_id, request_id: 'another-request', status: 'APPROVED' },
    }, { status: 202 })],
  ] as const)('reports an unconfirmed decision for %s even when the request disappears', async (_case, reply) => {
    server.use(http.post(`${TEST_API_BASE}/tasks/:taskId/approve`, () => {
      const response = reply();
      mockData.pending = [];
      return response;
    }));
    renderRoute('/approvals');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('No approval requests right now.')).toBeInTheDocument();
    expect(screen.getByText(/could not confirm whether your answer was saved/i)).toBeInTheDocument();
    expect(screen.queryByText(/Your answer was not saved|Approved\. The agent carries on/)).not.toBeInTheDocument();
  });

  it('still says that an answer was not saved once its request has left the list', async () => {
    // The request ran out of time, or was answered elsewhere, before the click.
    let gone = false;
    server.use(
      http.post(`${TEST_API_BASE}/tasks/:taskId/approve`, () => {
        gone = true;
        return HttpResponse.json(
          { error: { code: 'REQUEST_NOT_FOUND', message: 'Approval request not found or not owned by caller.', request_id: 'r' } },
          { status: 404 },
        );
      }),
      http.get(`${TEST_API_BASE}/pending`, () => HttpResponse.json({ data: { pending: gone ? [] : mockData.pending } })),
    );
    renderRoute('/approvals');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('No approval requests right now.')).toBeInTheDocument();
    expect(screen.getByText('Your answer was not saved: Approval request not found or not owned by caller.')).toBeInTheDocument();
    // An error alert: Cloudscape shows the type of an alert only in a class.
    expect(screen.getByText(/^Your answer was not saved: /).closest('[class*="awsui_type-error"]')).not.toBeNull();
    expect(screen.queryByText('Approved. The agent carries on.')).not.toBeInTheDocument();
  });

  // Shown red: ambiguous responses reported as unsaved (seeded locally on 007745f6, 2026-12-16)
  it('says it once, in the card, while the request is still listed', async () => {
    server.use(http.post(`${TEST_API_BASE}/tasks/:taskId/approve`, () => HttpResponse.json(
      { error: { code: 'INTERNAL_ERROR', message: 'Internal server error.', request_id: 'r' } },
      { status: 500 },
    )));
    renderRoute('/approvals');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/could not confirm whether your answer was saved\. Internal server error\./i)).toBeInTheDocument();
    // A Cloudscape button that is loading is aria-disabled, not disabled.
    expect(screen.getByRole('button', { name: 'Approve' })).not.toHaveAttribute('aria-disabled');
    expect(screen.getAllByText(/could not confirm whether your answer was saved/i)).toHaveLength(1);
  });

  // Shown red: ambiguous responses reported as unsaved (seeded locally on 007745f6, 2026-12-16)
  it('clears an unconfirmed answer once a second try is confirmed', async () => {
    // The first answer is refused; the second reaches the mock API, which saves it.
    server.use(http.post(`${TEST_API_BASE}/tasks/:taskId/approve`, () => HttpResponse.json(
      { error: { code: 'INTERNAL_ERROR', message: 'Internal server error.', request_id: 'r' } },
      { status: 500 },
    ), { once: true }));
    renderRoute('/approvals');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/could not confirm whether your answer was saved/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('No approval requests right now.')).toBeInTheDocument();
    expect(screen.getByText('Approved. The agent carries on.')).toBeInTheDocument();
    expect(screen.queryByText(/could not confirm whether your answer was saved/i)).not.toBeInTheDocument();
  });

  it('keeps saying that an answer was saved when a later try on the same request is refused', async () => {
    // The list can lag behind a saved answer: here it names the request once more, so its card can be answered again.
    const listed = mockData.pending;
    let lags = 1;
    server.use(http.get(`${TEST_API_BASE}/pending`, () => HttpResponse.json({
      data: { pending: mockData.pending.length === 0 && lags-- > 0 ? listed : mockData.pending },
    })));
    renderRoute('/approvals');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Approved. The agent carries on.')).toBeInTheDocument();
    // A Cloudscape button that is loading is aria-disabled, not disabled.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).not.toHaveAttribute('aria-disabled'));
    // The mock API refuses the second answer: it holds no such request any more.
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('No approval requests right now.')).toBeInTheDocument();
    expect(screen.getByText('Approved. The agent carries on.')).toBeInTheDocument();
    expect(screen.queryByText(/^Your answer was not saved: /)).not.toBeInTheDocument();
  });

  it('shows a refused answer beside the saved answer of another request', async () => {
    // A second request, which only the list names: the mock API holds no such request and refuses an answer to it.
    const second = { ...mockData.pending[0], request_id: 'req-second', reason: 'Second request' };
    let listed = true;
    server.use(http.get(`${TEST_API_BASE}/pending`, () => HttpResponse.json({
      data: { pending: [...mockData.pending, ...(listed ? [second] : [])] },
    })));
    renderRoute('/approvals');
    fireEvent.click((await screen.findAllByRole('button', { name: 'Approve' }))[0]);
    // The first request leaves the list once its answer is saved: one card is left.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).not.toHaveAttribute('aria-disabled'));
    // The second request runs out of time, or is answered elsewhere, before the click: the list no longer names it.
    listed = false;
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('No approval requests right now.')).toBeInTheDocument();
    expect(screen.getByText('Approved. The agent carries on.')).toBeInTheDocument();
    expect(screen.getByText('Your answer was not saved: Approval request not found or not owned by caller.')).toBeInTheDocument();
  });
});

describe('usePendingApprovals', () => {
  it('takes a request off the page at the next refresh once the API no longer lists it', async () => {
    let listed = true;
    server.use(http.get(`${TEST_API_BASE}/pending`, () => HttpResponse.json({ data: { pending: listed ? mockData.pending : [] } })));
    // The interval clock and the date are in the test's hands, and still run on their own for the waits of the test.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], shouldAdvanceTime: true });
    try {
      renderRoute('/approvals');
      expect(await screen.findByRole('button', { name: 'Approve' })).toBeInTheDocument();
      // The request ran out of time, or was answered elsewhere.
      listed = false;
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(await screen.findByText('No approval requests right now.')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
