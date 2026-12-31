import { describe, expect, it } from 'vitest';
import { admitRaw, type AwakeFrame } from './rawAdmission';

const frame = (id: string, lastUsed: number, busy = false): AwakeFrame => ({ id, lastUsed, busy });

describe('admitRaw', () => {
  it('lets a frame in while there is room, or no limit', () => {
    expect(admitRaw('new', 1, [], [])).toEqual({ answer: 'now' });
    expect(admitRaw('new', 2, [frame('a', 1)], [])).toEqual({ answer: 'now' });
    expect(admitRaw('new', null, [frame('a', 1, true), frame('b', 2, true)], ['c'])).toEqual({ answer: 'now' });
  });

  it('puts the frames used longest ago to sleep, the one on screen last', () => {
    expect(admitRaw('new', 1, [frame('a', 1)], [])).toEqual({ answer: 'sleep', frames: ['a'] });
    expect(admitRaw('new', 2, [frame('screen', Infinity), frame('b', 5), frame('a', 3)], [])).toEqual({ answer: 'sleep', frames: ['a', 'b'] });
  });

  it('waits while every place is taken, and never sleeps a frame at work', () => {
    expect(admitRaw('new', 1, [frame('a', 1, true)], [])).toEqual({ answer: 'wait' });
    expect(admitRaw('new', 1, [], ['reading'])).toEqual({ answer: 'wait' });
    expect(admitRaw('new', 2, [frame('a', 1), frame('b', 2, true)], [])).toEqual({ answer: 'sleep', frames: ['a'] });
  });

  it('counts a frame once, and not against itself', () => {
    expect(admitRaw('a', 1, [frame('a', 1, true)], ['a'])).toEqual({ answer: 'now' });
    expect(admitRaw('new', 2, [frame('a', 1, true)], ['a'])).toEqual({ answer: 'now' });
  });
});
