//! Rayon, or the same calls on one core when it is left out. Sums are never
//! shared between cores, so both give the same numbers.

#[cfg(feature = "parallel")]
pub use rayon::{join, prelude::*};

#[cfg(not(feature = "parallel"))]
pub use single::*;

#[cfg(not(feature = "parallel"))]
mod single {
    use std::slice::{Chunks, ChunksMut, Iter, IterMut};

    pub fn join<A, B>(a: impl FnOnce() -> A, b: impl FnOnce() -> B) -> (A, B) { (a(), b()) }

    pub trait IntoParallelIterator: IntoIterator + Sized {
        fn into_par_iter(self) -> Self::IntoIter { self.into_iter() }
    }
    impl<I: IntoIterator> IntoParallelIterator for I {}

    pub trait ParallelSlice<T> {
        fn par_iter(&self) -> Iter<'_, T>;
        fn par_iter_mut(&mut self) -> IterMut<'_, T>;
        fn par_chunks(&self, size: usize) -> Chunks<'_, T>;
        fn par_chunks_mut(&mut self, size: usize) -> ChunksMut<'_, T>;
    }
    impl<T> ParallelSlice<T> for [T] {
        fn par_iter(&self) -> Iter<'_, T> { self.iter() }
        fn par_iter_mut(&mut self) -> IterMut<'_, T> { self.iter_mut() }
        fn par_chunks(&self, size: usize) -> Chunks<'_, T> { self.chunks(size) }
        fn par_chunks_mut(&mut self, size: usize) -> ChunksMut<'_, T> { self.chunks_mut(size) }
    }

    /// What Rayon's iterators have and ordinary ones do not.
    pub trait ParallelIterator: Iterator + Sized {
        fn with_min_len(self, _: usize) -> Self { self }
        fn for_each_init<S>(self, init: impl FnOnce() -> S, mut work: impl FnMut(&mut S, Self::Item)) {
            let mut state = init();
            self.for_each(|item| work(&mut state, item));
        }
        fn map_init<S, R>(self, init: impl FnOnce() -> S, mut work: impl FnMut(&mut S, Self::Item) -> R) -> impl Iterator<Item = R> {
            let mut state = init();
            self.map(move |item| work(&mut state, item))
        }
        fn flat_map_iter<U: IntoIterator>(self, work: impl FnMut(Self::Item) -> U) -> impl Iterator<Item = U::Item> { self.flat_map(work) }
    }
    impl<I: Iterator> ParallelIterator for I {}
}
