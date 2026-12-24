import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MissingScansModal } from './MissingScansModal';
import { PreviousSessions } from './PreviousSessions';
import type { SavedFrame, SavedSession } from '../utils/sessionStore';

const frame = (name: string, dirty: boolean) => ({ path: `/roll/${name}`, name, size: 1, edit: { dirty } }) as SavedFrame;
const session: SavedSession = { version: 1, id: 's', savedAt: Date.now() - 5 * 60_000, activePath: null, frames: [frame('a.nef', true), frame('b.nef', false)] };

describe('reopening the last session', () => {
  it('says what would be reopened', () => {
    const onRestore = vi.fn();
    const onForget = vi.fn();
    render(<PreviousSessions sessions={[session]} onRestore={onRestore} onForget={onForget} />);
    expect(screen.getByRole('region', { name: 'Previous session' })).toHaveTextContent('a.nef and 1 more');
    expect(screen.getByText('2 frames · 1 not exported · 5 min ago')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
    expect(onRestore).toHaveBeenCalledWith(session);
    fireEvent.click(screen.getByRole('button', { name: /Forget the session/ }));
    expect(onForget).toHaveBeenCalledWith(session);
  });

  it('lists missing scans and lets the user find, retry, postpone or forget them', () => {
    const handlers = { onLocate: vi.fn(), onRetry: vi.fn(), onLater: vi.fn(), onForget: vi.fn() };
    render(<MissingScansModal frames={[{ frame: session.frames[0], reason: 'File not found: /roll/a.nef' }]} {...handlers} />);
    expect(screen.getByRole('dialog', { name: '1 scan could not be reopened' })).toHaveTextContent('File not found: /roll/a.nef');
    fireEvent.click(screen.getByRole('button', { name: 'Choose Folder…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Try Again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Later' }));
    fireEvent.click(screen.getByRole('button', { name: 'Forget its edits' }));
    for (const handler of Object.values(handlers)) expect(handler).toHaveBeenCalledOnce();
  });
});
