import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { DustCropsResult, DustMark } from '../types';
import { DustReviewModal } from './DustReviewModal';

const marks = ['a', 'b', 'c'].map((id, index) => ({ id, kind: 'spot', cx: 0.2 * index, cy: 0.5, radius: 0.01, source: 'auto', review: true })) as DustMark[];
const view = () => ({ before: new ImageData(4, 4), after: new ImageData(4, 4), mark: { x: 0.5, y: 0.5, radius: 0.05 } });
const crops = (): DustCropsResult => ({ type: 'dust-crops', wide: view(), close: view() });

function open(loadCrops = vi.fn(async () => crops())) {
  const onFinish = vi.fn();
  render(<DustReviewModal isOpen marks={marks} loadCrops={loadCrops} onFinish={onFinish} />);
  return { onFinish, loadCrops };
}
const press = (key: string) => fireEvent.keyDown(window, { key });

describe('DustReviewModal', () => {
  it('lets people inspect automatic repairs without changing review answers', async () => {
    const onFinish = vi.fn();
    render(<DustReviewModal isOpen inspect marks={marks} loadCrops={async () => crops()} onFinish={onFinish} />);
    await screen.findByRole('img', { name: 'Close up, original' });
    press(' ');
    expect(screen.getByRole('img', { name: 'Close up, repaired' })).toBeTruthy();
    press('n');
    press('y');
    expect(screen.getByText('1 of 3')).toBeTruthy();
    press('ArrowRight');
    fireEvent.click(screen.getByText('Next repair'));
    fireEvent.click(screen.getByText('Done'));
    expect(onFinish).toHaveBeenCalledWith({});
  });

  it('undoes a wrong repair while inspecting, and can keep it after all', async () => {
    const onFinish = vi.fn();
    render(<DustReviewModal isOpen inspect marks={marks} loadCrops={async () => crops()} onFinish={onFinish} />);
    fireEvent.click(screen.getByRole('button', { name: 'Undo this repair' }));
    fireEvent.click(screen.getByText('Next repair'));
    fireEvent.click(screen.getByRole('button', { name: 'Undo this repair' }));
    fireEvent.click(screen.getByRole('button', { name: 'Repair will be undone' }));
    fireEvent.click(screen.getByText('Next repair'));
    fireEvent.click(screen.getByText('Done'));
    expect(onFinish).toHaveBeenCalledWith({ [marks[0].id]: false });
  });

  it('collects yes, no and skip from the keyboard and reports them once at the end', async () => {
    const { onFinish, loadCrops } = open();
    await waitFor(() => expect(loadCrops.mock.calls.map(([id]: unknown[]) => id)).toEqual(['a', 'b']));
    press('y');
    press('n');
    expect(screen.getByText('3 of 3')).toBeTruthy();
    press('s');
    expect(screen.getByText('1 to repair, 1 left alone, 1 skipped')).toBeTruthy();
    expect(onFinish).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onFinish.mock.calls).toEqual([[{ a: true, b: false }]]);
  });

  it('goes back to change an answer', () => {
    const { onFinish } = open();
    press('y');
    press('Backspace');
    expect(screen.getByText('1 of 3')).toBeTruthy();
    press('n');
    fireEvent.click(screen.getByRole('button', { name: 'Close review' }));
    expect(onFinish).toHaveBeenCalledWith({ a: false });
  });

  it('switches both views to the repaired picture', async () => {
    open();
    await screen.findByRole('img', { name: 'Close up, original' });
    press(' ');
    expect(screen.getByRole('img', { name: 'Close up, repaired' })).toBeTruthy();
    expect(screen.getByRole('img', { name: 'In the picture, repaired' })).toBeTruthy();
  });

  it('keeps earlier answers on Escape and lets a failed mark be skipped', async () => {
    const { onFinish } = open(vi.fn(async () => { throw new Error('gone'); }));
    expect((await screen.findByRole('alert')).textContent).toContain('could not be shown');
    press('y');
    press('Escape');
    expect(onFinish).toHaveBeenCalledWith({ a: true });
  });
});
