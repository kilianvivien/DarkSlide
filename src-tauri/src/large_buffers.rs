//! Developing one RAW fills and frees more than 1 GB of large buffers. macOS
//! keeps such blocks for later and counts them as used, so the app would sit on
//! them for as long as it is open. Here, large buffers come straight from the
//! system and go back the moment they are freed.

use std::alloc::{GlobalAlloc, Layout, System};
use std::ptr;

const LARGE: usize = 1 << 20;

pub struct ReturnLargeBuffers;

fn is_large(layout: &Layout) -> bool {
    // Mapped memory starts on a page, which covers any alignment used here.
    layout.size() >= LARGE && layout.align() <= 4096
}

// SAFETY: `is_large` depends on the layout alone, and callers free with the
// layout they allocated with, so every block returns to where it came from.
unsafe impl GlobalAlloc for ReturnLargeBuffers {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if !is_large(&layout) {
            return System.alloc(layout);
        }
        let block = libc::mmap(
            ptr::null_mut(), layout.size(), libc::PROT_READ | libc::PROT_WRITE,
            libc::MAP_PRIVATE | libc::MAP_ANON, -1, 0,
        );
        if block == libc::MAP_FAILED { ptr::null_mut() } else { block.cast() }
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        // Mapped memory is already zero.
        if is_large(&layout) { self.alloc(layout) } else { System.alloc_zeroed(layout) }
    }

    unsafe fn dealloc(&self, block: *mut u8, layout: Layout) {
        if is_large(&layout) {
            libc::munmap(block.cast(), layout.size());
        } else {
            System.dealloc(block, layout);
        }
    }

    unsafe fn realloc(&self, block: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new_layout = Layout::from_size_align_unchecked(new_size, layout.align());
        if !is_large(&layout) && !is_large(&new_layout) {
            return System.realloc(block, layout, new_size);
        }
        let moved = self.alloc(new_layout);
        if !moved.is_null() {
            ptr::copy_nonoverlapping(block, moved, layout.size().min(new_size));
            self.dealloc(block, layout);
        }
        moved
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn buffers_keep_their_content_across_the_size_limit() {
        let mut data: Vec<u32> = Vec::new();
        data.extend(0..1_000_000);
        data.truncate(1_000);
        data.shrink_to_fit();
        assert!(data.iter().copied().eq(0..1_000));
        data.resize(2_000_000, 7);
        assert_eq!((data[999], data[1_000], data[1_999_999]), (999, 7, 7));
        assert!(vec![0u8; 3 << 20].iter().all(|&byte| byte == 0));
    }
}
