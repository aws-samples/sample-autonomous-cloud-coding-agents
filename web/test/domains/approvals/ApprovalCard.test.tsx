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

import { fireEvent, screen } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { MOCK_IDS } from '../../../src/mocks/fixtures';
import { renderRoute } from '../../helpers/render';
import { mockData, server, TEST_API_BASE } from '../../helpers/server';

describe('ApprovalCard', () => {
  it('says that the input is shortened when the request holds only its start', async () => {
    // What the agent stores for a long input: the first 253 characters of its JSON, then the marker.
    const cut = `{"command": "${'x'.repeat(300)}`.slice(0, 253) + '...';
    server.use(http.get(`${TEST_API_BASE}/pending`, () => HttpResponse.json({
      data: { pending: [{ ...mockData.pending[0], tool_input_preview: cut }] },
    })));
    renderRoute('/approvals');
    expect(await screen.findByText(cut)).toBeInTheDocument();
    expect(screen.getByText(/^Shortened: /)).toBeInTheDocument();
  });

  it('adds no such note to an input shown in full', async () => {
    renderRoute('/approvals');
    expect(await screen.findByText(mockData.pending[0].tool_input_preview)).toBeInTheDocument();
    expect(screen.queryByText(/^Shortened: /)).not.toBeInTheDocument();
  });

  // Shown red: ambiguous responses reported as unsaved (seeded locally on 007745f6, 2026-12-16)
  it('shows an unconfirmed approval and the server error while the request stays pending', async () => {
    let asked = 0;
    server.use(http.post(`${TEST_API_BASE}/tasks/:taskId/approve`, () => {
      asked += 1;
      return HttpResponse.json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error.', request_id: 'r' } }, { status: 500 });
    }));
    renderRoute('/approvals');
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/could not confirm whether your answer was saved\. Internal server error\./i)).toBeInTheDocument();
    expect(screen.queryByText('Approved. The agent carries on.')).not.toBeInTheDocument();
    expect(asked).toBe(1);
    // A Cloudscape button that is loading is aria-disabled, not disabled.
    expect(screen.getByRole('button', { name: 'Approve' })).not.toHaveAttribute('aria-disabled');
    expect(screen.getByRole('button', { name: 'Say no' })).toBeEnabled();
    expect(mockData.tasks.find((t) => t.task_id === MOCK_IDS.awaiting)?.status).toBe('AWAITING_APPROVAL');
  });

  // Shown red: classified an explicit rate-limit rejection as unconfirmed (seeded locally on 007745f6, 2026-12-16)
  it('says what the API answered when a refusal is not saved', async () => {
    const message = 'Rate limit exceeded: at most 30 approve/deny decisions per minute.';
    server.use(http.post(`${TEST_API_BASE}/tasks/:taskId/deny`, () => HttpResponse.json(
      { error: { code: 'RATE_LIMIT_EXCEEDED', message, request_id: 'r' } },
      { status: 429 },
    )));
    renderRoute('/approvals');
    fireEvent.click(await screen.findByRole('button', { name: 'Say no' }));
    fireEvent.click(screen.getByRole('button', { name: 'Say no' }));
    expect(await screen.findByText(`Your answer was not saved: ${message}`)).toBeInTheDocument();
    expect(screen.queryByText(/^Declined\./)).not.toBeInTheDocument();
  });
});
