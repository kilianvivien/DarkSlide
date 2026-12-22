import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startActivity } from '../utils/activityStore';
import { ActivityCard } from './ActivityCard';

describe('ActivityCard', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

  it('stays quiet for work that is over in a moment', () => {
    render(<ActivityCard />);
    let activity!: ReturnType<typeof startActivity>;
    act(() => { activity = startActivity('dust', 'Looking for dust and hairs', 'Searching the scan'); });
    wait(200);
    act(() => activity.finish());
    wait(2000);
    expect(screen.queryByTestId('activity-card')).toBeNull();
  });

  it('names the step, shows how far it is and stays up between two frames', () => {
    render(<ActivityCard />);
    let first!: ReturnType<typeof startActivity>;
    act(() => { first = startActivity('export', 'Exporting one', 'Preparing the scan'); });
    wait(350);
    const bar = screen.getByRole('progressbar', { name: 'Exporting one' });
    expect(bar).not.toHaveAttribute('aria-valuenow');

    act(() => first.report('Converting the image', 0.42));
    expect(screen.getByText('Converting the image')).toBeInTheDocument();
    expect(screen.getByText('42%')).toBeInTheDocument();
    expect(bar).toHaveAttribute('aria-valuenow', '42');

    act(() => first.finish());
    wait(200);
    let second!: ReturnType<typeof startActivity>;
    act(() => { second = startActivity('export', 'Exporting two', 'Preparing the scan'); });
    expect(screen.getByText('Exporting two')).toBeInTheDocument();
    act(() => second.finish());
  });

  it('leaves opening a scan to the import overlay', () => {
    render(<ActivityCard />);
    let activity!: ReturnType<typeof startActivity>;
    act(() => { activity = startActivity('open', 'Opening scan.nef', 'Reading the scan'); });
    wait(1000);
    expect(screen.queryByTestId('activity-card')).toBeNull();
    act(() => activity.finish());
  });
});
