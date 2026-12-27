// SPDX-License-Identifier: Apache-2.0
//! A synthetic root, two intermediates (one per hardware key), and a subject.
//! The DER is put together by hand, so that tests can also get it wrong.

use hardware_key::certificate::{CertificateRequest, Profile};
use hardware_key::piv::PivKey;
use p384::ecdsa::signature::hazmat::PrehashSigner;
use p384::ecdsa::{DerSignature, SigningKey};
use p384::elliptic_curve::Generate;
use sha2::{Digest, Sha256, Sha384};
use x509_cert::der::Encode;
use x509_cert::name::Name;

use super::NOW;

pub const DAY: u64 = 86_400;
const ECDSA_SHA384: &[u8] = &[
    0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03,
];

pub fn tlv(tag: u8, value: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    match value.len() {
        n @ 0..=127 => out.push(n as u8),
        n @ 128..=255 => out.extend([0x81, n as u8]),
        n => out.extend([0x82, (n >> 8) as u8, n as u8]),
    }
    out.extend(value);
    out
}

pub fn name(text: &str) -> Vec<u8> {
    text.parse::<Name>().unwrap().to_der().unwrap()
}

pub fn spki(point: &[u8]) -> Vec<u8> {
    let algorithm = [
        0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x05, 0x2b, 0x81,
        0x04, 0x00, 0x22,
    ];
    let bits = tlv(0x03, &[&[0], point].concat());
    tlv(0x30, &[&algorithm[..], &bits].concat())
}

pub fn point(key: &SigningKey) -> Vec<u8> {
    key.verifying_key().to_sec1_point(false).as_bytes().to_vec()
}

fn sign(message: &[u8], key: &SigningKey) -> Vec<u8> {
    let signature: DerSignature = key.sign_prehash(&Sha384::digest(message)).unwrap();
    let bits = tlv(0x03, &[&[0], signature.as_bytes()].concat());
    tlv(0x30, &[message, ECDSA_SHA384, &bits].concat())
}

fn time(unix: u64) -> Vec<u8> {
    let time = std::time::UNIX_EPOCH + std::time::Duration::from_secs(unix);
    x509_cert::der::asn1::UtcTime::from_system_time(time)
        .unwrap()
        .to_der()
        .unwrap()
}

pub fn extension(arc: u8, critical: bool, value: &[u8]) -> Vec<u8> {
    let mut body = vec![0x06, 0x03, 0x55, 0x1d, arc];
    if critical {
        body.extend([0x01, 0x01, 0xff]);
    }
    body.extend(tlv(0x04, value));
    tlv(0x30, &body)
}

/// The parts of a `TBSCertificate`. Tests change single ones.
#[derive(Clone)]
pub struct Tbs {
    pub serial: Vec<u8>,
    pub issuer: Vec<u8>,
    pub subject: Vec<u8>,
    pub from: u64,
    pub until: u64,
    pub public_key: Vec<u8>,
    pub extensions: Vec<Vec<u8>>,
}

impl Tbs {
    pub fn der(&self) -> Vec<u8> {
        let content = [
            tlv(0xa0, &[0x02, 0x01, 0x02]),
            tlv(0x02, &self.serial),
            ECDSA_SHA384.to_vec(),
            self.issuer.clone(),
            tlv(0x30, &[time(self.from), time(self.until)].concat()),
            self.subject.clone(),
            self.public_key.clone(),
            tlv(0xa3, &tlv(0x30, &self.extensions.concat())),
        ];
        tlv(0x30, &content.concat())
    }
}

fn key_id(spki: &[u8]) -> Vec<u8> {
    Sha256::digest(spki)[..20].to_vec()
}

pub fn basic_constraints(path_len: Option<u8>) -> Vec<u8> {
    let mut body = vec![0x01, 0x01, 0xff];
    if let Some(n) = path_len {
        body.extend([0x02, 0x01, n]);
    }
    extension(19, true, &tlv(0x30, &body))
}

fn ca(subject: &str, issuer: &str, public_key: &[u8], issuer_key: &[u8], path_len: u8) -> Tbs {
    Tbs {
        serial: [&[0x11], &key_id(public_key)[..15]].concat(),
        issuer: name(issuer),
        subject: name(subject),
        from: NOW - 100 * DAY,
        until: NOW + 1000 * DAY,
        public_key: public_key.to_vec(),
        extensions: vec![
            basic_constraints(Some(path_len)),
            extension(15, true, &[0x03, 0x02, 0x01, 0x06]),
            extension(14, false, &tlv(0x04, &key_id(public_key))),
            extension(35, false, &tlv(0x30, &tlv(0x80, &key_id(issuer_key)))),
        ],
    }
}

pub fn name_constraints(domain: &str) -> Vec<u8> {
    let subtree = tlv(0x30, &tlv(0x82, domain.as_bytes()));
    tlv(0x30, &tlv(0xa0, &subtree))
}

pub struct Pki {
    pub profile: Profile,
    pub subject_key: SigningKey,
}

const SUBJECT: &str = "CN=Synthetic Online CA,O=WorkFort Tests";

impl Pki {
    /// `issuers` are the public points of the hardware keys' signing slots.
    pub fn new(issuers: &[Vec<u8>]) -> Self {
        let root_key = SigningKey::generate();
        let root_spki = spki(&point(&root_key));
        let root_name = "CN=Synthetic Root,O=WorkFort Tests";
        let root = ca(root_name, root_name, &root_spki, &root_spki, 2);
        let subject_key = SigningKey::generate();
        Self {
            profile: Profile {
                name: "synthetic-online-ca".into(),
                issuers: issuers
                    .iter()
                    .enumerate()
                    .map(|(i, p)| {
                        let tbs = ca(&issuer_name(i), root_name, &spki(p), &root_spki, 1);
                        sign(&tbs.der(), &root_key)
                    })
                    .collect(),
                root: sign(&root.der(), &root_key),
                subject: name(SUBJECT),
                subject_public_key: spki(&point(&subject_key)),
                max_validity_secs: 14 * DAY,
                path_len: 0,
                name_constraints: Some(name_constraints("agents.test.invalid")),
            },
            subject_key,
        }
    }

    pub fn csr(&self) -> Vec<u8> {
        self.csr_signed_by(&self.subject_key)
    }

    pub fn csr_signed_by(&self, key: &SigningKey) -> Vec<u8> {
        let info = [
            vec![0x02, 0x01, 0x00],
            self.profile.subject.clone(),
            self.profile.subject_public_key.clone(),
            vec![0xa0, 0x00],
        ];
        sign(&tlv(0x30, &info.concat()), key)
    }

    pub fn tbs(&self, issuer: usize, issuer_point: &[u8]) -> Tbs {
        let public_key = &self.profile.subject_public_key;
        let mut tbs = ca(
            SUBJECT,
            &issuer_name(issuer),
            public_key,
            &spki(issuer_point),
            0,
        );
        tbs.from = NOW - 30;
        tbs.until = NOW - 30 + 14 * DAY;
        tbs.extensions.push(extension(
            30,
            true,
            self.profile.name_constraints.as_ref().unwrap(),
        ));
        tbs
    }

    pub fn request(&self, issuer: usize, key: PivKey) -> CertificateRequest {
        CertificateRequest {
            profile: self.profile.name.clone(),
            tbs: self.tbs(issuer, &key.public_key).der(),
            csr: self.csr(),
            key,
        }
    }
}

fn issuer_name(i: usize) -> String {
    format!("CN=Synthetic Offline CA {i},O=WorkFort Tests")
}
