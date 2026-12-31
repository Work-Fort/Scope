// SPDX-License-Identifier: Apache-2.0

package hardwarekey

// CheckCSR is the check of the certificate request on its own. In checkCertificate, others
// that come before it hide some of what it refuses.
func CheckCSR(csr, tbs []byte, profile *Profile) error {
	t, err := readTBS(tbs)
	if err != nil {
		return err
	}
	return checkCSR(csr, t, profile)
}

var Fingerprint = fingerprint
