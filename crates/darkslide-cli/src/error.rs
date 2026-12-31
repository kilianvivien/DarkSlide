//! What can go wrong, in words for the user and as an exit code for scripts.

use std::fmt;

use darkslide_raw::RawError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// A file could not be read or written.
    File(String),
    /// The command makes no sense.
    Usage(String),
    /// A sound file of a kind this tool does not read.
    Unsupported(String),
    /// Damaged or cut short.
    Damaged(String),
    /// Writing would replace a file.
    Exists(String),
}

impl Error {
    pub fn exit_code(&self) -> u8 {
        match self {
            Self::File(_) => 1,
            Self::Usage(_) => 2,
            Self::Unsupported(_) => 3,
            Self::Damaged(_) => 4,
            Self::Exists(_) => 5,
        }
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let (Self::File(message) | Self::Usage(message) | Self::Unsupported(message) | Self::Damaged(message) | Self::Exists(message)) = self;
        f.write_str(message)
    }
}

impl std::error::Error for Error {}

impl From<RawError> for Error {
    fn from(error: RawError) -> Self {
        let message = error.to_string();
        match error {
            RawError::Open(_) | RawError::UnknownCamera(_) | RawError::NikonHighEfficiency => Self::Unsupported(message),
            RawError::Decode(_) | RawError::Develop(_) => Self::Damaged(message),
        }
    }
}

impl From<darkslide_core::CoreError> for Error {
    fn from(error: darkslide_core::CoreError) -> Self { Self::Damaged(error.to_string()) }
}
