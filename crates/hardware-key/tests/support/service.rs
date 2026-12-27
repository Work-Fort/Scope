// SPDX-License-Identifier: Apache-2.0
//! Stands in for the service that owns the requests.

use std::sync::{Arc, Mutex};

use hardware_key::fido::{self, Assertion};
use hardware_key::{
    Binding, BindingSource, Clock, Error, Operation, Outcome, RemoteOutcome, RequestId, Result,
};

use super::NOW;

#[derive(Clone)]
pub struct Service(pub Arc<Mutex<State>>);

pub struct State {
    pub binding: Binding,
    pub remote: RemoteOutcome,
    pub delivered: Vec<Outcome>,
    pub fetches: usize,
    /// The result arrives, but the answer to that gets lost.
    pub loses_answer: bool,
    /// Changes the request before the n-th fetch.
    pub change_at: Option<usize>,
    challenge_used: bool,
}

impl Service {
    pub fn new(operation: Operation) -> Self {
        Self(Arc::new(Mutex::new(State {
            binding: Binding {
                request_id: "req_1".into(),
                revision: 3,
                issued_at: NOW - 10,
                expires_at: NOW + 300,
                identity: "tester@test.invalid".into(),
                target: "synthetic-host".into(),
                operation,
            },
            remote: RemoteOutcome::Pending,
            delivered: vec![],
            fetches: 0,
            loses_answer: false,
            change_at: None,
            challenge_used: false,
        })))
    }

    pub fn with<T>(&self, change: impl FnOnce(&mut State) -> T) -> T {
        change(&mut self.0.lock().unwrap())
    }
}

impl BindingSource for Service {
    fn fetch(&self, _: &RequestId) -> Result<Binding> {
        self.with(|s| {
            s.fetches += 1;
            if s.change_at == Some(s.fetches) {
                s.binding.target = "another-host".into();
            }
            Ok(s.binding.clone())
        })
    }

    fn status(&self, _: &RequestId) -> Result<RemoteOutcome> {
        Ok(self.with(|s| s.remote))
    }

    fn deliver(&self, _: &RequestId, revision: u64, outcome: &Outcome) -> Result<()> {
        self.with(|s| {
            assert_eq!(revision, s.binding.revision);
            assert!(s.delivered.is_empty(), "delivered twice");
            if let (
                Operation::Approve { approval, keys },
                Outcome::Approved {
                    credential_id,
                    authenticator_data,
                    signature,
                    ..
                },
            ) = (&s.binding.operation, outcome)
            {
                // The verifier builds the hash itself and takes a challenge once.
                assert!(!std::mem::replace(&mut s.challenge_used, true));
                let key = keys
                    .iter()
                    .find(|k| k.credential_id == *credential_id)
                    .unwrap();
                let hash = fido::client_data_hash(&s.binding.digest()?, approval);
                let assertion = Assertion {
                    authenticator_data: authenticator_data.clone(),
                    signature: signature.clone(),
                };
                fido::verify(key, &hash, &assertion)?;
            }
            s.delivered.push(outcome.clone());
            s.remote = RemoteOutcome::Completed;
            if s.loses_answer {
                return Err(Error::Service("connection lost"));
            }
            Ok(())
        })
    }
}

#[derive(Clone)]
pub struct TestClock(pub Arc<Mutex<u64>>);

impl Clock for TestClock {
    fn now(&self) -> u64 {
        *self.0.lock().unwrap()
    }
}
