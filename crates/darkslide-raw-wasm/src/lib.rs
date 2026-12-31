//! Reads one RAW file in the browser. It runs in a worker that is thrown away
//! afterwards, as WebAssembly never gives memory back.

use std::sync::Arc;

use darkslide_raw::{payload, probe, read, RawError, ReadOptions, Source};
use wasm_bindgen::prelude::*;

/// What the file is, found without decoding it.
#[wasm_bindgen(getter_with_clone)]
pub struct Probe {
    pub camera: String,
    pub width: u32,
    pub height: u32,
}

#[wasm_bindgen]
pub struct RawFile(Arc<Vec<u8>>);

#[wasm_bindgen]
impl RawFile {
    #[wasm_bindgen(constructor)]
    pub fn new(bytes: Vec<u8>) -> Self { Self(Arc::new(bytes)) }

    pub fn probe(&self) -> Result<Probe, js_sys::Error> {
        let found = probe(Source::Bytes(Arc::clone(&self.0))).map_err(failure)?;
        Ok(Probe { camera: found.camera, width: found.width, height: found.height })
    }

    /// The bytes the desktop app sends its interface. Ends the file's use, so
    /// that its memory is free while the picture is made.
    pub fn read(self) -> Result<js_sys::Uint8Array, js_sys::Error> {
        let scan = read(Source::Bytes(self.0), ReadOptions::default()).map_err(failure)?;
        let header = payload::header(&scan).map_err(|message| js_sys::Error::new(&message))?;
        let samples = payload::samples(&scan);
        let bytes = js_sys::Uint8Array::new_with_length((header.len() + samples.len()) as u32);
        bytes.subarray(0, header.len() as u32).copy_from(&header);
        bytes.subarray(header.len() as u32, bytes.length()).copy_from(&samples);
        Ok(bytes)
    }
}

/// `name` says which kind of failure it is.
fn failure(error: RawError) -> js_sys::Error {
    let result = js_sys::Error::new(&error.to_string());
    result.set_name(error.code());
    result
}
