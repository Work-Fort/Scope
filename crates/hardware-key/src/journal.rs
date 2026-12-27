// SPDX-License-Identifier: Apache-2.0
//! Remembers which requests the key was asked for, so that none runs twice.
//! It holds no secret and no result.

use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use crate::{Error, RequestId, Result};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Entry {
    /// The key was asked, and nothing is known about the result.
    Dispatched,
    /// The service has the result.
    Done,
}

pub trait Journal {
    fn read(&self, id: &RequestId) -> Result<Option<Entry>>;
    /// Records that the key is about to be asked. Has to be on disk when this
    /// returns, and has to fail if there is an entry already.
    fn dispatch(&self, id: &RequestId) -> Result<()>;
    fn done(&self, id: &RequestId) -> Result<()>;
    /// The key certainly didn't act, or its result was thrown away unused.
    fn clear(&self, id: &RequestId) -> Result<()>;
}

/// One small file per request, in a folder of the app.
pub struct FileJournal {
    folder: PathBuf,
}

impl FileJournal {
    pub fn open(folder: &Path) -> Result<Self> {
        fs::create_dir_all(folder).map_err(|_| Error::Storage)?;
        Ok(Self {
            folder: folder.to_owned(),
        })
    }

    /// Hex, because some file systems don't tell upper and lower case apart.
    fn path(&self, id: &RequestId, kind: &str) -> PathBuf {
        let name = crate::certificate::hex(id.as_str().as_bytes());
        self.folder.join(format!("{name}.{kind}"))
    }

    fn create(&self, path: &Path) -> std::io::Result<()> {
        let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
        file.write_all(b"1\n")?;
        file.sync_all()?;
        self.sync_folder()
    }

    fn sync_folder(&self) -> std::io::Result<()> {
        if cfg!(unix) {
            File::open(&self.folder)?.sync_all()?;
        }
        Ok(())
    }
}

impl Journal for FileJournal {
    fn read(&self, id: &RequestId) -> Result<Option<Entry>> {
        for (kind, entry) in [("done", Entry::Done), ("dispatched", Entry::Dispatched)] {
            if self
                .path(id, kind)
                .try_exists()
                .map_err(|_| Error::Storage)?
            {
                return Ok(Some(entry));
            }
        }
        Ok(None)
    }

    fn dispatch(&self, id: &RequestId) -> Result<()> {
        if self.read(id)?.is_some() {
            return Err(Error::OutcomeUnknown);
        }
        self.create(&self.path(id, "dispatched"))
            .map_err(|e| match e.kind() {
                ErrorKind::AlreadyExists => Error::OutcomeUnknown,
                _ => Error::Storage,
            })
    }

    fn done(&self, id: &RequestId) -> Result<()> {
        match self.create(&self.path(id, "done")) {
            Err(e) if e.kind() != ErrorKind::AlreadyExists => Err(Error::Storage),
            _ => Ok(()),
        }
    }

    fn clear(&self, id: &RequestId) -> Result<()> {
        match fs::remove_file(self.path(id, "dispatched")) {
            Err(e) if e.kind() != ErrorKind::NotFound => Err(Error::Storage),
            _ => self.sync_folder().map_err(|_| Error::Storage),
        }
    }
}
