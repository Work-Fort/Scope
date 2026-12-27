// SPDX-License-Identifier: Apache-2.0
//! Signing a CA certificate with PIV P-384.
//!
//! What gets signed is the certificate's `TBSCertificate`, never the CSR. The
//! service's own checks aren't enough: every field is compared here with the
//! pinned [`Profile`], and anything the profile doesn't name is refused.

use p384::ecdsa::signature::hazmat::PrehashVerifier;
use p384::ecdsa::{DerSignature, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha384};
use x509_cert::der::asn1::{BitString, ObjectIdentifier, OctetString};
use x509_cert::der::{Decode, Encode};
use x509_cert::ext::pkix::{
    AuthorityKeyIdentifier, BasicConstraints, KeyUsage, SubjectKeyIdentifier,
};
use x509_cert::name::Name;
use x509_cert::request::CertReq;
use x509_cert::spki::{AlgorithmIdentifierOwned, SubjectPublicKeyInfoOwned};
use x509_cert::{Certificate, TbsCertificate, Version};

use crate::binding::MAX_CLOCK_SKEW;
use crate::piv::PivKey;
use crate::{Error, Result};

const ECDSA_SHA384: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.10045.4.3.3");
const EC_PUBLIC_KEY: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.2.840.10045.2.1");
const SECP384R1: ObjectIdentifier = ObjectIdentifier::new_unwrap("1.3.132.0.34");
const BASIC_CONSTRAINTS: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.5.29.19");
const KEY_USAGE: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.5.29.15");
const NAME_CONSTRAINTS: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.5.29.30");
const SUBJECT_KEY_ID: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.5.29.14");
const AUTHORITY_KEY_ID: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.5.29.35");

/// What a certificate has to be. Pinned in the app or its managed settings,
/// apart from the request, so a request can't bring rules of its own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub name: String,
    /// DER of the certificates that may sign, and of the root above them.
    pub issuers: Vec<Vec<u8>>,
    pub root: Vec<u8>,
    /// DER of the subject's `Name` and `SubjectPublicKeyInfo`.
    pub subject: Vec<u8>,
    pub subject_public_key: Vec<u8>,
    pub max_validity_secs: u64,
    pub path_len: u8,
    /// DER of the exact `NameConstraints`, or that there must be none.
    pub name_constraints: Option<Vec<u8>>,
}

/// One certificate to sign, with the key that belongs to its issuer.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CertificateRequest {
    /// Name of the pinned [`Profile`].
    pub profile: String,
    pub key: PivKey,
    /// The PKCS#10 request, as proof that the subject has its private key.
    pub csr: Vec<u8>,
    /// DER of the exact `TBSCertificate`.
    pub tbs: Vec<u8>,
}

/// A `TBSCertificate` that passed every check, and what to show about it.
#[derive(Debug)]
pub(crate) struct Checked {
    tbs: Vec<u8>,
    issuer: Certificate,
    root: Certificate,
    pub(crate) lines: Vec<(&'static str, String)>,
}

fn refuse<T>(why: &'static str) -> Result<T> {
    Err(Error::Rejected(why))
}

fn decode<'a, T: Decode<'a>>(der: &'a [u8], why: &'static str) -> Result<T> {
    T::from_der(der).map_err(|_| Error::Rejected(why))
}

fn encode(value: &impl Encode) -> Result<Vec<u8>> {
    value
        .to_der()
        .map_err(|_| Error::Rejected("unreadable certificate data"))
}

pub(crate) fn check(request: &CertificateRequest, profile: &Profile, now: u64) -> Result<Checked> {
    if request.profile != profile.name {
        return refuse("no pinned profile fits this certificate");
    }
    let tbs: TbsCertificate = decode(&request.tbs, "the certificate can't be read")?;
    // Only one encoding is accepted, so what is shown is what is signed.
    if encode(&tbs)? != request.tbs {
        return refuse("the certificate isn't in canonical form");
    }
    if tbs.version() != Version::V3 {
        return refuse("the certificate isn't version 3");
    }
    check_algorithm(tbs.signature())?;
    if tbs.issuer_unique_id().is_some() || tbs.subject_unique_id().is_some() {
        return refuse("the certificate has unique identifiers");
    }
    let serial = tbs.serial_number().as_bytes();
    if !(8..=20).contains(&serial.len()) || serial[0] & 0x80 != 0 {
        return refuse("the serial number is too short or negative");
    }

    let root: Certificate = decode(&profile.root, "the pinned root can't be read")?;
    let issuer = find_issuer(profile, tbs.issuer(), &request.key)?;
    check_ca_link(&issuer, &root, now)?;

    if encode(tbs.subject())? != profile.subject {
        return refuse("the subject isn't the approved one");
    }
    let subject_key = encode(tbs.subject_public_key_info())?;
    if subject_key != profile.subject_public_key {
        return refuse("the public key isn't the approved one");
    }
    check_csr(&request.csr, profile)?;

    let (from, until) = validity(&tbs);
    let issuer_until = validity(&issuer.tbs_certificate().clone()).1;
    if from > now.saturating_add(MAX_CLOCK_SKEW) || until <= now || from >= until {
        return refuse("the certificate isn't valid now");
    }
    if until - from > profile.max_validity_secs {
        return refuse("the certificate is valid for too long");
    }
    if until > issuer_until {
        return refuse("the certificate outlives its issuer");
    }
    check_extensions(&tbs, &issuer, profile)?;

    let mut lines = vec![
        ("Certificate for", tbs.subject().to_string()),
        ("Signed by", tbs.issuer().to_string()),
        ("Valid from", tbs.validity().not_before.to_string()),
        ("Valid until", tbs.validity().not_after.to_string()),
        (
            "May issue",
            match profile.path_len {
                0 => "end certificates only, no further CAs".to_owned(),
                n => format!("certificates, with up to {n} CAs below it"),
            },
        ),
        ("Key usage", "sign certificates and revocation lists".into()),
        ("Public key", fingerprint(&subject_key)),
        ("Serial number", hex(serial)),
    ];
    lines.push((
        "Name limits",
        match &profile.name_constraints {
            Some(der) => name_limits(der)?,
            None => "none".to_owned(),
        },
    ));
    lines.push(("Checked against", profile.name.clone()));
    Ok(Checked {
        tbs: request.tbs.clone(),
        issuer,
        root,
        lines,
    })
}

impl Checked {
    pub(crate) fn digest(&self) -> [u8; 48] {
        Sha384::digest(&self.tbs).into()
    }

    /// Puts the certificate together and verifies it up to the pinned root.
    pub(crate) fn finish(&self, signature: &[u8]) -> Result<Vec<u8>> {
        // TBSCertificate, AlgorithmIdentifier, BIT STRING. The checked bytes go
        // in as they are.
        let algorithm = AlgorithmIdentifierOwned {
            oid: ECDSA_SHA384,
            parameters: None,
        };
        let mut content = self.tbs.clone();
        content.extend(encode(&algorithm)?);
        let bits = BitString::from_bytes(signature)
            .map_err(|_| Error::Rejected("the signature can't be read"))?;
        content.extend(encode(&bits)?);
        let mut der = Vec::with_capacity(content.len() + 4);
        crate::piv::push_tlv(&mut der, 0x30, &content);

        let certificate: Certificate = decode(&der, "the signed certificate can't be read")?;
        if encode(certificate.tbs_certificate())? != self.tbs {
            return refuse("the signed certificate differs from the approved one");
        }
        verify(&certificate, &self.issuer)?;
        verify(&self.issuer, &self.root)?;
        verify(&self.root, &self.root)?;
        Ok(der)
    }
}

fn find_issuer(profile: &Profile, name: &Name, key: &PivKey) -> Result<Certificate> {
    for der in &profile.issuers {
        let issuer: Certificate = decode(der, "a pinned issuer can't be read")?;
        let public_key = &issuer.tbs_certificate().subject_public_key_info();
        if public_key.subject_public_key.raw_bytes() == key.public_key
            && encode(issuer.tbs_certificate().subject())? == encode(name)?
        {
            return Ok(issuer);
        }
    }
    refuse("the issuer or its key isn't the pinned one")
}

/// The issuer has to be a valid CA under the root, with room for one more.
fn check_ca_link(issuer: &Certificate, root: &Certificate, now: u64) -> Result<()> {
    verify(root, root)?;
    verify(issuer, root)?;
    for ca in [issuer, root] {
        let tbs = ca.tbs_certificate();
        let (from, until) = validity(tbs);
        if now < from || now >= until {
            return refuse("the pinned issuer or root has expired");
        }
        let is_ca = matches!(tbs.get_extension::<BasicConstraints>(), Ok(Some((_, b))) if b.ca && b.path_len_constraint != Some(0));
        let signs =
            matches!(tbs.get_extension::<KeyUsage>(), Ok(Some((_, u))) if u.key_cert_sign());
        if !is_ca || !signs {
            return refuse("the pinned issuer may not sign CA certificates");
        }
    }
    if encode(issuer.tbs_certificate().issuer())? != encode(root.tbs_certificate().subject())? {
        return refuse("the pinned issuer isn't under the pinned root");
    }
    Ok(())
}

fn check_csr(der: &[u8], profile: &Profile) -> Result<()> {
    let csr: CertReq = decode(der, "the certificate request can't be read")?;
    if encode(&csr.info.public_key)? != profile.subject_public_key
        || encode(&csr.info.subject)? != profile.subject
    {
        return refuse("the certificate request is for another subject or key");
    }
    check_algorithm(&csr.algorithm)?;
    verify_bytes(
        &encode(&csr.info)?,
        csr.signature.raw_bytes(),
        &csr.info.public_key,
        "the certificate request doesn't prove possession of its key",
    )
}

fn check_extensions(tbs: &TbsCertificate, issuer: &Certificate, profile: &Profile) -> Result<()> {
    let mut seen: Vec<ObjectIdentifier> = Vec::new();
    for extension in tbs.extensions().into_iter().flatten() {
        let oid = extension.extn_id;
        if seen.contains(&oid) {
            return refuse("the certificate has an extension twice");
        }
        seen.push(oid);
        let value = extension.extn_value.as_bytes();
        let critical = match oid {
            BASIC_CONSTRAINTS => {
                let b: BasicConstraints = decode(value, "unreadable basic constraints")?;
                if !b.ca || b.path_len_constraint != Some(profile.path_len) {
                    return refuse("the CA limits aren't the approved ones");
                }
                true
            }
            KEY_USAGE => {
                // keyCertSign and cRLSign, and nothing else.
                if value != [0x03, 0x02, 0x01, 0x06] {
                    return refuse("the key usage isn't the approved one");
                }
                true
            }
            NAME_CONSTRAINTS => {
                if profile.name_constraints.as_deref() != Some(value) {
                    return refuse("the name limits aren't the approved ones");
                }
                true
            }
            SUBJECT_KEY_ID => {
                let _: OctetString = decode(value, "unreadable key identifier")?;
                false
            }
            AUTHORITY_KEY_ID => {
                let id: AuthorityKeyIdentifier = decode(value, "unreadable issuer identifier")?;
                let expected = issuer
                    .tbs_certificate()
                    .get_extension::<SubjectKeyIdentifier>();
                let matches = matches!(expected, Ok(Some((_, e))) if id.key_identifier.as_ref() == Some(&e.0));
                if !matches
                    || id.authority_cert_issuer.is_some()
                    || id.authority_cert_serial_number.is_some()
                {
                    return refuse("the certificate names another issuer key");
                }
                false
            }
            _ => return refuse("the certificate has an extension that isn't approved"),
        };
        if extension.critical != critical {
            return refuse("an extension's critical flag is wrong");
        }
    }
    let mut required = vec![
        BASIC_CONSTRAINTS,
        KEY_USAGE,
        SUBJECT_KEY_ID,
        AUTHORITY_KEY_ID,
    ];
    if profile.name_constraints.is_some() {
        required.push(NAME_CONSTRAINTS);
    }
    if required.iter().any(|oid| !seen.contains(oid)) {
        return refuse("the certificate lacks a required extension");
    }
    Ok(())
}

fn check_algorithm(algorithm: &AlgorithmIdentifierOwned) -> Result<()> {
    if algorithm.oid != ECDSA_SHA384 || algorithm.parameters.is_some() {
        return refuse("the signature algorithm isn't ECDSA with SHA-384");
    }
    Ok(())
}

fn verify(certificate: &Certificate, issuer: &Certificate) -> Result<()> {
    check_algorithm(certificate.signature_algorithm())?;
    check_algorithm(certificate.tbs_certificate().signature())?;
    verify_bytes(
        &encode(certificate.tbs_certificate())?,
        certificate.signature().raw_bytes(),
        issuer.tbs_certificate().subject_public_key_info(),
        "a certificate's signature isn't valid",
    )
}

fn verify_bytes(
    message: &[u8],
    signature: &[u8],
    key: &SubjectPublicKeyInfoOwned,
    why: &'static str,
) -> Result<()> {
    let curve = key
        .algorithm
        .parameters
        .as_ref()
        .and_then(|p| p.decode_as::<ObjectIdentifier>().ok());
    if key.algorithm.oid != EC_PUBLIC_KEY || curve != Some(SECP384R1) {
        return refuse("a key isn't a P-384 key");
    }
    let key = VerifyingKey::from_sec1_bytes(key.subject_public_key.raw_bytes())
        .map_err(|_| Error::Rejected(why))?;
    let signature = DerSignature::from_bytes(signature).map_err(|_| Error::Rejected(why))?;
    key.verify_prehash(&Sha384::digest(message), &signature)
        .map_err(|_| Error::Rejected(why))
}

fn validity(tbs: &TbsCertificate) -> (u64, u64) {
    let v = tbs.validity();
    (
        v.not_before.to_unix_duration().as_secs(),
        v.not_after.to_unix_duration().as_secs(),
    )
}

fn name_limits(der: &[u8]) -> Result<String> {
    use x509_cert::ext::pkix::name::GeneralName;
    use x509_cert::ext::pkix::NameConstraints;
    let limits: NameConstraints = decode(der, "the pinned name limits can't be read")?;
    let list = |trees: Option<Vec<x509_cert::ext::pkix::constraints::name::GeneralSubtree>>| {
        trees
            .unwrap_or_default()
            .iter()
            .map(|t| match &t.base {
                GeneralName::DnsName(name) => name.to_string(),
                other => format!("{other:?}"),
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    let (only, never) = (
        list(limits.permitted_subtrees),
        list(limits.excluded_subtrees),
    );
    Ok(match (only.as_str(), never.as_str()) {
        (only, "") => format!("only {only}"),
        ("", never) => format!("not {never}"),
        (only, never) => format!("only {only}; not {never}"),
    })
}

pub(crate) fn fingerprint(bytes: &[u8]) -> String {
    format!("SHA-256 {}", hex(&sha2::Sha256::digest(bytes)))
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}
