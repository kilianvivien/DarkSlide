//! The browser's way into `darkslide-core`: buffers by number, and one function
//! per kernel. Called from `src/utils/imageKernels.ts`.
#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;
enum Buffer { Float(Vec<f32>), Double(Vec<f64>), Short(Vec<u16>), Byte(Vec<u8>) }
thread_local! { static BUFFERS: RefCell<Vec<Option<Buffer>>> = const { RefCell::new(Vec::new()) }; }
thread_local! { static CONVERSION: RefCell<Option<darkslide_core::Conversion>> = const { RefCell::new(None) }; }
#[no_mangle]
pub extern "C" fn allocate(kind: u32, len: usize) -> usize {
    let bytes = match kind { 0 => 4, 1 => 8, 2 => 2, 3 => 1, _ => return 0 };
    if len > 512 * 1024 * 1024 / bytes { return 0; }
    let value = match kind { 0 => Buffer::Float(vec![0.0; len]), 1 => Buffer::Double(vec![0.0; len]), 2 => Buffer::Short(vec![0; len]), 3 => Buffer::Byte(vec![0; len]), _ => return 0 };
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        if let Some(i) = b.iter().position(Option::is_none) { b[i] = Some(value); i + 1 }
        else { b.push(Some(value)); b.len() }
    })
}
#[no_mangle]
pub extern "C" fn pointer(handle: usize) -> usize {
    BUFFERS.with(|b| match b.borrow().get(handle.wrapping_sub(1)).and_then(Option::as_ref) {
        Some(Buffer::Float(v)) => v.as_ptr() as usize,
        Some(Buffer::Double(v)) => v.as_ptr() as usize,
        Some(Buffer::Short(v)) => v.as_ptr() as usize,
        Some(Buffer::Byte(v)) => v.as_ptr() as usize,
        None => 0,
    })
}
#[no_mangle]
pub extern "C" fn release(handle: usize) { BUFFERS.with(|b| { if let Some(v) = b.borrow_mut().get_mut(handle.wrapping_sub(1)) { *v = None; } }); }
#[no_mangle]
pub extern "C" fn process(data: usize, channels: usize, params: usize, curves: usize) -> bool {
    if data == params || data == curves { return false; }
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        let Some(mut value) = b.get_mut(data.wrapping_sub(1)).and_then(Option::take) else { return false; };
        let result = match (&mut value, b.get(params.wrapping_sub(1)).and_then(Option::as_ref), b.get(curves.wrapping_sub(1)).and_then(Option::as_ref)) {
            (Buffer::Float(d), Some(Buffer::Double(p)), Some(Buffer::Float(c))) => CONVERSION.with(|conversion| {
                let mut conversion = conversion.borrow_mut();
                if !conversion.as_ref().is_some_and(|known| known.matches(p, c)) { *conversion = darkslide_core::Conversion::new(p, c); }
                conversion.as_mut().is_some_and(|conversion| conversion.run(d, channels))
            }), _ => false,
        };
        b[data - 1] = Some(value); result
    })
}
#[no_mangle]
pub extern "C" fn transform(source: usize, width: usize, height: usize, output: usize, params: usize) -> bool {
    if source == output || output == params { return false; }
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        let Some(mut value) = b.get_mut(output.wrapping_sub(1)).and_then(Option::take) else { return false; };
        let result = match (b.get(source.wrapping_sub(1)).and_then(Option::as_ref), &mut value, b.get(params.wrapping_sub(1)).and_then(Option::as_ref)) {
            (Some(Buffer::Short(s)), Buffer::Float(d), Some(Buffer::Double(p))) => darkslide_core::transform(s, width, height, d, p), _ => false,
        };
        b[output - 1] = Some(value); result
    })
}
#[no_mangle]
pub extern "C" fn flat_field(data: usize, params: usize, gains: usize, decode: usize, encode: usize) -> bool {
    if [params, gains, decode, encode].contains(&data) { return false; }
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        let Some(mut value) = b.get_mut(data.wrapping_sub(1)).and_then(Option::take) else { return false; };
        let get = |id: usize| b.get(id.wrapping_sub(1)).and_then(Option::as_ref);
        let result = match (&mut value, get(params), get(gains), get(decode), get(encode)) {
            (Buffer::Short(d), Some(Buffer::Double(p)), Some(Buffer::Float(g)), Some(Buffer::Float(l)), Some(Buffer::Short(e))) => darkslide_core::flat_field(d, p, g, l, e), _ => false,
        };
        b[data - 1] = Some(value); result
    })
}
/// `params`: width and height of the scan, width and height of the result,
/// first source row held, first row to make, number of rows.
#[no_mangle]
pub extern "C" fn downscale(source: usize, output: usize, params: usize) -> bool {
    if source == output || output == params { return false; }
    BUFFERS.with(|buffers| {
        let mut b = buffers.borrow_mut();
        let Some(mut value) = b.get_mut(output.wrapping_sub(1)).and_then(Option::take) else { return false; };
        let result = match (b.get(source.wrapping_sub(1)).and_then(Option::as_ref), &mut value, b.get(params.wrapping_sub(1)).and_then(Option::as_ref)) {
            (Some(Buffer::Short(s)), Buffer::Byte(d), Some(Buffer::Double(p))) if p.len() == 7 => {
                let p: Vec<usize> = p.iter().map(|v| *v as usize).collect();
                d.get_mut(..p[2] * p[6] * 4).is_some_and(|rows| darkslide_core::preview::downscale(s, p[4], [p[0], p[1]], [p[2], p[3]], p[5], rows))
            }, _ => false,
        };
        b[output - 1] = Some(value); result
    })
}
