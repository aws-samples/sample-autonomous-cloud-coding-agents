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
import { describe, expect, it, vi } from 'vitest';
import { MOCK_IDS } from '../../../src/mocks/fixtures';
import { mockData } from '../../helpers/server';
import { titleOf } from '../../helpers/fixtures';
import { renderRoute } from '../../helpers/render';

const ALL_IDS = Object.values(MOCK_IDS);

describe('TaskListPage', () => {
  it('lists every task by title, with its repository', async () => {
    renderRoute('/tasks');
    expect(await screen.findByRole('link', { name: titleOf(MOCK_IDS.running) })).toBeInTheDocument();
    for (const id of ALL_IDS) {
      expect(screen.getByRole('link', { name: titleOf(id) })).toBeInTheDocument();
    }
    expect(screen.getByText(`(${ALL_IDS.length})`)).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'acme/infra' })[0]).toHaveAttribute('href', '/repos/acme/infra');
  });

  it('names a task with an issue after the issue, not after its extra guidance', async () => {
    renderRoute('/tasks');
    expect(await screen.findByRole('link', { name: 'Add pagination to GET /invoices' })).toHaveAttribute('href', `/tasks/${MOCK_IDS.queued}`);
  });

  it('narrows to tasks that need you from the URL', async () => {
    renderRoute('/tasks?view=attention');
    expect(await screen.findByRole('link', { name: titleOf(MOCK_IDS.stale) })).toBeInTheDocument();
    expect(screen.getByText('(4)')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: titleOf(MOCK_IDS.queued) })).not.toBeInTheDocument();
  });

  it('asks the API for the statuses of the selected view', async () => {
    renderRoute('/tasks?view=queued');
    expect(await screen.findByRole('link', { name: titleOf(MOCK_IDS.queued) })).toBeInTheDocument();
    expect(screen.getByText('(1)')).toBeInTheDocument();
    // The list carries the name of the Overview counter that opens it.
    expect(screen.getByRole('heading', { name: /^Waiting to start/ })).toBeInTheDocument();
  });

  it('names the list of unsuccessful tasks after the three ways it holds', async () => {
    renderRoute('/tasks?view=unsuccessful');
    expect(await screen.findByRole('heading', { name: /^Failed, ran out of time or cancelled/ })).toBeInTheDocument();
    for (const id of [MOCK_IDS.failed, MOCK_IDS.timedOut, MOCK_IDS.cancelled]) {
      expect(await screen.findByRole('link', { name: titleOf(id) })).toBeInTheDocument();
    }
  });

  it('filters loaded tasks by free text', async () => {
    renderRoute('/tasks');
    await screen.findByRole('link', { name: titleOf(MOCK_IDS.running) });
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'web-frontend' } });
    expect(screen.getByText('(3)')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: titleOf(MOCK_IDS.completed) })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: titleOf(MOCK_IDS.running) })).not.toBeInTheDocument();
  });

  it('narrows to one repository from the URL, asking the API for it', async () => {
    renderRoute('/tasks?repo=acme%2Fweb-frontend');
    expect(await screen.findByRole('link', { name: titleOf(MOCK_IDS.completed) })).toBeInTheDocument();
    expect(screen.getByText('(3)')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: titleOf(MOCK_IDS.running) })).not.toBeInTheDocument();
  });

  it('narrows to where tasks were started, and clears every filter at once', async () => {
    const fromSlack = mockData.tasks.filter((t) => t.channel_source === 'slack');
    renderRoute('/tasks?source=slack');
    expect(await screen.findByRole('link', { name: titleOf(fromSlack[0].task_id) })).toBeInTheDocument();
    expect(screen.getByText(`(${fromSlack.length})`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText(`(${ALL_IDS.length})`)).toBeInTheDocument();
  });

  it('sorts by a column when its header is clicked, with empty values last', async () => {
    renderRoute('/tasks');
    await screen.findByRole('link', { name: titleOf(MOCK_IDS.running) });
    const headers = screen.getAllByRole('columnheader').map((h) => h.textContent);
    const column = headers.findIndex((h) => h === 'Cost');
    const costs = () => [...document.querySelectorAll('tbody tr')]
      .map((row) => row.querySelectorAll('td, th')[column]?.textContent ?? '');
    fireEvent.click(screen.getByText('Cost', { selector: 'th *' }));
    const ascending = costs();
    const amounts = ascending.filter((c) => c.startsWith('$')).map((c) => Number(c.slice(1)));
    expect(amounts.length).toBeGreaterThan(3);
    expect(amounts).toEqual([...amounts].sort((a, b) => a - b));
    expect(ascending.slice(amounts.length).every((c) => !c.startsWith('$'))).toBe(true);
  });

  it('shows a stuck task as "No updates lately"', async () => {
    renderRoute('/tasks?view=attention');
    expect(await screen.findByText('No updates lately')).toBeInTheDocument();
  });

  it('does not show a quiet task on ECS as "No updates lately": its agent reports once, at its start', async () => {
    renderRoute('/tasks?view=active');
    expect(await screen.findByRole('link', { name: titleOf(MOCK_IDS.ecs) })).toBeInTheDocument();
    // Of the tasks under way, only the one on AgentCore that went quiet is flagged.
    expect(screen.getAllByText('No updates lately')).toHaveLength(1);
  });

  it('follows a link inside a row instead of opening the task', async () => {
    const { router } = renderRoute('/tasks?repo=acme%2Finfra');
    const repoLink = (await screen.findAllByRole('link', { name: 'acme/infra' }))[0];
    fireEvent.mouseDown(repoLink);
    fireEvent.click(repoLink);
    await waitFor(() => expect(router.state.location.pathname).toBe('/repos/acme/infra'));
  });

  it('still opens the task when the row itself is clicked', async () => {
    const { router } = renderRoute('/tasks');
    const cell = (await screen.findAllByText('Waiting for approval'))[0];
    fireEvent.mouseDown(cell);
    fireEvent.click(cell);
    await waitFor(() => expect(router.state.location.pathname).toBe(`/tasks/${MOCK_IDS.awaiting}`));
  });

  it('links pull requests to GitHub in a new tab', async () => {
    renderRoute('/tasks?view=completed');
    const link = await screen.findByRole('link', { name: /#482/ });
    expect(link).toHaveAttribute('href', 'https://github.com/acme/web-frontend/pull/482');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('flags a task that goes quiet while the list stays open and no record changes', async () => {
    // The interval clock and the date are in the test's hands, and still run on their own for the waits of the test.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], shouldAdvanceTime: true });
    try {
      renderRoute('/tasks?view=active');
      expect(await screen.findByRole('link', { name: titleOf(MOCK_IDS.running) })).toBeInTheDocument();
      expect(screen.getAllByText('No updates lately')).toHaveLength(1);
      // Five minutes on. The agent of the mock's running task reported 20 seconds before the list opened and not since.
      act(() => {
        vi.advanceTimersByTime(5 * 60_000);
      });
      await waitFor(() => expect(screen.getAllByText('No updates lately')).toHaveLength(2));
    } finally {
      vi.useRealTimers();
    }
  });
});
